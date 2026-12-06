/**
 * Auditoria Fiscal READ-ONLY do Catálogo (NCM / Origem / CSOSN / Preço / Estoque)
 * e da Cadeia ICP-Brasil (`certs/icp-brasil-chain.pem`).
 *
 * REGRAS:
 * - 100% SOMENTE LEITURA no Neon PostgreSQL (jamais altera, cria ou inativa produtos).
 * - NUNCA emite NF-e nem loga segredos/credenciais.
 * - Exporta funções puras (`auditProductFiscalRecord`, `auditIcpBrasilChain`) para testes unitários.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../db';
import { loadNFeDotenv, onlyDigits } from '../services/nfe/config';

export const PRODUCT_CREATE_FALLBACK_NCM = '61044200';
export const DEFAULT_NFE_FALLBACK_NCM = '61091000';
const VALID_CSOSN_SET = new Set(['102', '103']);
const PEM_CERT_REGEX =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export interface ProductFiscalVariationInput {
  sku: string;
  stockPhysical?: number;
  priceOverride?: number | string | null;
}

export interface ProductFiscalRecord {
  masterSku: string;
  title: string;
  ncm: string | null | undefined;
  icmsOrigin: number | null | undefined;
  icmsCstCsosn: string | null | undefined;
  basePrice: number | string | null | undefined;
  variations?: ProductFiscalVariationInput[];
}

export type FiscalAuditIssueCode =
  | 'NCM_INVALID'
  | 'NCM_FALLBACK'
  | 'TEST_OR_PLACEHOLDER_PRODUCT'
  | 'ICMS_ORIGIN_INVALID'
  | 'CSOSN_INVALID'
  | 'PRICE_INVALID'
  | 'NO_VARIATIONS'
  | 'ZERO_STOCK';

export interface FiscalAuditIssue {
  level: 'error' | 'warning';
  code: FiscalAuditIssueCode;
  message: string;
}

export interface ProductFiscalAuditResult {
  masterSku: string;
  title: string;
  ncm: string;
  icmsOrigin: number | null;
  icmsCstCsosn: string;
  basePrice: number;
  totalStock: number;
  variationsCount: number;
  status: 'OK' | 'WARNING' | 'ERROR';
  errors: FiscalAuditIssue[];
  warnings: FiscalAuditIssue[];
}

export interface IcpChainAuditResult {
  ok: boolean;
  exists: boolean;
  path: string;
  certCount: number;
  rootCount: number;
  expiredCount: number;
  hasRootV5: boolean;
  hasRootV10: boolean;
  earliestValidTo: string | null;
  daysUntilEarliestExpiry: number | null;
  errors: string[];
}

export function auditProductFiscalRecord(
  product: ProductFiscalRecord,
  options?: { defaultNcm?: string }
): ProductFiscalAuditResult {
  const errors: FiscalAuditIssue[] = [];
  const warnings: FiscalAuditIssue[] = [];

  const masterSku = String(product.masterSku || '').trim();
  const title = String(product.title || '').trim();
  const rawNcm = String(product.ncm ?? '').trim();
  const ncmDigits = onlyDigits(rawNcm);
  const envDefaultNcm = onlyDigits(options?.defaultNcm || DEFAULT_NFE_FALLBACK_NCM);

  // 1) Validação de NCM (8 dígitos numéricos obrigatórios na SEFAZ)
  if (ncmDigits.length !== 8) {
    errors.push({
      level: 'error',
      code: 'NCM_INVALID',
      message: `NCM inválido "${rawNcm || '(vazio)'}": esperado exatamente 8 dígitos numéricos.`,
    });
  } else if (
    ncmDigits === PRODUCT_CREATE_FALLBACK_NCM ||
    (envDefaultNcm.length === 8 && ncmDigits === envDefaultNcm)
  ) {
    warnings.push({
      level: 'warning',
      code: 'NCM_FALLBACK',
      message: `NCM "${ncmDigits}" coincide com o fallback genérico do sistema — confirmar classificação real com o contador.`,
    });
  }

  // 2) Alerta de produto de teste ou placeholder (sem alterar nada no banco)
  const upperSku = masterSku.toUpperCase();
  const upperTitle = title.toUpperCase();
  if (
    upperSku.startsWith('TESTE-') ||
    upperSku === 'SAG-PROD-611' ||
    upperTitle.startsWith('TESTE-') ||
    title.length <= 3
  ) {
    warnings.push({
      level: 'warning',
      code: 'TEST_OR_PLACEHOLDER_PRODUCT',
      message: `Produto "${masterSku}" ("${title}") parece registro de teste/placeholder — revisar antes da abertura das vendas.`,
    });
  }

  // 3) Validação de origem ICMS (Tabela A: inteiro 0..8)
  const originNum =
    product.icmsOrigin === null || product.icmsOrigin === undefined
      ? null
      : Number(product.icmsOrigin);
  if (
    originNum === null ||
    !Number.isInteger(originNum) ||
    originNum < 0 ||
    originNum > 8
  ) {
    errors.push({
      level: 'error',
      code: 'ICMS_ORIGIN_INVALID',
      message: `icmsOrigin inválido "${String(product.icmsOrigin ?? '(vazio)')}": esperado inteiro de 0 a 8 (0 = Nacional).`,
    });
  }

  // 4) Validação de CSOSN (suportados no motor MEI/Simples: 102 ou 103)
  const csosn = String(product.icmsCstCsosn ?? '').trim();
  if (!VALID_CSOSN_SET.has(csosn)) {
    errors.push({
      level: 'error',
      code: 'CSOSN_INVALID',
      message: `icmsCstCsosn inválido "${csosn || '(vazio)'}": valores suportados pelo motor fiscal são "102" ou "103".`,
    });
  }

  // 5) Validação de preço base (> 0)
  const basePrice = Number(product.basePrice);
  if (!Number.isFinite(basePrice) || basePrice <= 0) {
    errors.push({
      level: 'error',
      code: 'PRICE_INVALID',
      message: `Preço base inválido (${String(product.basePrice ?? '(vazio)')}): deve ser maior que zero.`,
    });
  }

  // 6) Validação de variações e estoque físico
  const variations = Array.isArray(product.variations) ? product.variations : [];
  const totalStock = variations.reduce(
    (sum, v) => sum + Math.max(0, Number(v.stockPhysical ?? 0)),
    0
  );

  if (variations.length === 0) {
    warnings.push({
      level: 'warning',
      code: 'NO_VARIATIONS',
      message: 'Produto ativo sem variações (SKUs) ativas cadastradas.',
    });
  } else if (totalStock <= 0) {
    warnings.push({
      level: 'warning',
      code: 'ZERO_STOCK',
      message: 'Produto ativo com estoque físico total zerado (0 unidades).',
    });
  }

  const status: 'OK' | 'WARNING' | 'ERROR' =
    errors.length > 0 ? 'ERROR' : warnings.length > 0 ? 'WARNING' : 'OK';

  return {
    masterSku,
    title,
    ncm: ncmDigits || rawNcm,
    icmsOrigin: originNum,
    icmsCstCsosn: csosn,
    basePrice: Number.isFinite(basePrice) ? basePrice : 0,
    totalStock,
    variationsCount: variations.length,
    status,
    errors,
    warnings,
  };
}

export function auditIcpBrasilChain(
  chainPath?: string,
  now: Date = new Date()
): IcpChainAuditResult {
  const resolvedPath = chainPath
    ? path.resolve(chainPath)
    : path.resolve(
        process.cwd(),
        process.env.NFE_ICP_CA_PATH?.trim() || path.join('certs', 'icp-brasil-chain.pem')
      );

  const errors: string[] = [];

  if (!fs.existsSync(resolvedPath)) {
    errors.push(`Arquivo de cadeia ICP-Brasil não encontrado em "${resolvedPath}".`);
    return {
      ok: false,
      exists: false,
      path: resolvedPath,
      certCount: 0,
      rootCount: 0,
      expiredCount: 0,
      hasRootV5: false,
      hasRootV10: false,
      earliestValidTo: null,
      daysUntilEarliestExpiry: null,
      errors,
    };
  }

  const rawPem = fs.readFileSync(resolvedPath, 'utf8');
  const blocks = rawPem.match(PEM_CERT_REGEX) ?? [];
  if (blocks.length === 0) {
    errors.push('Nenhum bloco PEM CERTIFICATE válido encontrado no arquivo.');
    return {
      ok: false,
      exists: true,
      path: resolvedPath,
      certCount: 0,
      rootCount: 0,
      expiredCount: 0,
      hasRootV5: false,
      hasRootV10: false,
      earliestValidTo: null,
      daysUntilEarliestExpiry: null,
      errors,
    };
  }

  let rootCount = 0;
  let expiredCount = 0;
  let hasRootV5 = false;
  let hasRootV10 = false;
  let earliestMs: number | null = null;
  let parsedCount = 0;

  for (let i = 0; i < blocks.length; i++) {
    try {
      const cert = new crypto.X509Certificate(blocks[i]);
      parsedCount++;

      const isRoot = cert.subject === cert.issuer;
      if (isRoot) {
        rootCount++;
        if (cert.subject.includes('Autoridade Certificadora Raiz Brasileira v5')) {
          hasRootV5 = true;
        }
        if (cert.subject.includes('Autoridade Certificadora Raiz Brasileira v10')) {
          hasRootV10 = true;
        }
      }

      const validToMs = Date.parse(cert.validTo);
      if (Number.isFinite(validToMs)) {
        if (validToMs <= now.getTime()) {
          expiredCount++;
        }
        if (earliestMs === null || validToMs < earliestMs) {
          earliestMs = validToMs;
        }
      }
    } catch (err: any) {
      errors.push(`Bloco PEM #${i + 1} inválido: ${err?.message || err}`);
    }
  }

  if (!hasRootV5) errors.push('AC Raiz Brasileira v5 ausente na cadeia.');
  if (!hasRootV10) errors.push('AC Raiz Brasileira v10 ausente na cadeia.');
  if (expiredCount > 0) errors.push(`${expiredCount} certificado(s) expirado(s) na cadeia.`);

  const earliestValidTo = earliestMs !== null ? new Date(earliestMs).toISOString() : null;
  const daysUntilEarliestExpiry =
    earliestMs !== null
      ? Math.floor((earliestMs - now.getTime()) / (1000 * 60 * 60 * 24))
      : null;

  return {
    ok: errors.length === 0 && parsedCount > 0,
    exists: true,
    path: resolvedPath,
    certCount: parsedCount,
    rootCount,
    expiredCount,
    hasRootV5,
    hasRootV10,
    earliestValidTo,
    daysUntilEarliestExpiry,
    errors,
  };
}

export async function runCatalogNcmAudit(): Promise<{
  products: ProductFiscalAuditResult[];
  chain: IcpChainAuditResult;
  summary: {
    totalActiveProducts: number;
    okCount: number;
    warningCount: number;
    errorCount: number;
  };
}> {
  loadNFeDotenv();

  const defaultNcm = process.env.NFE_NCM_PADRAO?.trim() || DEFAULT_NFE_FALLBACK_NCM;

  const activeProducts = await prisma.product.findMany({
    where: { deletedAt: null },
    orderBy: { masterSku: 'asc' },
    select: {
      masterSku: true,
      title: true,
      ncm: true,
      icmsOrigin: true,
      icmsCstCsosn: true,
      basePrice: true,
      variations: {
        where: { deletedAt: null },
        select: {
          sku: true,
          priceOverride: true,
          stocks: {
            select: {
              stockPhysical: true,
            },
          },
        },
      },
    },
  });

  const products = activeProducts.map((prod) =>
    auditProductFiscalRecord(
      {
        masterSku: prod.masterSku,
        title: prod.title,
        ncm: prod.ncm,
        icmsOrigin: prod.icmsOrigin,
        icmsCstCsosn: prod.icmsCstCsosn,
        basePrice: Number(prod.basePrice),
        variations: prod.variations.map((v) => ({
          sku: v.sku,
          priceOverride: v.priceOverride !== null ? Number(v.priceOverride) : null,
          stockPhysical: v.stocks.reduce((acc, s) => acc + Number(s.stockPhysical || 0), 0),
        })),
      },
      { defaultNcm }
    )
  );

  const chain = auditIcpBrasilChain();

  const summary = {
    totalActiveProducts: products.length,
    okCount: products.filter((p) => p.status === 'OK').length,
    warningCount: products.filter((p) => p.status === 'WARNING').length,
    errorCount: products.filter((p) => p.status === 'ERROR').length,
  };

  return { products, chain, summary };
}

async function main(): Promise<void> {
  try {
    const { products, chain, summary } = await runCatalogNcmAudit();

    console.log('=== AUDITORIA FISCAL DO CATÁLOGO (SOMENTE LEITURA — NEON) ===');
    console.log(
      `Produtos ativos: ${summary.totalActiveProducts} | OK: ${summary.okCount} | Alertas: ${summary.warningCount} | Erros: ${summary.errorCount}`
    );

    if (products.length === 0) {
      console.log('Nenhum produto ativo encontrado no banco.');
    } else {
      for (const p of products) {
        console.log(
          `\n[${p.status}] ${p.masterSku} — "${p.title}" | NCM=${p.ncm} | Orig=${p.icmsOrigin ?? 'N/A'} | CSOSN=${p.icmsCstCsosn} | Preço=R$ ${p.basePrice.toFixed(2)} | Variações=${p.variationsCount} | Estoque=${p.totalStock}`
        );
        for (const err of p.errors) {
          console.log(`  [ERRO:${err.code}] ${err.message}`);
        }
        for (const warn of p.warnings) {
          console.log(`  [ALERTA:${warn.code}] ${warn.message}`);
        }
      }
    }

    console.log('\n=== AUDITORIA CADEIA ICP-BRASIL ===');
    console.log(
      `Status: ${chain.ok ? 'OK' : 'ERRO'} | Certificados=${chain.certCount} (Raízes=${chain.rootCount}, v5=${chain.hasRootV5}, v10=${chain.hasRootV10}) | Expirados=${chain.expiredCount} | Vencimento mais próximo=${chain.earliestValidTo || 'N/A'} (${chain.daysUntilEarliestExpiry ?? 'N/A'} dias)`
    );
    for (const err of chain.errors) {
      console.log(`  [ERRO:CHAIN] ${err}`);
    }

    if (summary.errorCount > 0 || !chain.ok) {
      process.exitCode = 1;
    } else {
      process.exitCode = 0;
    }
  } finally {
    await prisma.$disconnect();
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err: any) => {
    console.error(`[audit:ncm] Falha inesperada: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
