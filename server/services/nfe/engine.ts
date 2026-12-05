import fs from 'node:fs';
import path from 'node:path';
import NFeWizard from 'nfewizard-io';
import { NFE_GerarDanfe } from '@nfewizard/danfe';
import { logger as nfeWizardLogger } from '@nfewizard/shared';
import type {
  Cancelamento,
  CartaDeCorrecao,
  DetProd,
  NFe,
  NFeWizardProps,
} from '@nfewizard/types';
import {
  assertNFeEnvironmentAllowed,
  loadNFeConfig,
  normalizeUf,
  onlyDigits,
  resolveCfopAndDestino,
  resolveCodigoMunicipio,
  resolveCsosn,
  type NFeRuntimeConfig,
} from './config';
import { consultarSitNFeSoap, transmitirEnviNFe } from './transmit';
import type {
  CancelarNFeResult,
  CartaCorrecaoResult,
  ConsultaNFeStatus,
  EmitirNFePayload,
  EmitirNFeResult,
} from './types';

const HOMOLOGACAO_DEST_XNOME =
  'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

const CCE_CONDICAO_USO =
  'A Carta de Correcao e disciplinada pelo paragrafo 1o-A do art. 7o do Convenio S/N, ' +
  'de 15 de dezembro de 1970 e pode ser utilizada para regularizacao de erro ocorrido na ' +
  'emissao de documento fiscal, desde que o erro nao esteja relacionado com: I - as variaveis ' +
  'que determinam o valor do imposto tais como: base de calculo, aliquota, diferenca de preco, ' +
  'quantidade, valor da operacao ou da prestacao; II - a correcao de dados cadastrais que ' +
  'implique mudanca do remetente ou do destinatario; III - a data de emissao ou de saida.';

const INVALID_CNF_PATTERNS = new Set([
  '00000000',
  '11111111',
  '22222222',
  '33333333',
  '44444444',
  '55555555',
  '66666666',
  '77777777',
  '88888888',
  '99999999',
  '12345678',
  '23456789',
  '34567890',
  '45678901',
  '56789012',
  '67890123',
  '78901234',
  '89012345',
  '90123456',
  '01234567',
]);

function formatDecimal(value: number, decimals: number = 2): string {
  return Number(value || 0).toFixed(decimals);
}

/**
 * Formata data no padrão UTC exigido pela SEFAZ: AAAA-MM-DDThh:mm:ss-03:00
 */
export function formatSefazDateTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMin);
  const offHours = pad(Math.floor(absOffset / 60));
  const offMinutes = pad(absOffset % 60);

  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${offHours}:${offMinutes}`
  );
}

/**
 * Gera código numérico aleatório de 8 dígitos respeitando regra de validação 897 da SEFAZ.
 */
function generateSafeCnf(nNF: number): string {
  const nNfStr = String(nNF).padStart(8, '0').slice(-8);
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = String(Math.floor(10000000 + Math.random() * 89999999));
    if (!INVALID_CNF_PATTERNS.has(candidate) && candidate !== nNfStr) {
      return candidate;
    }
  }
  return '47291836';
}

function generateDefaultTestNumber(): number {
  // Número seguro baseado em timestamp (9 dígitos máx., evitando colisão em testes repetidos)
  return Number(String(Date.now()).slice(-7));
}

function validateChave44(chave44: string): string {
  const normalized = onlyDigits(chave44);
  if (normalized.length !== 44) {
    throw new Error(`Chave de acesso inválida: "${chave44}". Esperado exatamente 44 dígitos.`);
  }
  return normalized;
}

/**
 * Aguarda o WriteStream interno do `@nfewizard/danfe` finalizar a gravação do PDF em disco.
 */
async function waitForPdfFlush(filePath: string, timeoutMs: number = 10000): Promise<Buffer> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const buf = fs.readFileSync(filePath);
      if (buf.length > 100 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
        const tail = buf.subarray(Math.max(0, buf.length - 64)).toString('ascii');
        if (tail.includes('%%EOF')) {
          return buf;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timeout ao aguardar geração completa do PDF DANFE em "${filePath}".`);
}

/**
 * Constrói o documento JSON de NF-e 4.00 no padrão esperado pelo NFeWizard-io v3.0.0.
 * Exportado internamente apenas para testes unitários/verificação offline (NÃO re-exportado em nfe.ts).
 */
