/**
 * Orquestrador de Emissão NF-e a partir de Pedido Real do ERP (Neon PostgreSQL).
 *
 * Responsabilidades:
 * - Ler Order + OrderItems + Product (NCM/origem/CSOSN) + Customer (CPF/CNPJ) + Address.
 * - Garantir idempotência (409 se nfeKey44 já existe).
 * - Tratar timeout SEFAZ consultando pela chave ANTES de qualquer reenvio (evitar rejeição 204).
 * - Persistir nfeKey44, nfeNumber, nfeSeries, nfeProtocol, nfeXml, nfeDanfePath/Base64, nfeStatus, nfeError.
 * - Registrar AuditLog imutável e disparar backup assíncrono no Google Drive.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../../db';
import { decryptPii } from '../../utils/piiCrypto';
import { loadNFeConfig, onlyDigits, resolveCsosn } from './config';
import { consultarNFe, emitirNFe, type EmitirNFePayload, type NFeMeioPagamento } from './nfe';
import { gerarDanfePdfFromData } from './engine';
import { enqueueDriveBackup } from './backupDrive';

export interface EmitNFeForOrderOptions {
  orderId: string;
  actorUserId?: string | null;
  ipAddress?: string;
  userAgent?: string;
  /** Permite informar CPF/CNPJ explícito quando o cadastro antigo não possuir CPF numérico no cpfEnc. */
  overrideCustomerDoc?: string;
}

export interface EmitNFeForOrderResponse {
  orderId: string;
  orderNumber: string;
  nfeKey44: string;
  nfeNumber: string;
  nfeSeries: string;
  nfeProtocol: string;
  nfeStatus: 'AUTORIZADA';
  nfeEmittedAt: string;
  nfeDanfePath: string;
  recoveredFromTimeout?: boolean;
}

function makeHttpError(statusCode: number, name: string, message: string, details?: any): Error {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.name = name;
  if (details !== undefined) err.details = details;
  return err;
}

export function extractCustomerCpfCnpj(
  cpfEnc?: string | null,
  overrideDoc?: string | null
): string | null {
  if (overrideDoc) {
    const digits = onlyDigits(overrideDoc);
    if (digits.length === 11 || digits.length === 14) return digits;
  }

  if (!cpfEnc) return null;

  let raw = cpfEnc;
  if (cpfEnc.startsWith('v1:')) {
    try {
      raw = decryptPii(cpfEnc);
    } catch {
      return null;
    }
  }

  const digits = onlyDigits(raw);
  if (digits.length === 11 || digits.length === 14) {
    return digits;
  }
  return null;
}

function mapPaymentMethodToTPag(paymentMethod?: string | null): NFeMeioPagamento {
  const normalized = String(paymentMethod || 'PIX').trim().toUpperCase();
  if (normalized === 'CREDIT_CARD' || normalized === 'CARTAO_CREDITO') return '03';
  if (normalized === 'DEBIT_CARD' || normalized === 'CARTAO_DEBITO') return '04';
  if (normalized === 'BOLETO') return '15';
  if (normalized === 'CASH' || normalized === 'DINHEIRO') return '01';
  return '17'; // PIX
}

async function allocateNextNFeNumber(tenantId: string): Promise<number> {
  const existing = await prisma.order.findMany({
    where: {
      tenantId,
      nfeNumber: { not: null },
    },
    select: { nfeNumber: true },
  });

  let maxNum = 0;
  for (const row of existing) {
    const parsed = Number(onlyDigits(row.nfeNumber || ''));
    if (Number.isFinite(parsed) && parsed > maxNum) {
      maxNum = parsed;
    }
  }

  // Em homologação sem histórico prévio, usa base segura baseada em timestamp (evita colisão com testes anteriores)
  if (maxNum === 0) {
    const env = process.env.NFE_ENV;
    if (env === 'production') {
      return Number(process.env.NFE_INITIAL_NUMBER || '1');
    }
    return Number(String(Date.now()).slice(-6)) + 1;
  }

  return maxNum + 1;
}

export function isOrderEligibleForNFe(order: {
  status: string;
  paymentStatus?: string | null;
  paidAt?: Date | null;
}): boolean {
  const pStatus = String(order.paymentStatus || '').toUpperCase();
  if (pStatus === 'APPROVED' || pStatus === 'PAID') return true;
  if (
    ['PAID', 'PICKING', 'CHECKED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(
      String(order.status || '').toUpperCase()
    )
  ) {
    return true;
  }
  return false;
}

