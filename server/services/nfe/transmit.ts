import fs from 'node:fs';
import https from 'node:https';
import { createRequire } from 'node:module';
import { URL } from 'node:url';
import {
  assertNFeEnvironmentAllowed,
  normalizeUf,
  type NFeEnvironment,
  type NFeRuntimeConfig,
} from './config';

const require = createRequire(import.meta.url);

interface ExtractedPemCredentials {
  cert: string;
  key: string;
}

/**
 * Extrai certificado e chave privada em PEM a partir do arquivo `.pfx` (PKCS#12) usando `node-forge`.
 * Necessário no Node 20+/22+ (OpenSSL 3), que rejeita cifras legadas RC2-40-CBC/3DES comuns
 * em certificados A1 ICP-Brasil quando passados diretamente via `https.request({ pfx })`.
 */
function extractPemFromPfx(pfxBuffer: Buffer, passphrase: string): ExtractedPemCredentials {
  const forge = require('node-forge');
  const p12Asn1 = forge.asn1.fromDer(pfxBuffer.toString('binary'));
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, passphrase);

  const shroudedBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
    forge.pki.oids.pkcs8ShroudedKeyBag
  ] ?? [];
  const plainKeyBags = p12.getBags({ bagType: forge.pki.oids.keyBag })[
    forge.pki.oids.keyBag
  ] ?? [];
  const keyObj = shroudedBags[0]?.key ?? plainKeyBags[0]?.key;
  if (!keyObj) {
    throw new Error('Não foi possível extrair a chave privada do certificado A1 (.pfx).');
  }

  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[
    forge.pki.oids.certBag
  ] ?? [];
  const certs = certBags.map((b: any) => b?.cert).filter(Boolean);
  if (certs.length === 0) {
    throw new Error('Não foi possível extrair o certificado público do arquivo A1 (.pfx).');
  }

  // Ordena certificado folha (cujo módulo RSA coincide com a chave privada) primeiro na cadeia
  const keyModulusHex: string | undefined = keyObj?.n?.toString?.(16);
  certs.sort((a: any, b: any) => {
    const aMatch = keyModulusHex && a?.publicKey?.n?.toString?.(16) === keyModulusHex ? 0 : 1;
    const bMatch = keyModulusHex && b?.publicKey?.n?.toString?.(16) === keyModulusHex ? 0 : 1;
    return aMatch - bMatch;
  });

  const certPem = certs.map((c: any) => forge.pki.certificateToPem(c)).join('\n');
  const keyPem = forge.pki.privateKeyToPem(keyObj);

  return { cert: certPem, key: keyPem };
}

const DEFAULT_TIMEOUT_MS = 30_000;

const SOAP_ACTION_AUTORIZACAO =
  'http://www.portalfiscal.inf.br/nfe/wsdl/NFeAutorizacao4/nfeAutorizacaoLote';

const SOAP_ACTION_CONSULTA =
  'http://www.portalfiscal.inf.br/nfe/wsdl/NFeConsultaProtocolo4/nfeConsultaNF';

/**
 * Mapa de webservices SEFAZ por UF e ambiente.
 * Produção exige explicitamente NFE_ALLOW_PRODUCTION=true (verificado em assertNFeEnvironmentAllowed).
 */
const SEFAZ_ENDPOINTS: Record<
  string,
  Partial<Record<NFeEnvironment, { autorizacao: string; consulta: string }>>
> = {
  SP: {
    homologation: {
      autorizacao: 'https://homologacao.nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx',
      consulta: 'https://homologacao.nfe.fazenda.sp.gov.br/ws/nfeconsultaprotocolo4.asmx',
    },
    production: {
      autorizacao: 'https://nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx',
      consulta: 'https://nfe.fazenda.sp.gov.br/ws/nfeconsultaprotocolo4.asmx',
    },
  },
};

export interface InfProtParsed {
  tpAmb?: string;
  verAplic?: string;
  chNFe: string;
  dhRecbto?: string;
  nProt?: string;
  digVal?: string;
  cStat: string;
  xMotivo: string;
}