export function buildNFeDocument(
  payload: EmitirNFePayload,
  config: NFeRuntimeConfig
): NFe {
  // Valida trava de ambiente (homologation livre; production exige NFE_ALLOW_PRODUCTION=true)
  const { ambiente } = assertNFeEnvironmentAllowed(
    config.env,
    process.env.NFE_ALLOW_PRODUCTION
  );
  if (config.ambiente !== ambiente) {
    throw new Error(`BLOQUEADO: ambiente inconsistente (${config.ambiente}) para env="${config.env}".`);
  }
  const isHomologation = config.ambiente === 2;

  if (!payload.itens || payload.itens.length === 0) {
    throw new Error('Payload de emissão inválido: informe ao menos 1 item.');
  }

  const ufDestino = normalizeUf(payload.destinatario.endereco.uf);
  const { cfop, idDest } = resolveCfopAndDestino(config.emitente.endereco.uf, ufDestino);
  const destDoc = onlyDigits(payload.destinatario.documento);
  if (destDoc.length !== 11 && destDoc.length !== 14) {
    throw new Error(
      `Documento do destinatário inválido: "${payload.destinatario.documento}". Informe CPF (11) ou CNPJ (14).`
    );
  }

  const destCep = onlyDigits(payload.destinatario.endereco.cep);
  if (destCep.length !== 8) {
    throw new Error(
      `CEP do destinatário inválido: "${payload.destinatario.endereco.cep}". Esperado 8 dígitos.`
    );
  }

  const destCMun = resolveCodigoMunicipio(
    ufDestino,
    payload.destinatario.endereco.codigoMunicipio
  );

  const nNF = payload.numero ?? generateDefaultTestNumber();
  const serie = String(payload.serie ?? config.seriePadrao);
  const dhEmi = formatSefazDateTime(payload.dataEmissao ?? new Date());
  const defaultCsosn = resolveCsosn(payload.csosn ?? config.csosnPadrao);

  let totalProdutos = 0;
  let totalFrete = Number(payload.valorFrete ?? 0);
  let totalDesconto = Number(payload.valorDesconto ?? 0);

  let somaFreteItens = 0;
  let somaDescontoItens = 0;

  const itemValues = payload.itens.map((item, idx) => {
    if (item.quantidade <= 0 || item.valorUnitario <= 0) {
      throw new Error(
        `Item #${idx + 1} (${item.codigo}) inválido: quantidade e valorUnitario devem ser maiores que zero.`
      );
    }
    return Number((item.quantidade * item.valorUnitario).toFixed(2));
  });

  const somaBrutaItens = Number(itemValues.reduce((acc, v) => acc + v, 0).toFixed(2));
  const explicitFreteSum = Number(
    payload.itens.reduce((acc, it) => acc + Number(it.frete ?? 0), 0).toFixed(2)
  );
  const explicitDescSum = Number(
    payload.itens.reduce((acc, it) => acc + Number(it.desconto ?? 0), 0).toFixed(2)
  );

  // Rateio proporcional de frete/desconto informados no nível da nota ANTES de montar `prod`
  // (garante ordem exata do schema XML leiauteNFe_v4.00: vUnTrib -> vFrete -> vDesc -> indTot)
  const fretePorItem: number[] = payload.itens.map((it) => Number(it.frete ?? 0));
  if (totalFrete > 0 && explicitFreteSum === 0 && somaBrutaItens > 0) {
    let accFrete = 0;
    for (let i = 0; i < payload.itens.length; i++) {
      if (i === payload.itens.length - 1) {
        fretePorItem[i] = Number((totalFrete - accFrete).toFixed(2));
      } else {
        const share = Number(((totalFrete * itemValues[i]) / somaBrutaItens).toFixed(2));
        fretePorItem[i] = share;
        accFrete = Number((accFrete + share).toFixed(2));
      }
    }
  } else if (explicitFreteSum > 0) {
    totalFrete = explicitFreteSum;
  }

  const descPorItem: number[] = payload.itens.map((it) => Number(it.desconto ?? 0));
  if (totalDesconto > 0 && explicitDescSum === 0 && somaBrutaItens > 0) {
    let accDesc = 0;
    for (let i = 0; i < payload.itens.length; i++) {
      if (i === payload.itens.length - 1) {
        descPorItem[i] = Number((totalDesconto - accDesc).toFixed(2));
      } else {
        const share = Number(((totalDesconto * itemValues[i]) / somaBrutaItens).toFixed(2));
        descPorItem[i] = share;
        accDesc = Number((accDesc + share).toFixed(2));
      }
    }
  } else if (explicitDescSum > 0) {
    totalDesconto = explicitDescSum;
  }

  const detItens: DetProd[] = payload.itens.map((item, idx) => {
    const ncm = onlyDigits(item.ncm || config.ncmPadrao);
    if (ncm.length !== 8) {
      throw new Error(`NCM inválido no item #${idx + 1}: "${ncm}". Esperado 8 dígitos.`);
    }

    const itemCsosn = Number(resolveCsosn(item.csosn ?? defaultCsosn)) as 102 | 103;
    const vProdItem = itemValues[idx];
    totalProdutos = Number((totalProdutos + vProdItem).toFixed(2));

    const vFreteItem = fretePorItem[idx];
    const vDescItem = descPorItem[idx];
    somaFreteItens = Number((somaFreteItens + vFreteItem).toFixed(2));
    somaDescontoItens = Number((somaDescontoItens + vDescItem).toFixed(2));

    const unidade = (item.unidade || 'UN').trim().toUpperCase();

    return {
      prod: {
        cProd: item.codigo,
        cEAN: 'SEM GTIN',
        xProd:
          isHomologation && idx === 0
            ? 'NOTA FISCAL EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL'
            : item.descricao,
        NCM: ncm,
        CFOP: cfop,
        uCom: unidade,
        qCom: item.quantidade,
        vUnCom: formatDecimal(item.valorUnitario, 2),
        vProd: formatDecimal(vProdItem, 2),
        cEANTrib: 'SEM GTIN',
        uTrib: unidade,
        qTrib: item.quantidade,
        vUnTrib: formatDecimal(item.valorUnitario, 2),
        ...(vFreteItem > 0 ? { vFrete: formatDecimal(vFreteItem, 2) } : {}),
        ...(vDescItem > 0 ? { vDesc: formatDecimal(vDescItem, 2) } : {}),
        indTot: 1,
      },
      imposto: {
        ICMS: {
          ICMSSN102: {
            orig: item.origem ?? 0,
            CSOSN: itemCsosn,
          },
        },
        PIS: {
          PISOutr: {
            CST: '99',
            vBC: '0.00' as any,
            pPIS: '0.00' as any,
            vPIS: '0.00' as any,
          },
        },
        COFINS: {
          COFINSOutr: {
            CST: '99',
            vBC: '0.00' as any,
            pCOFINS: '0.00' as any,
            vCOFINS: '0.00' as any,
          },
        },
      },
    };
  });

  totalFrete = somaFreteItens;
  totalDesconto = somaDescontoItens;

  const valorTotalNota = Number((totalProdutos + totalFrete - totalDesconto).toFixed(2));
  const meioPagamento = payload.pagamento?.meio ?? '17'; // 17 = PIX
  const valorPagamento = payload.pagamento?.valor ?? valorTotalNota;
  const indPag = payload.pagamento?.indicador ?? 0;

  const detPagEntry: Record<string, unknown> = {
    indPag,
    tPag: meioPagamento,
    vPag: formatDecimal(valorPagamento, 2),
  };

  if (meioPagamento === '17' || meioPagamento === '03' || meioPagamento === '04') {
    detPagEntry.card = {
      tpIntegra: payload.pagamento?.tipoIntegracao ?? '2',
    };
  }

  const emitEnder: Record<string, unknown> = {
    xLgr: config.emitente.endereco.logradouro,
    nro: config.emitente.endereco.numero,
    ...(config.emitente.endereco.complemento
      ? { xCpl: config.emitente.endereco.complemento }
      : {}),
    xBairro: config.emitente.endereco.bairro,
    cMun: config.emitente.endereco.codigoMunicipio,
    xMun: config.emitente.endereco.cidade,
    UF: config.emitente.endereco.uf,
    CEP: config.emitente.endereco.cep,
    cPais: 1058,
    xPais: 'BRASIL',
    ...(config.emitente.endereco.telefone
      ? { fone: config.emitente.endereco.telefone }
      : {}),
  };

  const destEnder: Record<string, unknown> = {
    xLgr: payload.destinatario.endereco.logradouro,
    nro: payload.destinatario.endereco.numero,
    ...(payload.destinatario.endereco.complemento
      ? { xCpl: payload.destinatario.endereco.complemento }
      : {}),
    xBairro: payload.destinatario.endereco.bairro,
    cMun: destCMun,
    xMun: payload.destinatario.endereco.cidade,
    UF: ufDestino,
    CEP: destCep,
    cPais: 1058,
    xPais: 'BRASIL',
    ...(payload.destinatario.endereco.telefone
      ? { fone: onlyDigits(payload.destinatario.endereco.telefone) }
      : {}),
  };

  const indIEDest = payload.destinatario.indIEDest ?? 9;
  const destIe =
    indIEDest === 1 && payload.destinatario.ie
      ? onlyDigits(payload.destinatario.ie)
      : undefined;

  const nfeDoc: NFe = {
    idLote: Number(String(Date.now()).slice(-9)),
    indSinc: 1,
    NFe: {
      infNFe: {
        ide: {
          cUF: config.cUF,
          cNF: generateSafeCnf(nNF),
          natOp: payload.naturezaOperacao || 'VENDA DE MERCADORIA',
          mod: 55,
          serie,
          nNF,
          dhEmi,
          tpNF: 1, // 1 = Saída
          idDest,
          cMunFG: config.emitente.endereco.codigoMunicipio,
          tpImp: 1, // 1 = DANFE Normal Retrato
          tpEmis: 1, // 1 = Emissão normal
          cDV: 0, // Reservado na posição exata do schema (preenchido por NFE_GerarXml)
          tpAmb: config.ambiente, // 2 = Homologação | 1 = Produção (somente com NFE_ALLOW_PRODUCTION=true)
          finNFe: 1, // 1 = NF-e normal
          indFinal: 1, // 1 = Consumidor final
          indPres: 2, // 2 = Operação não presencial, pela Internet
          indIntermed: 0, // 0 = Sem intermediador (site próprio)
          procEmi: 0, // 0 = Aplicativo do contribuinte
          verProc: 'SAGAS-NFE-1.0.0',
        },
        emit: {
          // nfewizard-io v3.0.0 exige a chave `CNPJCPF` em emit e converte internamente para `CNPJ`
          CNPJCPF: config.emitente.cnpj,
          xNome: config.emitente.razaoSocial,
          xFant: config.emitente.fantasia,
          enderEmit: emitEnder as any,
          ...(config.emitente.ie ? { IE: config.emitente.ie } : {}),
          CRT: config.emitente.crt,
        },
        dest: {
          CNPJCPF: destDoc,
          xNome: isHomologation ? HOMOLOGACAO_DEST_XNOME : payload.destinatario.nome,
          enderDest: destEnder as any,
          indIEDest,
          ...(destIe ? { IE: destIe } : {}),
          ...(payload.destinatario.email ? { email: payload.destinatario.email } : {}),
        },
        det: detItens,
        total: {
          ICMSTot: {
            vBC: '0.00',
            vICMS: '0.00',
            vICMSDeson: '0.00',
            vFCP: '0.00',
            vBCST: '0.00',
            vST: '0.00',
            vFCPST: '0.00',
            vFCPSTRet: '0.00',
            vProd: formatDecimal(totalProdutos, 2),
            vFrete: formatDecimal(totalFrete, 2),
            vSeg: '0.00',
            vDesc: formatDecimal(totalDesconto, 2),
            vII: '0.00',
            vIPI: '0.00',
            vIPIDevol: '0.00',
            vPIS: '0.00',
            vCOFINS: '0.00',
            vOutro: '0.00',
            vNF: formatDecimal(valorTotalNota, 2),
          },
        },
        transp: {
          modFrete: totalFrete > 0 ? 0 : 9,
        },
        pag: {
          detPag: [detPagEntry as any],
        },
        infAdic: {
          infCpl:
            payload.informacoesComplementares ||
            (isHomologation
              ? 'DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE IPI. AMBIENTE DE HOMOLOGACAO.'
              : 'DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL. NAO GERA DIREITO A CREDITO FISCAL DE IPI.'),
        },
      },
    },
  };

  return nfeDoc;
}

