import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import type { NFeCsosn } from './types';

let dotenvLoaded = false;

interface DecodedPfxCache {
  sha256: string;
  filePath: string;
}

let decodedPfxCache: DecodedPfxCache | null = null;
let pfxExitCleanupRegistered = false;

function safeRemoveTempPfx(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 0) {
        fs.writeFileSync(filePath, Buffer.alloc(stat.size, 0));
      }
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignora falhas de limpeza no encerramento para não derrubar o processo
  }
}

/**
 * Remove com segurança o arquivo temporário `.pfx` decodificado de `NFE_PFX_BASE64`.
 */
export function cleanupDecodedPfxTempFile(): void {
  if (!decodedPfxCache) return;
  const target = decodedPfxCache.filePath;
  decodedPfxCache = null;
  safeRemoveTempPfx(target);
}

function registerPfxExitCleanup(): void {
  if (pfxExitCleanupRegistered) return;
  pfxExitCleanupRegistered = true;
  process.once('exit', () => {
    cleanupDecodedPfxTempFile();
  });
}

function decodePfxBase64ToTempFile(rawBase64: string): string {
  const sanitized = rawBase64.replace(/\s+/g, '');
  if (!sanitized || sanitized.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(sanitized)) {
    throw new Error(
      'NFE_PFX_BASE64 inválido: esperado conteúdo base64 válido do certificado A1 (.pfx).'
    );
  }

  const pfxBuffer = Buffer.from(sanitized, 'base64');
  if (pfxBuffer.length === 0) {
    throw new Error(
      'NFE_PFX_BASE64 inválido: conteúdo decodificado está vazio.'
    );
  }

  const digest = crypto.createHash('sha256').update(pfxBuffer).digest('hex');

  if (decodedPfxCache && decodedPfxCache.sha256 === digest && fs.existsSync(decodedPfxCache.filePath)) {
    try {
      fs.chmodSync(decodedPfxCache.filePath, 0o600);
    } catch {
      // Ignora em sistemas de arquivos sem suporte POSIX chmod
    }
    return decodedPfxCache.filePath;
  }

  if (decodedPfxCache) {
    safeRemoveTempPfx(decodedPfxCache.filePath);
    decodedPfxCache = null;
  }

  const tempFilePath = path.join(
    os.tmpdir(),
    `sagas-nfe-cert-${process.pid}-${digest.slice(0, 12)}.pfx`
  );

  fs.writeFileSync(tempFilePath, pfxBuffer, { mode: 0o600 });
  try {
    fs.chmodSync(tempFilePath, 0o600);
  } catch {
    // Ignora em sistemas de arquivos sem suporte POSIX chmod
  }

  decodedPfxCache = { sha256: digest, filePath: tempFilePath };
  registerPfxExitCleanup();
  return tempFilePath;
}

/**
 * Resolve o caminho do certificado A1 (.pfx):
 * - Se `NFE_PFX_BASE64` estiver definido, decodifica para `os.tmpdir()` com permissão `0o600`
 *   e reaproveita o arquivo enquanto o hash não mudar (nunca loga o conteúdo ou senha).
 * - Caso contrário, usa `NFE_PFX_PATH` como fallback.
 */
export function resolvePfxPathFromEnv(options?: { skipCertificateFileCheck?: boolean }): string {
  const pfxBase64Raw = process.env.NFE_PFX_BASE64?.trim();
  if (pfxBase64Raw) {
    return decodePfxBase64ToTempFile(pfxBase64Raw);
  }

  const pfxPathRaw = process.env.NFE_PFX_PATH?.trim();
  if (!pfxPathRaw) {
    throw new Error(
      'Variável de ambiente obrigatória ausente: configure NFE_PFX_BASE64 (Render/cloud) ou NFE_PFX_PATH (local). Nunca versione .pfx no repositório.'
    );
  }

  const pfxPath = path.isAbsolute(pfxPathRaw) ? pfxPathRaw : path.resolve(process.cwd(), pfxPathRaw);
  if (!options?.skipCertificateFileCheck && !fs.existsSync(pfxPath)) {
    throw new Error(
      `Certificado A1 (.pfx) não encontrado no caminho informado em NFE_PFX_PATH: "${pfxPath}".`
    );
  }

  return pfxPath;
}

/**
 * Carrega `.env.local` (prioridade) e `.env` sem sobrescrever variáveis já definidas em `process.env`.
 */