export async function findOrderByIdOrNumber(idOrNumber: string) {
  let order = await prisma.order.findUnique({
    where: { id: idOrNumber },
    include: {
      customer: true,
      address: true,
      packages: true,
      items: {
        include: {
          variation: {
            include: {
              product: true,
            },
          },
        },
      },
    },
  });

  if (!order) {
    order = await prisma.order.findFirst({
      where: { orderNumber: idOrNumber },
      include: {
        customer: true,
        address: true,
        packages: true,
        items: {
          include: {
            variation: {
              include: {
                product: true,
              },
            },
          },
        },
      },
    });
  }

  return order;
}

export async function emitNFeForOrder(
  options: EmitNFeForOrderOptions
): Promise<EmitNFeForOrderResponse> {
  const order = await findOrderByIdOrNumber(options.orderId);
  if (!order) {
    throw makeHttpError(404, 'NotFoundError', `Pedido ${options.orderId} não encontrado.`);
  }

  // 1. Idempotência: se nfeKey44 já existe → 409 Conflict
  if (order.nfeKey44 && order.nfeKey44.trim().length === 44) {
    throw makeHttpError(
      409,
      'NFeAlreadyEmittedError',
      `NF-e já emitida para o pedido ${order.orderNumber} (chave ${order.nfeKey44.trim()}).`,
      {
        nfeKey44: order.nfeKey44.trim(),
        nfeNumber: order.nfeNumber,
        nfeProtocol: order.nfeProtocol,
      }
    );
  }

  // 2. Exigir pedido pago (APPROVED / PAID)
  if (!isOrderEligibleForNFe(order)) {
    throw makeHttpError(
      409,
      'PaymentRequiredError',
      `Pedido ${order.orderNumber} ainda não possui pagamento aprovado (status=${order.status}, paymentStatus=${order.paymentStatus || 'PENDING'}).`
    );
  }

  // 3. Validar dados fiscais obrigatórios do pedido (CPF/CNPJ, endereço, itens)
  const customerDoc = extractCustomerCpfCnpj(order.customer?.cpfEnc, options.overrideCustomerDoc);
  if (!customerDoc) {
    throw makeHttpError(
      400,
      'FiscalValidationError',
      `Cliente do pedido ${order.orderNumber} não possui CPF/CNPJ numérico válido cadastrado para emissão de NF-e.`
    );
  }

  if (!order.address || !order.address.street || !order.address.city || !order.address.state) {
    throw makeHttpError(
      400,
      'FiscalValidationError',
      `Pedido ${order.orderNumber} não possui endereço completo de entrega (logradouro, cidade, UF e CEP).`
    );
  }

  const destCep = onlyDigits(order.address.cep || '');
  if (destCep.length !== 8) {
    throw makeHttpError(
      400,
      'FiscalValidationError',
      `CEP do destinatário inválido no pedido ${order.orderNumber}: "${order.address.cep}".`
    );
  }

  if (!order.items || order.items.length === 0) {
    throw makeHttpError(
      400,
      'FiscalValidationError',
      `Pedido ${order.orderNumber} não possui itens para emissão de NF-e.`
    );
  }

  // Carrega configuração NF-e (valida trava NFE_ENV + NFE_ALLOW_PRODUCTION + certificado A1)
  const nfeCfg = loadNFeConfig();
  const nfeNumber = await allocateNextNFeNumber(order.tenantId);
  const nfeSeries = nfeCfg.seriePadrao;

  const tPag = mapPaymentMethodToTPag(order.paymentMethod);

  // Monta itens com NCM e CSOSN do Product no Neon (fallback seguro para NFE_NCM_PADRAO / NFE_CSOSN)
  const mappedItems = order.items.map((item, idx) => {
    const prod = item.variation?.product;
    const rawNcm = onlyDigits(prod?.ncm || '');
    const ncm = rawNcm.length === 8 ? rawNcm : nfeCfg.ncmPadrao;
    let csosn = nfeCfg.csosnPadrao;
    try {
      if (prod?.icmsCstCsosn) {
        csosn = resolveCsosn(prod.icmsCstCsosn);
      }
    } catch {
      csosn = nfeCfg.csosnPadrao;
    }

    return {
      codigo: item.variation?.sku || prod?.masterSku || `ITEM-${idx + 1}`,
      descricao: prod?.title || `Produto Pedido ${order.orderNumber}`,
      ncm,
      unidade: 'UN',
      quantidade: Number(item.quantity || 1),
      valorUnitario: Number(item.unitPrice || 0),
      origem: Number(prod?.icmsOrigin ?? 0),
      csosn,
    };
  });

  const shippingCharged = Math.max(0, Number(order.shippingCharged || 0));
  const discountTotal = Math.max(0, Number(order.discountTotal || 0));

  const payload: EmitirNFePayload = {
    numero: nfeNumber,
    serie: Number(nfeSeries),
    naturezaOperacao: 'VENDA DE MERCADORIA',
    destinatario: {
      documento: customerDoc,
      nome: order.address.recipientName || order.customer.fullName || 'CONSUMIDOR FINAL',
      email: order.customer.email || undefined,
      indIEDest: 9,
      endereco: {
        logradouro: order.address.street,
        numero: order.address.number || 'S/N',
        complemento: order.address.complement || undefined,
        bairro: order.address.neighborhood || 'Centro',
        cidade: order.address.city,
        uf: order.address.state,
        cep: destCep,
        telefone: order.customer.phone ? onlyDigits(order.customer.phone) : undefined,
      },
    },
    itens: mappedItems,
    valorFrete: shippingCharged,
    valorDesconto: discountTotal,
    pagamento: {
      meio: tPag,
      indicador: 0,
      tipoIntegracao: '2',
    },
    informacoesComplementares: `PEDIDO ${order.orderNumber}${order.couponCode ? ` | CUPOM ${order.couponCode}` : ''}. DOCUMENTO EMITIDO POR ME OU EPP OPTANTE PELO SIMPLES NACIONAL.`,
  };

  // Marca PENDENTE antes da chamada à SEFAZ
  await prisma.order.update({
    where: { id: order.id },
    data: {
      nfeStatus: 'PENDENTE',
      nfeError: null,
    },
  });

  const actorId =
    options.actorUserId && options.actorUserId !== 'internal-service'
      ? options.actorUserId
      : null;

  try {
    let chave44: string;
    let protocolo: string;
    let xml: string;
    let danfePdfBase64: string;
    let recoveredFromTimeout = false;

    try {
      const emitted = await emitirNFe(payload);
      chave44 = emitted.chave44;
      protocolo = emitted.protocolo;
      xml = emitted.xml;
      danfePdfBase64 = emitted.danfePdfBase64;
    } catch (emitErr: any) {
      // Proteção contra rejeição 204 (duplicidade): em timeout, consultar SEFAZ pela chave ANTES de qualquer reenvio
      if (emitErr?.code === 'SEFAZ_TIMEOUT' && emitErr?.chave44) {
        const consulta = await consultarNFe(String(emitErr.chave44));
        if (consulta.autorizado && consulta.protocolo) {
          recoveredFromTimeout = true;
          chave44 = consulta.chave44;
          protocolo = consulta.protocolo;
          const cleanAssinado = String(emitErr.xmlAssinado || '').replace(/^<\?xml[^>]*\?>\s*/i, '');
          xml =
            `<?xml version="1.0" encoding="UTF-8"?>` +
            `<nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">` +
            `${cleanAssinado}` +
            `<protNFe versao="4.00"><infProt Id="ID${protocolo}">` +
            `<tpAmb>${nfeCfg.ambiente}</tpAmb><chNFe>${chave44}</chNFe>` +
            `<dhRecbto>${consulta.dataRecebimento || new Date().toISOString()}</dhRecbto>` +
            `<nProt>${protocolo}</nProt><cStat>${consulta.cStat}</cStat>` +
            `<xMotivo>${consulta.xMotivo}</xMotivo>` +
            `</infProt></protNFe></nfeProc>`;

          const danfePathRecovery = path.join(nfeCfg.outputDir, `${chave44}-danfe.pdf`);
          const pdfOut = await gerarDanfePdfFromData({
            data: xml,
            chave44,
            outputPath: danfePathRecovery,
          });
          danfePdfBase64 = pdfOut.danfePdfBase64;
        } else {
          throw emitErr;
        }
      } else {
        throw emitErr;
      }
    }

    const nfeDanfePath = path.join(nfeCfg.outputDir, `${chave44}-danfe.pdf`);
    const emittedAt = new Date();

    await prisma.order.update({
      where: { id: order.id },
      data: {
        nfeKey44: chave44,
        nfeNumber: String(nfeNumber),
        nfeSeries: String(nfeSeries),
        nfeProtocol: protocolo,
        nfeXmlStorageKey: path.join(nfeCfg.outputDir, `${chave44}.xml`),
        nfeXml: xml,
        nfeDanfePath,
        nfeDanfeBase64: danfePdfBase64,
        nfeStatus: 'AUTORIZADA',
        nfeError: null,
        nfeEmittedAt: emittedAt,
      },
    });

    await prisma.auditLog.create({
      data: {
        tenantId: order.tenantId,
        actorUserId: actorId,
        entityName: 'Order',
        entityId: order.id,
        action: 'NFE_EMITTED',
        beforeState: { nfeStatus: order.nfeStatus || null, nfeKey44: order.nfeKey44 || null },
        afterState: {
          nfeStatus: 'AUTORIZADA',
          nfeKey44: chave44,
          nfeNumber: String(nfeNumber),
          nfeSeries: String(nfeSeries),
          nfeProtocol: protocolo,
          env: nfeCfg.env,
          recoveredFromTimeout,
        },
        ipAddress: options.ipAddress || null,
        userAgent: options.userAgent || null,
      },
    });

    // Dispara backup 5 anos no Google Drive de forma assíncrona (nunca bloqueia emissão)
    enqueueDriveBackup({
      orderId: order.id,
      chave44,
      xml,
      danfePdfBuffer: Buffer.from(danfePdfBase64, 'base64'),
    });

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      nfeKey44: chave44,
      nfeNumber: String(nfeNumber),
      nfeSeries: String(nfeSeries),
      nfeProtocol: protocolo,
      nfeStatus: 'AUTORIZADA',
      nfeEmittedAt: emittedAt.toISOString(),
      nfeDanfePath,
      recoveredFromTimeout,
    };
  } catch (err: any) {
    const readableError = err?.message || 'Erro desconhecido ao comunicar com a SEFAZ.';

    await prisma.order.update({
      where: { id: order.id },
      data: {
        nfeStatus: 'REJEITADA',
        nfeError: readableError,
      },
    });

    await prisma.auditLog.create({
      data: {
        tenantId: order.tenantId,
        actorUserId: actorId,
        entityName: 'Order',
        entityId: order.id,
        action: 'NFE_REJECTED',
        beforeState: { nfeStatus: order.nfeStatus || null },
        afterState: {
          nfeStatus: 'REJEITADA',
          nfeError: readableError,
          env: nfeCfg.env,
        },
        ipAddress: options.ipAddress || null,
        userAgent: options.userAgent || null,
      },
    });

    throw makeHttpError(422, 'SefazRejectionError', readableError, {
      orderId: order.id,
      nfeStatus: 'REJEITADA',
    });
  }
}