/**
 * Inicializa instância NFeWizard-io configurada exclusivamente para SEFAZ Homologação (tpAmb=2).
 */
async function createWizard(config: NFeRuntimeConfig): Promise<NFeWizard> {
  assertNFeEnvironmentAllowed(config.env, process.env.NFE_ALLOW_PRODUCTION);
  fs.mkdirSync(config.outputDir, { recursive: true });

  // Silencia o logger interno do @nfewizard/shared para impedir o fallback do Winston
  // (que despeja JSON bruto no stdout quando não há transports, expondo senhaCertificado)
  const internalLogger = nfeWizardLogger as unknown as {
    isInitialized?: boolean;
    logger?: { silent?: boolean };
  };
  internalLogger.isInitialized = true;
  if (internalLogger.logger) {
    internalLogger.logger.silent = true;
  }

  const wizardConfig: NFeWizardProps = {
    dfe: {
      armazenarXMLAutorizacao: true,
      pathXMLAutorizacao: config.outputDir,
      armazenarXMLConsulta: false,
      armazenarXMLRetorno: false,
      armazenarRetornoEmJSON: false,
      incluirTimestampNoNomeDosArquivos: false,
      exibirMarcaDaguaDanfe: false,
      pathCertificado: config.pfxPath,
      senhaCertificado: config.pfxPassword,
      UF: config.emitente.endereco.uf,
      CPFCNPJ: config.emitente.cnpj,
    },
    nfe: {
      ambiente: config.ambiente,
      versaoDF: '4.00',
    },
    lib: {
      connection: {
        timeout: 30000,
      },
      log: {
        exibirLogNoConsole: false,
        armazenarLogs: false,
      },
      useOpenSSL: false,
      useForSchemaValidation: 'validateSchemaJsBased',
    },
  };

  const wizard = new NFeWizard();
  await wizard.NFE_LoadEnvironment({ config: wizardConfig });
  return wizard;
}