export function loadNFeDotenv(cwd: string = process.cwd()): void {
  if (dotenvLoaded) return;
  dotenvLoaded = true;

  const envLocalPath = path.resolve(cwd, '.env.local');
  const envDefaultPath = path.resolve(cwd, '.env');

  if (fs.existsSync(envLocalPath)) {
    dotenv.config({ path: envLocalPath, override: false });
  }
  if (fs.existsSync(envDefaultPath)) {
    dotenv.config({ path: envDefaultPath, override: false });
  }
}

export const UF_TO_CUF: Record<string, number> = {
  RO: 11,
  AC: 12,
  AM: 13,
  RR: 14,
  PA: 15,
  AP: 16,
  TO: 17,
  MA: 21,
  PI: 22,
  CE: 23,
  RN: 24,
  PB: 25,
  PE: 26,
  AL: 27,
  SE: 28,
  BA: 29,
  MG: 31,
  ES: 32,
  RJ: 33,
  SP: 35,
  PR: 41,
  SC: 42,
  RS: 43,
  MS: 50,
  MT: 51,
  GO: 52,
  DF: 53,
};

/**
 * Código IBGE da capital de cada UF como fallback seguro quando `NFE_ENDERECO_CMUN` não for informado.
 */
export const UF_TO_CAPITAL_CMUN: Record<string, number> = {
  RO: 1100205,
  AC: 1200401,
  AM: 1302603,
  RR: 1400100,
  PA: 1501402,
  AP: 1600303,
  TO: 1721000,
  MA: 2111300,
  PI: 2211001,
  CE: 2304400,
  RN: 2408102,
  PB: 2507507,
  PE: 2611606,
  AL: 2704302,
  SE: 2800308,
  BA: 2927408,
  MG: 3106200,
  ES: 3205309,
  RJ: 3304557,
  SP: 3550308,
  PR: 4106902,
  SC: 4205407,
  RS: 4314902,
  MS: 5002704,
  MT: 5103403,
  GO: 5208707,
  DF: 5300108,
};

export interface NFeEmitenteConfig {
  cnpj: string;
  ie?: string;
  razaoSocial: string;
  fantasia: string;
  /** 1 = Simples Nacional, 4 = Simples Nacional - Microempreendedor Individual (MEI, NT 2024.001). */
  crt: 1 | 4;
  endereco: {
    logradouro: string;
    numero: string;
    complemento?: string;
    bairro: string;
    cidade: string;
    codigoMunicipio: number;
    uf: string;
    cep: string;
    telefone?: string;
  };
}

export type NFeEnvironment = 'homologation' | 'production';

export interface NFeRuntimeConfig {
  env: NFeEnvironment;
  /** 1 = Produção (somente com NFE_ALLOW_PRODUCTION=true), 2 = Homologação. */
  ambiente: 1 | 2;
  pfxPath: string;
  pfxPassword: string;
  /** Caminho para cadeia de CAs ICP-Brasil PEM (obrigatória em produção). */
  icpCaChainPath: string;
  emitente: NFeEmitenteConfig;
  cUF: number;
  ncmPadrao: string;
  csosnPadrao: NFeCsosn;
  seriePadrao: string;
  outputDir: string;
}

export interface NFeIssuerPublicSummary {
  razaoSocial: string;
  fantasia: string;
  cnpj: string;
  ie?: string;
  uf: string;
  cidade: string;
  logradouro: string;
  numero: string;
  bairro: string;
  cep: string;
}

export function onlyDigits(value: string): string {
  return value.replace(/\D/g, '');
}

export function normalizeUf(uf: string): string {
  const normalized = (uf || '').trim().toUpperCase();
  if (!UF_TO_CUF[normalized]) {
    throw new Error(`UF inválida: "${uf}". Informe uma sigla de estado brasileiro (ex: SP, RJ, MG).`);
  }
  return normalized;
}

export function resolveCodigoUfIbge(uf: string): number {
  const normalized = normalizeUf(uf);
  return UF_TO_CUF[normalized];
}

export function resolveCodigoMunicipio(uf: string, explicitCmum?: number | string): number {
  const normalizedUf = normalizeUf(uf);
  if (explicitCmum !== undefined && explicitCmum !== null && String(explicitCmum).trim() !== '') {
    const digits = onlyDigits(String(explicitCmum));
    if (digits.length !== 7) {
      throw new Error(`Código IBGE do município (cMun) inválido: "${explicitCmum}". Esperado 7 dígitos.`);
    }
    return Number(digits);
  }
  return UF_TO_CAPITAL_CMUN[normalizedUf];
}