/**
 * Obtém o PDF do DANFE em Buffer (prioriza base64 no banco, depois disco, depois regera a partir do nfeXml).
 */
export async function getOrderDanfePdfBuffer(order: {
  id: string;
  nfeKey44?: string | null;
  nfeDanfeBase64?: string | null;
  nfeDanfePath?: string | null;
  nfeXml?: string | null;
}): Promise<Buffer> {
  if (!order.nfeKey44) {
    throw makeHttpError(404, 'NFeNotFoundError', 'Nota fiscal ainda em processamento para este pedido.');
  }

  if (order.nfeDanfeBase64) {
    const buf = Buffer.from(order.nfeDanfeBase64, 'base64');
    if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
      return buf;
    }
  }

  if (order.nfeDanfePath && fs.existsSync(order.nfeDanfePath)) {
    const buf = fs.readFileSync(order.nfeDanfePath);
    if (buf.subarray(0, 5).toString('ascii') === '%PDF-') {
      return buf;
    }
  }

  if (order.nfeXml) {
    const chave = order.nfeKey44.trim();
    const tmpPdf = path.join(os.tmpdir(), `danfe-${chave}-${Date.now()}.pdf`);
    try {
      const { pdfBuffer, danfePdfBase64 } = await gerarDanfePdfFromData({
        data: order.nfeXml,
        chave44: chave,
        outputPath: tmpPdf,
      });
      // Faz cache em background no banco para próximas consultas
      void prisma.order
        .update({
          where: { id: order.id },
          data: { nfeDanfeBase64: danfePdfBase64 },
        })
        .catch(() => undefined);
      return pdfBuffer;
    } finally {
      if (fs.existsSync(tmpPdf)) {
        fs.unlinkSync(tmpPdf);
      }
    }
  }

  throw makeHttpError(404, 'DanfeNotFoundError', 'DANFE não disponível para este pedido.');
}