/**
 * Gera o DANFE em PDF usando EXCLUSIVAMENTE `@nfewizard/danfe` (nunca o método depreciado da `nfewizard-io`).
 */
export async function gerarDanfePdfFromData(params: {
  data: string | { NFe: any; protNFe?: any };
  chave44: string;
  outputPath: string;
}): Promise<{ pdfBuffer: Buffer; danfePdfBase64: string }> {
  fs.mkdirSync(path.dirname(params.outputPath), { recursive: true });

  if (typeof params.data === 'string') {
    await NFE_GerarDanfe({
      data: params.data,
      chave: params.chave44,
      outputPath: params.outputPath,
    });
  } else {
    await NFE_GerarDanfe({
      data: params.data,
      chave: params.chave44,
      outputPath: params.outputPath,
    });
  }

  const pdfBuffer = await waitForPdfFlush(params.outputPath);
  return {
    pdfBuffer,
    danfePdfBase64: pdfBuffer.toString('base64'),
  };
}

function buildFallbackNfeProcXml(xmlAssinado: string, infProt: any): string {
  const cleanNfe = xmlAssinado.replace(/^<\?xml[^>]*\?>\s*/i, '');
  const protId = infProt?.nProt ? ` Id="ID${infProt.nProt}"` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">` +
    `${cleanNfe}` +
    `<protNFe versao="4.00">` +
    `<infProt${protId}>` +
    `<tpAmb>${infProt?.tpAmb ?? 2}</tpAmb>` +
    `<verAplic>${infProt?.verAplic ?? ''}</verAplic>` +
    `<chNFe>${infProt?.chNFe ?? ''}</chNFe>` +
    `<dhRecbto>${infProt?.dhRecbto ?? ''}</dhRecbto>` +
    `<nProt>${infProt?.nProt ?? ''}</nProt>` +
    `<digVal>${infProt?.digVal ?? ''}</digVal>` +
    `<cStat>${infProt?.cStat ?? ''}</cStat>` +
    `<xMotivo>${infProt?.xMotivo ?? ''}</xMotivo>` +
    `</infProt>` +
    `</protNFe>` +
    `</nfeProc>`
  );
}