/**
 * Regra fiscal automática de CFOP e idDest para venda de mercadoria (MEI / Simples Nacional):
 * - Mesma UF (operação interna): CFOP 5102, idDest = 1
 * - Outra UF (operação interestadual): CFOP 6102, idDest = 2
 */
export function resolveCfopAndDestino(
  ufEmitente: string,
  ufDestino: string
): { cfop: 5102 | 6102; idDest: 1 | 2 } {
  const origem = normalizeUf(ufEmitente);
  const destino = normalizeUf(ufDestino);
  if (origem === destino) {
    return { cfop: 5102, idDest: 1 };
  }
  return { cfop: 6102, idDest: 2 };
}

export function resolveCsosn(value?: string): NFeCsosn {
  const normalized = (value || '102').trim();
  if (normalized !== '102' && normalized !== '103') {
    throw new Error(
      `CSOSN inválido: "${normalized}". Na Fase 1 são suportados apenas CSOSN "102" ou "103".`
    );
  }
  return normalized;
}

export function resolveCrt(value?: string): 1 | 4 {
  const normalized = (value || '4').trim();
  if (normalized === '1') return 1;
  if (normalized === '4') return 4;
  throw new Error(
    `NFE_CRT inválido: "${normalized}". Valores suportados na Fase 1: "4" (MEI — NT 2024.001) ou "1" (Simples Nacional).`
  );
}

/**
 * TRAVA DE SEGURANÇA (Fase 1 — compatibilidade): exige explicitamente homologation.
 */
export function assertHomologationOnly(envValue: string | undefined = process.env.NFE_ENV): void {
  if (envValue !== 'homologation') {
    throw new Error(
      `BLOQUEADO (Fase 1): NFE_ENV deve ser exatamente "homologation". ` +
        `Valor atual: "${envValue ?? '(não definido)'}". ` +
        `Apontar para produção é estritamente proibido nesta fase.`
    );
  }
}

/**
 * TRAVA DE SEGURANÇA (Fase 2 — Go-Live controlado):
 * - NFE_ENV="homologation" -> permitido (tpAmb=2)
 * - NFE_ENV="production"   -> permitido SOMENTE com NFE_ALLOW_PRODUCTION="true" explícito (tpAmb=1)
 * - Qualquer outro valor   -> BLOQUEADO
 */
export function assertNFeEnvironmentAllowed(
  envValue: string | undefined = process.env.NFE_ENV,
  allowProduction: string | undefined = process.env.NFE_ALLOW_PRODUCTION
): { env: NFeEnvironment; ambiente: 1 | 2 } {
  if (envValue === 'homologation') {
    return { env: 'homologation', ambiente: 2 };
  }
  if (envValue === 'production') {
    if (allowProduction !== 'true') {
      throw new Error(
        `BLOQUEADO: NFE_ENV="production" exige NFE_ALLOW_PRODUCTION="true" explícito no ambiente ` +
          `(após concluir o checklist de go-live em docs/NFE.md).`
      );
    }
    return { env: 'production', ambiente: 1 };
  }
  throw new Error(
    `BLOQUEADO: NFE_ENV deve ser "homologation" (ou "production" com NFE_ALLOW_PRODUCTION="true"). ` +
      `Valor atual: "${envValue ?? '(não definido)'}".`
  );
}

/**
 * Retorna resumo público do emitente (sem segredos/certificado) para impressão na etiqueta 100x150.
 */
export function getIssuerPublicSummary(): NFeIssuerPublicSummary {
  loadNFeDotenv();
  const cnpj = onlyDigits(process.env.NFE_CNPJ || '');
  return {
    razaoSocial: process.env.NFE_RAZAO_SOCIAL?.trim() || 'SAGAS MODA MEI',
    fantasia: process.env.NFE_FANTASIA?.trim() || 'SAGAS.MODA',
    cnpj,
    ie: process.env.NFE_IE?.trim() || undefined,
    uf: (process.env.NFE_ENDERECO_UF || 'SP').trim().toUpperCase(),
    cidade: process.env.NFE_ENDERECO_CIDADE?.trim() || 'Sao Paulo',
    logradouro: process.env.NFE_ENDERECO_LOGRADOURO?.trim() || '',
    numero: process.env.NFE_ENDERECO_NUMERO?.trim() || '',
    bairro: process.env.NFE_ENDERECO_BAIRRO?.trim() || '',
    cep: onlyDigits(process.env.NFE_ENDERECO_CEP || ''),
  };
}

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(
      `Variável de ambiente obrigatória ausente: ${name}. Configure-a no arquivo .env.local (nunca no repositório).`
    );
  }
  return val;
}