export interface RetEnviNFeResult {
  cStat: string;
  xMotivo: string;
  infProt?: InfProtParsed;
  raw: string;
}

export interface RetConsSitNFeResult {
  cStat: string;
  xMotivo: string;
  chNFe?: string;
  dhRecbto?: string;
  infProt?: InfProtParsed;
  raw: string;
}

export function resolveSefazEndpoint(
  uf: string,
  env: string,
  service: 'autorizacao' | 'consulta',
  allowProduction: string | undefined = process.env.NFE_ALLOW_PRODUCTION
): string {
  const { env: validatedEnv } = assertNFeEnvironmentAllowed(env, allowProduction);
  const normalizedUf = normalizeUf(uf);
  const ufMap = SEFAZ_ENDPOINTS[normalizedUf];
  const url = ufMap?.[validatedEnv]?.[service];
  if (!url) {
    throw new Error(
      `Webservice SEFAZ (${service}) não mapeado para UF="${normalizedUf}" em ambiente="${validatedEnv}".`
    );
  }
  return url;
}

export function stripXmlDeclaration(xml: string): string {
  return xml.replace(/^\uFEFF?\s*<\?xml[\s\S]*?\?>\s*/i, '').trim();
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim();
}

function extractBlock(xml: string, tagName: string): string | undefined {
  const regex = new RegExp(
    `<(?:[\\w-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w-]+:)?${tagName}>`,
    'i'
  );
  const match = xml.match(regex);
  return match ? match[1] : undefined;
}

function extractTagText(xml: string, tagName: string): string | undefined {
  const content = extractBlock(xml, tagName);
  if (content === undefined) return undefined;
  return decodeXmlEntities(content);
}

function removeBlock(xml: string, tagName: string): string {
  const regex = new RegExp(
    `<(?:[\\w-]+:)?${tagName}\\b[^>]*>[\\s\\S]*?<\\/(?:[\\w-]+:)?${tagName}>`,
    'gi'
  );
  return xml.replace(regex, '');
}

function parseInfProtBlock(infProtXml: string): InfProtParsed {
  return {
    tpAmb: extractTagText(infProtXml, 'tpAmb'),
    verAplic: extractTagText(infProtXml, 'verAplic'),
    chNFe: extractTagText(infProtXml, 'chNFe') ?? '',
    dhRecbto: extractTagText(infProtXml, 'dhRecbto'),
    nProt: extractTagText(infProtXml, 'nProt'),
    digVal: extractTagText(infProtXml, 'digVal'),
    cStat: extractTagText(infProtXml, 'cStat') ?? '',
    xMotivo: extractTagText(infProtXml, 'xMotivo') ?? '',
  };
}

export function buildAutorizacaoSoapEnvelope(xmlEnviNFe: string): string {
  const cleanPayload = stripXmlDeclaration(xmlEnviNFe);
  return (
    `<soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">` +
    `<soap12:Body>` +
    `<nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeAutorizacao4">` +
    `${cleanPayload}` +
    `</nfeDadosMsg>` +
    `</soap12:Body>` +
    `</soap12:Envelope>`
  );
}

export function buildConsultaSoapEnvelope(xmlConsSitNFe: string): string {
  const cleanPayload = stripXmlDeclaration(xmlConsSitNFe);
  return (
    `<soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">` +
    `<soap12:Body>` +
    `<nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeConsultaProtocolo4">` +
    `${cleanPayload}` +
    `</nfeDadosMsg>` +
    `</soap12:Body>` +
    `</soap12:Envelope>`
  );
}