function extractFirstEventInfo(response: any): {
  cStat: string;
  xMotivo: string;
  nProt: string;
} {
  const batches = Array.isArray(response) ? response : [response];
  for (const batch of batches) {
    const retEnv = batch?.retEnvEvento ?? batch;
    const retEventoRaw = retEnv?.retEvento;
    const retEvento = Array.isArray(retEventoRaw) ? retEventoRaw[0] : retEventoRaw;
    const infEvento = retEvento?.infEvento;
    if (infEvento) {
      return {
        cStat: String(infEvento.cStat ?? ''),
        xMotivo: String(infEvento.xMotivo ?? ''),
        nProt: String(infEvento.nProt ?? ''),
      };
    }
  }
  throw new Error(`Resposta inesperada da SEFAZ no evento: ${JSON.stringify(response)}`);
}

export async function emitirNFeEngine(payload: EmitirNFePayload): Promise<EmitirNFeResult> {
  const config = loadNFeConfig();
  const nfeDoc = buildNFeDocument(payload, config);
  const wizard = await createWizard(config);

  // Gera e assina o XML via NFeWizard-io sem passar pelo pré-validador de schema bugado da v3.0.0
  const { xmlEnviNFe, nfes } = await wizard.NFE_GerarXml(nfeDoc);
  const xmlAssinado = nfes?.[0]?.xmlAssinado;
  if (!xmlEnviNFe || !xmlAssinado) {
    throw new Error('Falha ao gerar/assinar XML da NF-e via NFE_GerarXml.');
  }

  // Transmissão direta SOAP 1.2 com TLS mútuo (certificado A1) para a SEFAZ
  let ret;
  try {
    ret = await transmitirEnviNFe(xmlEnviNFe, config);
  } catch (err: any) {
    if (err?.code === 'SEFAZ_TIMEOUT') {
      err.xmlAssinado = xmlAssinado;
      err.chave44 = err.chave44 || nfes[0]?.chNFe;
    }
    throw err;
  }

  if (ret.cStat !== '104' || !ret.infProt) {
    throw new Error(
      `Lote NF-e não processado pela SEFAZ (cStat=${ret.cStat || 'desconhecido'}): ${ret.xMotivo || 'sem motivo'}`
    );
  }

  const infProt = ret.infProt;
  const cStat = String(infProt.cStat ?? '');
  const xMotivo = String(infProt.xMotivo ?? '');
  const protocolo = String(infProt.nProt ?? '');

  if (cStat !== '100' || !protocolo) {
    throw new Error(`NF-e não autorizada pela SEFAZ (cStat=${cStat}): ${xMotivo}`);
  }

  const chave44 = validateChave44(String(infProt.chNFe ?? nfes[0]?.chNFe ?? ''));

  // Monta XML autorizado completo (nfeProc) e persiste em tmp/nfe-teste/
  const xml = buildFallbackNfeProcXml(xmlAssinado, infProt);
  const savedXmlPath = path.join(config.outputDir, `${chave44}.xml`);
  fs.mkdirSync(config.outputDir, { recursive: true });
  fs.writeFileSync(savedXmlPath, xml, 'utf8');

  // Gera DANFE via pacote oficial @nfewizard/danfe diretamente a partir do XML autorizado (nfeProc)
  const danfePath = path.join(config.outputDir, `${chave44}-danfe.pdf`);
  const { danfePdfBase64 } = await gerarDanfePdfFromData({
    data: xml,
    chave44,
    outputPath: danfePath,
  });

  return {
    chave44,
    protocolo,
    xml,
    danfePdfBase64,
  };
}