export function loadNFeConfig(options?: { skipCertificateFileCheck?: boolean }): NFeRuntimeConfig {
  loadNFeDotenv();

  // Trava obrigatória: produção só com NFE_ALLOW_PRODUCTION=true explícito
  const { env, ambiente } = assertNFeEnvironmentAllowed(
    process.env.NFE_ENV,
    process.env.NFE_ALLOW_PRODUCTION
  );

  const pfxPath = resolvePfxPathFromEnv(options);
  const pfxPassword = requireEnv('NFE_PASSWORD');

  const icpCaChainRaw = process.env.NFE_ICP_CA_PATH?.trim() || path.join('certs', 'icp-brasil-chain.pem');
  const icpCaChainPath = path.isAbsolute(icpCaChainRaw)
    ? icpCaChainRaw
    : path.resolve(process.cwd(), icpCaChainRaw);

  if (env === 'production' && !options?.skipCertificateFileCheck && !fs.existsSync(icpCaChainPath)) {
    throw new Error(
      `Cadeia de CAs ICP-Brasil obrigatória em produção não encontrada em "${icpCaChainPath}". ` +
        `Consulte docs/NFE.md para baixar e montar certs/icp-brasil-chain.pem.`
    );
  }

  const cnpj = onlyDigits(requireEnv('NFE_CNPJ'));
  if (cnpj.length !== 14) {
    throw new Error(`NFE_CNPJ inválido: esperado 14 dígitos numéricos.`);
  }

  const rawIe = process.env.NFE_IE?.trim();
  const ieDigits = rawIe && rawIe.toUpperCase() !== 'ISENTO' ? onlyDigits(rawIe) : undefined;

  const razaoSocial = requireEnv('NFE_RAZAO_SOCIAL');
  const fantasia = process.env.NFE_FANTASIA?.trim() || razaoSocial;

  const logradouro = requireEnv('NFE_ENDERECO_LOGRADOURO');
  const numero = requireEnv('NFE_ENDERECO_NUMERO');
  const complemento = process.env.NFE_ENDERECO_COMPLEMENTO?.trim() || undefined;
  const bairro = requireEnv('NFE_ENDERECO_BAIRRO');
  const cidade = requireEnv('NFE_ENDERECO_CIDADE');
  const uf = normalizeUf(requireEnv('NFE_ENDERECO_UF'));
  const cep = onlyDigits(requireEnv('NFE_ENDERECO_CEP'));
  if (cep.length !== 8) {
    throw new Error(`NFE_ENDERECO_CEP inválido: esperado 8 dígitos numéricos.`);
  }

  const telefoneRaw = process.env.NFE_ENDERECO_FONE?.trim();
  const telefone = telefoneRaw ? onlyDigits(telefoneRaw) : undefined;
  const codigoMunicipio = resolveCodigoMunicipio(uf, process.env.NFE_ENDERECO_CMUN);

  const ncmPadrao = onlyDigits(process.env.NFE_NCM_PADRAO?.trim() || '61091000');
  if (ncmPadrao.length !== 8) {
    throw new Error(`NFE_NCM_PADRAO inválido: "${ncmPadrao}". Esperado NCM com 8 dígitos.`);
  }

  const csosnPadrao = resolveCsosn(process.env.NFE_CSOSN);
  const crt = resolveCrt(process.env.NFE_CRT);
  const seriePadrao = String(Number(process.env.NFE_SERIE?.trim() || '1'));
  if (!/^\d{1,3}$/.test(seriePadrao)) {
    throw new Error(`NFE_SERIE inválido: "${process.env.NFE_SERIE}".`);
  }

  const outputDir = path.resolve(
    process.cwd(),
    process.env.NFE_OUTPUT_DIR?.trim() || path.join('tmp', 'nfe-teste')
  );

  return {
    env,
    ambiente,
    pfxPath,
    pfxPassword,
    icpCaChainPath,
    emitente: {
      cnpj,
      ie: ieDigits,
      razaoSocial,
      fantasia,
      crt,
      endereco: {
        logradouro,
        numero,
        complemento,
        bairro,
        cidade,
        codigoMunicipio,
        uf,
        cep,
        telefone,
      },
    },
    cUF: resolveCodigoUfIbge(uf),
    ncmPadrao,
    csosnPadrao,
    seriePadrao,
    outputDir,
  };
}