export function parseRetEnviNFe(rawXml: string): RetEnviNFeResult {
  const retEnviBlock = extractBlock(rawXml, 'retEnviNFe');
  if (!retEnviBlock) {
    const faultReason =
      extractTagText(rawXml, 'Text') ||
      extractTagText(rawXml, 'faultstring') ||
      rawXml.slice(0, 400);
    throw new Error(`Resposta SEFAZ sem tag <retEnviNFe>: ${faultReason}`);
  }

  const protNFeBlock = extractBlock(retEnviBlock, 'protNFe');
  const headerOnly = removeBlock(retEnviBlock, 'protNFe');

  const cStat = extractTagText(headerOnly, 'cStat') ?? '';
  const xMotivo = extractTagText(headerOnly, 'xMotivo') ?? '';

  let infProt: InfProtParsed | undefined;
  if (cStat === '104' && protNFeBlock) {
    const infProtBlock = extractBlock(protNFeBlock, 'infProt');
    if (infProtBlock) {
      infProt = parseInfProtBlock(infProtBlock);
    }
  }

  return {
    cStat,
    xMotivo,
    ...(infProt ? { infProt } : {}),
    raw: rawXml,
  };
}

export function parseRetConsSitNFe(rawXml: string): RetConsSitNFeResult {
  const retConsBlock = extractBlock(rawXml, 'retConsSitNFe');
  if (!retConsBlock) {
    const faultReason =
      extractTagText(rawXml, 'Text') ||
      extractTagText(rawXml, 'faultstring') ||
      rawXml.slice(0, 400);
    throw new Error(`Resposta SEFAZ sem tag <retConsSitNFe>: ${faultReason}`);
  }

  const protNFeBlock = extractBlock(retConsBlock, 'protNFe');
  const headerOnly = removeBlock(removeBlock(retConsBlock, 'protNFe'), 'procEventoNFe');

  const cStat = extractTagText(headerOnly, 'cStat') ?? '';
  const xMotivo = extractTagText(headerOnly, 'xMotivo') ?? '';
  const chNFe = extractTagText(headerOnly, 'chNFe');
  const dhRecbto = extractTagText(headerOnly, 'dhRecbto');

  let infProt: InfProtParsed | undefined;
  if (protNFeBlock) {
    const infProtBlock = extractBlock(protNFeBlock, 'infProt');
    if (infProtBlock) {
      infProt = parseInfProtBlock(infProtBlock);
    }
  }

  return {
    cStat,
    xMotivo,
    chNFe,
    dhRecbto,
    ...(infProt ? { infProt } : {}),
    raw: rawXml,
  };
}