export async function consultarNFeEngine(chave44: string): Promise<ConsultaNFeStatus> {
  const chave = validateChave44(chave44);
  const config = loadNFeConfig();
  const wizard = await createWizard(config);

  try {
    const response: any = await wizard.NFE_ConsultaProtocolo(chave);
    const retCons =
      response?.data?.retConsSitNFe ?? response?.retConsSitNFe ?? response?.data ?? response;
    const infProt = retCons?.protNFe?.infProt;

    const cStat = String(retCons?.cStat ?? infProt?.cStat ?? '');
    const xMotivo = String(retCons?.xMotivo ?? response?.xMotivo ?? infProt?.xMotivo ?? '');
    const protocolo = infProt?.nProt ? String(infProt.nProt) : undefined;
    const dataRecebimento = infProt?.dhRecbto
      ? String(infProt.dhRecbto)
      : retCons?.dhRecbto
        ? String(retCons.dhRecbto)
        : undefined;

    return {
      chave44: chave,
      cStat,
      xMotivo,
      protocolo,
      autorizado: cStat === '100' || cStat === '150',
      cancelado: cStat === '101' || cStat === '151' || cStat === '155',
      dataRecebimento,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isSchemaError = /schema|xsd|not expected|expected/i.test(msg);
    if (!isSchemaError) {
      throw err;
    }

    // Fallback SOAP 1.2 direto para consSitNFe 4.00 caso a pré-validação interna da lib falhe
    const ret = await consultarSitNFeSoap(chave, config);
    const cStat = ret.cStat || ret.infProt?.cStat || '';
    const xMotivo = ret.xMotivo || ret.infProt?.xMotivo || '';
    const protocolo = ret.infProt?.nProt || undefined;
    const dataRecebimento = ret.infProt?.dhRecbto || ret.dhRecbto || undefined;

    return {
      chave44: chave,
      cStat,
      xMotivo,
      protocolo,
      autorizado: cStat === '100' || cStat === '150',
      cancelado: cStat === '101' || cStat === '151' || cStat === '155',
      dataRecebimento,
    };
  }
}

export async function cancelarNFeEngine(
  chave44: string,
  justificativa: string
): Promise<CancelarNFeResult> {
  const chave = validateChave44(chave44);
  const xJust = (justificativa || '').trim();
  if (xJust.length < 15 || xJust.length > 255) {
    throw new Error(
      `Justificativa de cancelamento deve ter entre 15 e 255 caracteres (recebido: ${xJust.length}).`
    );
  }

  const config = loadNFeConfig();
  const consulta = await consultarNFeEngine(chave);
  if (!consulta.protocolo) {
    throw new Error(
      `Não foi possível localizar o protocolo de autorização da NF-e ${chave} para cancelamento (cStat=${consulta.cStat}: ${consulta.xMotivo}).`
    );
  }

  const wizard = await createWizard(config);
  const evento: Cancelamento = {
    idLote: Number(String(Date.now()).slice(-9)),
    modelo: '55',
    evento: [
      {
        cOrgao: config.cUF,
        tpAmb: config.ambiente,
        CNPJ: config.emitente.cnpj,
        chNFe: chave,
        dhEvento: formatSefazDateTime(new Date()),
        tpEvento: '110111',
        nSeqEvento: 1,
        verEvento: '1.00',
        detEvento: {
          descEvento: 'Cancelamento',
          nProt: consulta.protocolo,
          xJust,
        },
      },
    ],
  };

  const response = await wizard.NFE_Cancelamento(evento);
  const { cStat, xMotivo, nProt } = extractFirstEventInfo(response);
  if (cStat !== '135' && cStat !== '155' && cStat !== '101') {
    throw new Error(`Cancelamento rejeitado pela SEFAZ (cStat=${cStat}): ${xMotivo}`);
  }

  return { protocolo: nProt };
}

export async function cartaCorrecaoEngine(
  chave44: string,
  texto: string
): Promise<CartaCorrecaoResult> {
  const chave = validateChave44(chave44);
  const xCorrecao = (texto || '').trim();
  if (xCorrecao.length < 15 || xCorrecao.length > 1000) {
    throw new Error(
      `Texto da Carta de Correção (CC-e) deve ter entre 15 e 1000 caracteres (recebido: ${xCorrecao.length}).`
    );
  }

  const config = loadNFeConfig();
  const wizard = await createWizard(config);

  const evento: CartaDeCorrecao = {
    idLote: Number(String(Date.now()).slice(-9)),
    modelo: '55',
    evento: [
      {
        cOrgao: config.cUF,
        tpAmb: config.ambiente,
        CNPJ: config.emitente.cnpj,
        chNFe: chave,
        dhEvento: formatSefazDateTime(new Date()),
        tpEvento: '110110',
        nSeqEvento: 1,
        verEvento: '1.00',
        detEvento: {
          descEvento: 'Carta de Correcao',
          xCorrecao,
          xCondUso: CCE_CONDICAO_USO,
        },
      },
    ],
  };

  const response = await wizard.NFE_CartaDeCorrecao(evento);
  const { cStat, xMotivo, nProt } = extractFirstEventInfo(response);
  if (cStat !== '135') {
    throw new Error(`Carta de Correção rejeitada pela SEFAZ (cStat=${cStat}): ${xMotivo}`);
  }

  return { protocolo: nProt };
}
