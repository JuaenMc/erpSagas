/**
 * Pré-voo read-only de variáveis de ambiente para deploy de produção no Render.
 *
 * REGRAS DE SEGURANÇA:
 * - 100% read-only: não altera arquivos, não conecta à SEFAZ, não modifica banco.
 * - NUNCA imprime valores de segredos, senhas, tokens, JSONs ou Base64.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export type EnvCheckCategory = 'deploy' | 'security' | 'nfe' | 'drive' | 'optional';
export type EnvCheckStatus = 'ok' | 'missing' | 'invalid' | 'warning';

export interface EnvCheckItem {
  key: string;
  category: EnvCheckCategory;
  status: EnvCheckStatus;
  message: string;
}

export interface RenderEnvCheckReport {
  ok: boolean;
  readyForDeploy: boolean;
  readyForNfeProd: boolean;
  icpChainExists: boolean;
  icpChainPath: string;
  items: EnvCheckItem[];
}

const PLACEHOLDER_PATTERNS = [
  /^your_/i,
  /^my_/i,
  /^change_me/i,
  /^random_32/i,
  /^senha_do_/i,
  /^razao social/i,
  /^rua exemplo$/i,
  /^0{8,}$/,
  /^postgresql:\/\/user:password@/i,
  /^<.*>$/,
];

function isPlaceholder(val: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(val.trim()));
}

function onlyDigits(val: string): string {
  return val.replace(/\D/g, '');
}

function isValidBase64(raw: string): boolean {
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return false;
  return Buffer.from(cleaned, 'base64').length > 0;
}

export function checkRenderEnv(
  env: Record<string, string | undefined> = process.env,
  options?: { cwd?: string }
): RenderEnvCheckReport {
  const cwd = options?.cwd || process.cwd();
  const items: EnvCheckItem[] = [];

  const checkDbUrl = (key: 'DATABASE_URL' | 'DATABASE_URL_UNPOOLED') => {
    const raw = env[key]?.trim();
    if (!raw) {
      items.push({ key, category: 'deploy', status: 'missing', message: 'Ausente.' });
      return;
    }
    if (isPlaceholder(raw) || !/^postgres(ql)?:\/\//i.test(raw)) {
      items.push({
        key,
        category: 'deploy',
        status: 'invalid',
        message: 'Formato inválido ou placeholder (esperado postgresql://...).',
      });
      return;
    }
    items.push({
      key,
      category: 'deploy',
      status: 'ok',
      message: `Configurada (len=${raw.length}).`,
    });
  };

  checkDbUrl('DATABASE_URL');
  checkDbUrl('DATABASE_URL_UNPOOLED');

  const checkSecretMinLen = (key: string, minLen: number) => {
    const raw = env[key]?.trim();
    if (!raw) {
      items.push({
        key,
        category: 'security',
        status: 'missing',
        message: `Ausente (obrigatória em NODE_ENV=production; mín. ${minLen} chars).`,
      });
      return;
    }
    if (isPlaceholder(raw)) {
      items.push({
        key,
        category: 'security',
        status: 'invalid',
        message: 'Contém valor placeholder; gere um segredo criptográfico real.',
      });
      return;
    }
    if (raw.length < minLen) {
      items.push({
        key,
        category: 'security',
        status: 'invalid',
        message: `Muito curta (len=${raw.length}; mínimo exigido=${minLen}).`,
      });
      return;
    }
    items.push({
      key,
      category: 'security',
      status: 'ok',
      message: `Configurada (len=${raw.length}).`,
    });
  };

  checkSecretMinLen('JWT_SECRET', 32);
  checkSecretMinLen('PII_ENCRYPTION_KEY', 32);
  checkSecretMinLen('ERP_INTERNAL_API_KEY', 16);

  const corsRaw = env.CORS_ORIGINS?.trim();
  if (!corsRaw) {
    items.push({
      key: 'CORS_ORIGINS',
      category: 'deploy',
      status: 'warning',
      message: 'Não definida (usará lista padrão de origens em server/index.ts).',
    });
  } else if (/localhost/i.test(corsRaw)) {
    items.push({
      key: 'CORS_ORIGINS',
      category: 'deploy',
      status: 'warning',
      message: 'Contém origem localhost; em produção no Render use apenas domínios HTTPS oficiais.',
    });
  } else {
    items.push({
      key: 'CORS_ORIGINS',
      category: 'deploy',
      status: 'ok',
      message: `Configurada (${corsRaw.split(',').filter(Boolean).length} origem(ns)).`,
    });
  }

  // NF-e ambiente e gate
  const nfeEnv = env.NFE_ENV?.trim();
  if (!nfeEnv) {
    items.push({
      key: 'NFE_ENV',
      category: 'nfe',
      status: 'missing',
      message: 'Ausente (esperado "homologation" no deploy inicial).',
    });
  } else if (nfeEnv === 'homologation') {
    items.push({
      key: 'NFE_ENV',
      category: 'nfe',
      status: 'ok',
      message: 'homologation (gate de produção mantido travado).',
    });
  } else if (nfeEnv === 'production') {
    const allowProd = env.NFE_ALLOW_PRODUCTION?.trim() === 'true';
    items.push({
      key: 'NFE_ENV',
      category: 'nfe',
      status: allowProd ? 'ok' : 'invalid',
      message: allowProd
        ? 'production com NFE_ALLOW_PRODUCTION=true.'
        : 'production sem NFE_ALLOW_PRODUCTION=true (bloqueado em runtime).',
    });
  } else {
    items.push({
      key: 'NFE_ENV',
      category: 'nfe',
      status: 'invalid',
      message: 'Valor inválido (esperado "homologation" ou "production").',
    });
  }

  // Certificado A1: NFE_PFX_BASE64 (preferencial no Render) ou fallback NFE_PFX_PATH
  const pfxBase64 = env.NFE_PFX_BASE64?.trim();
  const pfxPath = env.NFE_PFX_PATH?.trim();
  if (pfxBase64) {
    if (isValidBase64(pfxBase64)) {
      items.push({
        key: 'NFE_PFX_BASE64',
        category: 'nfe',
        status: 'ok',
        message: `Configurada em Base64 válido (len=${pfxBase64.length}).`,
      });
    } else {
      items.push({
        key: 'NFE_PFX_BASE64',
        category: 'nfe',
        status: 'invalid',
        message: 'Conteúdo Base64 inválido para certificado A1.',
      });
    }
  } else if (pfxPath) {
    const resolvedPfx = path.isAbsolute(pfxPath) ? pfxPath : path.resolve(cwd, pfxPath);
    const exists = fs.existsSync(resolvedPfx);
    items.push({
      key: 'NFE_PFX_BASE64 / NFE_PFX_PATH',
      category: 'nfe',
      status: exists ? 'warning' : 'invalid',
      message: exists
        ? 'Fallback local NFE_PFX_PATH existe; para Render configure NFE_PFX_BASE64.'
        : 'NFE_PFX_BASE64 ausente e arquivo em NFE_PFX_PATH não encontrado.',
    });
  } else {
    items.push({
      key: 'NFE_PFX_BASE64 / NFE_PFX_PATH',
      category: 'nfe',
      status: 'missing',
      message: 'Configure NFE_PFX_BASE64 (Render) ou NFE_PFX_PATH (local).',
    });
  }

  // Senha A1
  const nfePass = env.NFE_PASSWORD?.trim();
  if (!nfePass) {
    items.push({ key: 'NFE_PASSWORD', category: 'nfe', status: 'missing', message: 'Ausente.' });
  } else if (isPlaceholder(nfePass)) {
    items.push({
      key: 'NFE_PASSWORD',
      category: 'nfe',
      status: 'invalid',
      message: 'Contém valor placeholder.',
    });
  } else {
    items.push({
      key: 'NFE_PASSWORD',
      category: 'nfe',
      status: 'ok',
      message: `Configurada (len=${nfePass.length}).`,
    });
  }

  // Dados cadastrais do emitente NF-e
  const cnpjDigits = onlyDigits(env.NFE_CNPJ || '');
  items.push({
    key: 'NFE_CNPJ',
    category: 'nfe',
    status:
      !env.NFE_CNPJ?.trim()
        ? 'missing'
        : cnpjDigits.length === 14 && !/^0+$/.test(cnpjDigits)
          ? 'ok'
          : 'invalid',
    message: !env.NFE_CNPJ?.trim()
      ? 'Ausente.'
      : cnpjDigits.length === 14 && !/^0+$/.test(cnpjDigits)
        ? 'Configurada (14 dígitos).'
        : 'Esperado 14 dígitos numéricos válidos.',
  });

  const checkRequiredText = (key: string, category: EnvCheckCategory = 'nfe') => {
    const raw = env[key]?.trim();
    if (!raw) {
      items.push({ key, category, status: 'missing', message: 'Ausente.' });
    } else if (isPlaceholder(raw)) {
      items.push({ key, category, status: 'invalid', message: 'Contém valor placeholder.' });
    } else {
      items.push({ key, category, status: 'ok', message: `Configurada (len=${raw.length}).` });
    }
  };

  checkRequiredText('NFE_IE');
  checkRequiredText('NFE_RAZAO_SOCIAL');
  checkRequiredText('NFE_ENDERECO_LOGRADOURO');
  checkRequiredText('NFE_ENDERECO_NUMERO');
  checkRequiredText('NFE_ENDERECO_BAIRRO');
  checkRequiredText('NFE_ENDERECO_CIDADE');

  const uf = env.NFE_ENDERECO_UF?.trim().toUpperCase();
  items.push({
    key: 'NFE_ENDERECO_UF',
    category: 'nfe',
    status: !uf ? 'missing' : /^[A-Z]{2}$/.test(uf) ? 'ok' : 'invalid',
    message: !uf ? 'Ausente.' : /^[A-Z]{2}$/.test(uf) ? `Configurada (${uf}).` : 'UF inválida.',
  });

  const cepDigits = onlyDigits(env.NFE_ENDERECO_CEP || '');
  items.push({
    key: 'NFE_ENDERECO_CEP',
    category: 'nfe',
    status: !env.NFE_ENDERECO_CEP?.trim() ? 'missing' : cepDigits.length === 8 ? 'ok' : 'invalid',
    message: !env.NFE_ENDERECO_CEP?.trim()
      ? 'Ausente.'
      : cepDigits.length === 8
        ? 'Configurada (8 dígitos).'
        : 'Esperado 8 dígitos numéricos.',
  });

  const crt = env.NFE_CRT?.trim();
  items.push({
    key: 'NFE_CRT',
    category: 'nfe',
    status: !crt ? 'warning' : crt === '4' || crt === '1' ? 'ok' : 'invalid',
    message: !crt
      ? 'Não definida (fallback padrão: 4 = MEI).'
      : crt === '4' || crt === '1'
        ? `Configurada (CRT=${crt}).`
        : 'Esperado "4" (MEI) ou "1" (Simples Nacional).',
  });

  // Cadeia ICP-Brasil em disco
  const icpRaw = env.NFE_ICP_CA_PATH?.trim() || path.join('certs', 'icp-brasil-chain.pem');
  const icpChainPath = path.isAbsolute(icpRaw) ? icpRaw : path.resolve(cwd, icpRaw);
  const icpChainExists = fs.existsSync(icpChainPath);
  items.push({
    key: 'NFE_ICP_CA_PATH (certs/icp-brasil-chain.pem)',
    category: 'nfe',
    status: icpChainExists ? 'ok' : 'missing',
    message: icpChainExists
      ? `Arquivo de cadeia encontrado (${path.relative(cwd, icpChainPath) || icpChainPath}).`
      : 'Arquivo de cadeia ICP-Brasil não encontrado.',
  });

  // Google Drive Backup 5 anos
  const driveJson = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  items.push({
    key: 'GOOGLE_SERVICE_ACCOUNT_JSON',
    category: 'drive',
    status: !driveJson ? 'missing' : isPlaceholder(driveJson) ? 'invalid' : 'ok',
    message: !driveJson
      ? 'Ausente (obrigatória para backup 5 anos em NF-e produção).'
      : isPlaceholder(driveJson)
        ? 'Contém valor placeholder.'
        : `Configurada (len=${driveJson.length}).`,
  });

  const driveFolder = env.DRIVE_FOLDER_ID?.trim();
  items.push({
    key: 'DRIVE_FOLDER_ID',
    category: 'drive',
    status: !driveFolder ? 'missing' : isPlaceholder(driveFolder) ? 'invalid' : 'ok',
    message: !driveFolder
      ? 'Ausente (obrigatória para backup 5 anos em NF-e produção).'
      : isPlaceholder(driveFolder)
        ? 'Contém valor placeholder.'
        : `Configurada (len=${driveFolder.length}).`,
  });

  // PIX Mode
  const pixMode = env.PIX_MODE?.trim().toLowerCase();
  items.push({
    key: 'PIX_MODE',
    category: 'optional',
    status: !pixMode
      ? 'warning'
      : pixMode === 'static' || pixMode === 'mercadopago' || pixMode === 'hybrid'
        ? 'ok'
        : 'invalid',
    message: !pixMode
      ? 'Não definida (fallback automático: "static" sem MP ou "mercadopago" com token).'
      : pixMode === 'static' || pixMode === 'mercadopago' || pixMode === 'hybrid'
        ? `Configurada (${pixMode}).`
        : 'Valor inválido (esperado static, mercadopago ou hybrid).',
  });

  const deployBlockers = items.filter(
    (item) =>
      (item.category === 'deploy' || item.category === 'security') &&
      (item.status === 'missing' || item.status === 'invalid')
  );

  const nfeProdBlockers = items.filter(
    (item) =>
      (item.category === 'nfe' || item.category === 'drive') &&
      (item.status === 'missing' || item.status === 'invalid')
  );

  const readyForDeploy = deployBlockers.length === 0;
  const readyForNfeProd = readyForDeploy && nfeProdBlockers.length === 0 && icpChainExists;

  return {
    ok: readyForDeploy && readyForNfeProd,
    readyForDeploy,
    readyForNfeProd,
    icpChainExists,
    icpChainPath,
    items,
  };
}

export function formatRenderEnvReport(report: RenderEnvCheckReport): string {
  const icon: Record<EnvCheckStatus, string> = {
    ok: '[OK]',
    warning: '[WARN]',
    missing: '[MISSING]',
    invalid: '[INVALID]',
  };

  const lines: string[] = [
    '=== Check Render Env (Read-Only / Zero Secrets) ===',
    ...report.items.map((item) => `${icon[item.status]} [${item.category}] ${item.key}: ${item.message}`),
    '---------------------------------------------------',
    `Cadeia ICP-Brasil presente: ${report.icpChainExists ? 'SIM' : 'NAO'}`,
    `Pronto para Deploy Render (API + DB + Security): ${report.readyForDeploy ? 'SIM' : 'NAO'}`,
    `Pronto para NF-e Producao (Deploy + NF-e + Drive): ${report.readyForNfeProd ? 'SIM' : 'NAO'}`,
  ];

  return lines.join('\n');
}

function isDirectCliRun(): boolean {
  const currentFile = fileURLToPath(import.meta.url);
  const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
  return path.resolve(currentFile).toLowerCase() === invokedFile.toLowerCase();
}

if (isDirectCliRun()) {
  const cwd = process.cwd();
  const envLocal = path.resolve(cwd, '.env.local');
  const envDefault = path.resolve(cwd, '.env');
  if (fs.existsSync(envLocal)) dotenv.config({ path: envLocal, override: false });
  if (fs.existsSync(envDefault)) dotenv.config({ path: envDefault, override: false });

  const report = checkRenderEnv(process.env, { cwd });
  console.log(formatRenderEnvReport(report));

  if (process.argv.includes('--strict') && !report.readyForDeploy) {
    process.exit(1);
  }
}