function postSoap12(params: {
  url: string;
  soapAction: string;
  envelope: string;
  cfg: NFeRuntimeConfig;
  chaveHint?: string;
  timeoutMs?: number;
}): Promise<string> {
  const { env: validatedEnv, ambiente } = assertNFeEnvironmentAllowed(
    params.cfg.env,
    process.env.NFE_ALLOW_PRODUCTION
  );
  if (params.cfg.ambiente !== ambiente) {
    throw new Error(
      `Inconsistência de ambiente NF-e: env="${validatedEnv}" exige ambiente=${ambiente}.`
    );
  }

  const parsedUrl = new URL(params.url);
  const pfxBuffer = fs.readFileSync(params.cfg.pfxPath);
  const { cert, key } = extractPemFromPfx(pfxBuffer, params.cfg.pfxPassword);
  const bodyBuffer = Buffer.from(params.envelope, 'utf8');
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // Em produção: validação TLS estrita com cadeia ICP-Brasil obrigatória (certs/icp-brasil-chain.pem)
  // Em homologação: rejectUnauthorized=false (cadeia ICP-Brasil fora do trust store padrão do Node)
  let caChain: Buffer | undefined;
  let rejectUnauthorized = false;
  if (validatedEnv === 'production') {
    if (!fs.existsSync(params.cfg.icpCaChainPath)) {
      throw new Error(
        `Cadeia ICP-Brasil obrigatória em produção não encontrada em "${params.cfg.icpCaChainPath}".`
      );
    }
    caChain = fs.readFileSync(params.cfg.icpCaChainPath);
    rejectUnauthorized = true;
  }

  return new Promise<string>((resolve, reject) => {
    let settled = false;

    const req = https.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        cert,
        key,
        ...(caChain ? { ca: caChain } : {}),
        rejectUnauthorized,
        headers: {
          'Content-Type': `application/soap+xml; charset=utf-8; action="${params.soapAction}"`,
          'Content-Length': bodyBuffer.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const responseText = Buffer.concat(chunks).toString('utf8');
          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            reject(
              new Error(
                `SEFAZ retornou HTTP ${statusCode} em ${parsedUrl.hostname}${parsedUrl.pathname}: ${responseText.slice(0, 500)}`
              )
            );
            return;
          }
          resolve(responseText);
        });
      }
    );

    req.on('timeout', () => {
      if (settled) return;
      settled = true;
      req.destroy();
      const chaveMsg = params.chaveHint
        ? ` Consulte a situação da NF-e pela chave ${params.chaveHint} via consultarNFe() antes de qualquer ação para evitar rejeição 204 (duplicidade).`
        : ' Consulte a situação da NF-e pela chave de acesso via consultarNFe() antes de tentar reenviar (evite rejeição 204 duplicidade).';
      console.error(
        `[SEFAZ Timeout] Tempo limite de ${timeoutMs}ms excedido em ${parsedUrl.hostname}${parsedUrl.pathname}. NÃO reenvie cegamente.${chaveMsg}`
      );
      const timeoutErr: any = new Error(
        `Timeout (${timeoutMs}ms) ao comunicar com SEFAZ. NÃO reenvie automaticamente.${chaveMsg}`
      );
      timeoutErr.code = 'SEFAZ_TIMEOUT';
      if (params.chaveHint) {
        timeoutErr.chave44 = params.chaveHint;
      }
      reject(timeoutErr);
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(new Error(`Erro de comunicação TLS/HTTPS com SEFAZ: ${err.message}`));
    });

    req.write(bodyBuffer);
    req.end();
  });
}

/**
 * Transmite um lote `enviNFe` já assinado diretamente à SEFAZ via SOAP 1.2 (node:https + mTLS A1),
 * contornando o bug de pré-validação de schema interno da nfewizard-io@3.0.0.
 */
export async function transmitirEnviNFe(
  xmlEnviNFe: string,
  cfg: NFeRuntimeConfig
): Promise<RetEnviNFeResult> {
  assertNFeEnvironmentAllowed(cfg.env, process.env.NFE_ALLOW_PRODUCTION);
  const url = resolveSefazEndpoint(cfg.emitente.endereco.uf, cfg.env, 'autorizacao');
  const envelope = buildAutorizacaoSoapEnvelope(xmlEnviNFe);
  const chaveHint = xmlEnviNFe.match(/Id="NFe(\d{44})"/)?.[1];

  const raw = await postSoap12({
    url,
    soapAction: SOAP_ACTION_AUTORIZACAO,
    envelope,
    cfg,
    chaveHint,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });

  return parseRetEnviNFe(raw);
}

/**
 * Consulta direta de situação da NF-e (`consSitNFe` 4.00) via SOAP 1.2 (fallback caso a lib falhe por schema).
 */
export async function consultarSitNFeSoap(
  chave44: string,
  cfg: NFeRuntimeConfig
): Promise<RetConsSitNFeResult> {
  const { ambiente } = assertNFeEnvironmentAllowed(cfg.env, process.env.NFE_ALLOW_PRODUCTION);
  const url = resolveSefazEndpoint(cfg.emitente.endereco.uf, cfg.env, 'consulta');
  const xmlConsSitNFe =
    `<consSitNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">` +
    `<tpAmb>${ambiente}</tpAmb>` +
    `<xServ>CONSULTAR</xServ>` +
    `<chNFe>${chave44}</chNFe>` +
    `</consSitNFe>`;

  const envelope = buildConsultaSoapEnvelope(xmlConsSitNFe);
  const raw = await postSoap12({
    url,
    soapAction: SOAP_ACTION_CONSULTA,
    envelope,
    cfg,
    chaveHint: chave44,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });

  return parseRetConsSitNFe(raw);
}
