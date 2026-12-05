/**
 * Gerador servidor de Etiqueta Única 100x150mm (modo economia de papel) em ZPL e PDF.
 *
 * Dimensões:
 * - ZPL: 800 x 1200 dots @ 203dpi (Zona A ~105mm = 840 dots | Zona B ~45mm = 360 dots)
 * - PDF: 100mm x 150mm = 283.46pt x 425.20pt (Zona A ~297.6pt | Zona B ~127.6pt)
 * - Fallback automático: se Zona A estourar 105mm, imprime bloco fiscal em 2ª etiqueta/página.
 */

import { createRequire } from 'node:module';
import { generateZpl10x15, type ThermalLabelData } from '../../../src/logic/combo-engine';
import { getIssuerPublicSummary } from './config';
import { extractCustomerCpfCnpj } from './orderNfeService';

const require = createRequire(import.meta.url);

// 1 mm = 2.83464567 pt
const MM_TO_PT = 2.83464567;
const PAGE_WIDTH_PT = 100 * MM_TO_PT; // 283.46 pt
const PAGE_HEIGHT_PT = 150 * MM_TO_PT; // 425.20 pt
const ZONE_A_HEIGHT_PT = 105 * MM_TO_PT; // 297.64 pt

export interface OrderForLabel {
  id: string;
  orderNumber: string;
  channel: string;
  grossTotal: any;
  discountTotal?: any;
  shippingCharged?: any;
  paymentMethod?: string | null;
  trackingCode?: string | null;
  nfeKey44?: string | null;
  nfeNumber?: string | null;
  nfeSeries?: string | null;
  nfeProtocol?: string | null;
  nfeEmittedAt?: Date | string | null;
  marketplaceLabelUrl?: string | null;
  createdAt?: Date | string;
  customer: {
    fullName: string;
    cpfEnc?: string | null;
  };
  address?: {
    recipientName?: string | null;
    street: string;
    number: string;
    complement?: string | null;
    neighborhood: string;
    city: string;
    state: string;
    cep: string;
  } | null;
  packages?: Array<{ trackingCode?: string | null; carrierName?: string | null }>;
  items: Array<{
    quantity: number;
    unitPrice?: any;
    variation?: {
      sku?: string | null;
      size?: string | null;
      color?: string | null;
      product?: { title?: string | null; weightGrams?: number | null } | null;
    } | null;
  }>;
}

export interface LabelRenderOptions {
  marketplaceRasterZpl?: string;
  marketplaceImageBuffer?: Buffer;
  zoneAHeightDots?: number;
  zoneAHeightMm?: number;
}

function formatKey44(key?: string | null): string {
  const d = String(key || '').replace(/\D/g, '');
  if (d.length !== 44) return d;
  return d.replace(/(.{4})/g, '$1 ').trim();
}

function formatDocMask(doc?: string | null): string {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 11) {
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  }
  if (d.length === 14) {
    return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  }
  return doc || '-';
}

export function buildThermalLabelDataFromOrder(
  order: OrderForLabel,
  options?: LabelRenderOptions
): ThermalLabelData {
  const issuer = getIssuerPublicSummary();
  const addr = order.address;
  const items = order.items || [];
  const totalItemsCount = items.reduce((acc, it) => acc + Number(it.quantity || 1), 0);
  const weightGrams = items.reduce(
    (acc, it) => acc + Number(it.variation?.product?.weightGrams || 250) * Number(it.quantity || 1),
    0
  );
  const itemsSummary = items
    .map((it) => `${it.quantity}x ${it.variation?.sku || it.variation?.product?.title || 'ITEM'}`)
    .join(', ');

  const customerDoc = extractCustomerCpfCnpj(order.customer?.cpfEnc) || '';
  const tracking = order.trackingCode || order.packages?.[0]?.trackingCode || order.orderNumber;
  const carrier = order.packages?.[0]?.carrierName || 'CORREIOS';

  const senderAddress = [
    issuer.logradouro,
    issuer.numero,
    issuer.bairro,
    `${issuer.cidade}/${issuer.uf}`,
    issuer.cep ? `CEP ${issuer.cep}` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const validChannel = (['SHOPEE', 'MERCADO_LIVRE', 'TIKTOK_SHOP', 'APP_SAGAS'].includes(
    order.channel
  )
    ? order.channel
    : 'APP_SAGAS') as ThermalLabelData['channel'];

  return {
    orderId: order.orderNumber,
    channel: validChannel,
    trackingNumber: tracking,
    recipientName: addr?.recipientName || order.customer?.fullName || 'CLIENTE',
    recipientDoc: customerDoc,
    addressLine1: addr
      ? `${addr.street}, ${addr.number}${addr.complement ? ` - ${addr.complement}` : ''}`
      : 'Endereco nao informado',
    addressLine2: addr?.neighborhood || '',
    city: addr?.city || '',
    state: addr?.state || '',
    zipCode: addr?.cep || '',
    serviceCode: carrier,
    packageWeightGrams: Math.max(250, weightGrams),
    itemsSummary: itemsSummary || '1x ITEM',
    declarationValue: Number(order.grossTotal || 0),
    totalItemsCount,
    senderName: issuer.fantasia || issuer.razaoSocial,
    senderCnpj: issuer.cnpj,
    senderIe: issuer.ie,
    senderAddress,
    nfeKey44: order.nfeKey44?.trim() || null,
    nfeNumber: order.nfeNumber || null,
    nfeSeries: order.nfeSeries || '1',
    nfeProtocol: order.nfeProtocol || null,
    nfeEmittedAt: order.nfeEmittedAt
      ? new Date(order.nfeEmittedAt).toISOString()
      : order.createdAt
        ? new Date(order.createdAt).toISOString()
        : new Date().toISOString(),
    marketplaceRasterZpl: options?.marketplaceRasterZpl,
    zoneAHeightDots: options?.zoneAHeightDots,
  };
}

export function generateOrderLabelZpl(
  order: OrderForLabel,
  options?: LabelRenderOptions
): string {
  const data = buildThermalLabelDataFromOrder(order, options);
  return generateZpl10x15(data);
}

async function generateCode128Png(text: string, heightMm: number = 9): Promise<Buffer | null> {
  try {
    const bwipjs = require('bwip-js');
    return await bwipjs.toBuffer({
      bcid: 'code128',
      text,
      scale: 2,
      height: heightMm,
      includetext: false,
      backgroundcolor: 'FFFFFF',
    });
  } catch {
    return null;
  }
}

async function generateQrPng(text: string): Promise<Buffer | null> {
  try {
    const QRCode = require('qrcode');
    return await QRCode.toBuffer(text, {
      type: 'png',
      margin: 0,
      width: 120,
      errorCorrectionLevel: 'M',
    });
  } catch {
    return null;
  }
}

/**
 * Gera PDF térmico real 100x150mm com Zona A (~105mm) e Zona B (~45mm — DANFE Simplificado),
 * com fallback automático para 2ª página se Zona A exceder 105mm.
 */
export async function generateOrderLabelPdf(
  order: OrderForLabel,
  options?: LabelRenderOptions
): Promise<Buffer> {
  const PDFDocument = require('pdfkit');
  const data = buildThermalLabelDataFromOrder(order, options);
  const nfeKeyDigits = String(data.nfeKey44 || '').replace(/\D/g, '');
  const hasNfe = nfeKeyDigits.length === 44;
  const overflowSecondPage = Number(options?.zoneAHeightMm || 0) > 105;

  const [trackingBarcodePng, nfeBarcodePng, qrPng] = await Promise.all([
    generateCode128Png(data.trackingNumber || data.orderId, 10),
    hasNfe ? generateCode128Png(nfeKeyDigits, 9) : Promise.resolve(null),
    generateQrPng(
      hasNfe
        ? `https://www.nfe.fazenda.gov.br/portal/consultaRecaptcha.aspx?chNFe=${nfeKeyDigits}`
        : `SAGAS|PEDIDO:${data.orderId}`
    ),
  ]);

  const doc = new PDFDocument({
    size: [PAGE_WIDTH_PT, PAGE_HEIGHT_PT],
    margin: 0,
    autoFirstPage: true,
  });

  const chunks: Buffer[] = [];
  const pdfDone = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const pad = 8;
  const contentW = PAGE_WIDTH_PT - pad * 2;

  // =========================================================================
  // ZONA A (~105mm = 297.6pt): Etiqueta Marketplace / Envio INTACTA
  // =========================================================================
  if (options?.marketplaceImageBuffer) {
    const maxImgH = overflowSecondPage ? PAGE_HEIGHT_PT - pad * 2 : ZONE_A_HEIGHT_PT - pad;
    doc.image(options.marketplaceImageBuffer, pad, pad, {
      fit: [contentW, maxImgH],
      align: 'center',
      valign: 'top',
    });
  } else {
    // Borda Zona A
    doc.lineWidth(1).rect(pad, pad, contentW, ZONE_A_HEIGHT_PT - pad - 4).stroke();

    // Cabeçalho
    doc.font('Helvetica-Bold').fontSize(11).text('SAGAS.MODA', pad + 6, pad + 6, { width: 140 });
    doc
      .font('Helvetica-Bold')
      .fontSize(7)
      .text(
        `${data.channel.replace(/_/g, ' ')} • ${data.serviceCode}`,
        pad + 146,
        pad + 8,
        { width: contentW - 152, align: 'right' }
      );
    doc
      .font('Helvetica')
      .fontSize(7)
      .text(`PEDIDO: #${data.orderId}  |  PESO: ${data.packageWeightGrams}g`, pad + 6, pad + 20);

    doc.moveTo(pad, pad + 32).lineTo(pad + contentW, pad + 32).stroke();

    // Código de rastreio + Code128
    doc
      .font('Helvetica-Bold')
      .fontSize(6.5)
      .text('CODIGO DE RASTREAMENTO', pad + 6, pad + 36, { width: contentW - 12, align: 'center' });
    if (trackingBarcodePng) {
      doc.image(trackingBarcodePng, pad + 24, pad + 46, { width: contentW - 48, height: 32 });
    }
    doc
      .font('Courier-Bold')
      .fontSize(9)
      .text(data.trackingNumber, pad + 6, pad + 80, { width: contentW - 12, align: 'center' });

    doc.moveTo(pad, pad + 94).lineTo(pad + contentW, pad + 94).stroke();

    // Destinatário
    doc.font('Helvetica-Bold').fontSize(7).text('DESTINATARIO', pad + 6, pad + 98);
    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(data.recipientName.toUpperCase(), pad + 6, pad + 108, { width: contentW - 12 });
    doc
      .font('Helvetica')
      .fontSize(7.5)
      .text(`CPF/CNPJ: ${formatDocMask(data.recipientDoc)}`, pad + 6, pad + 121);
    doc
      .font('Helvetica')
      .fontSize(7.5)
      .text(data.addressLine1, pad + 6, pad + 132, { width: contentW - 12 });
    if (data.addressLine2) {
      doc.text(`Bairro: ${data.addressLine2}`, pad + 6, pad + 143, { width: contentW - 12 });
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text(`${data.city.toUpperCase()} / ${data.state.toUpperCase()}`, pad + 6, pad + 156, {
        width: 150,
      });
    doc
      .font('Courier-Bold')
      .fontSize(9)
      .text(`CEP ${data.zipCode}`, pad + 150, pad + 156, {
        width: contentW - 156,
        align: 'right',
      });

    doc.moveTo(pad, pad + 172).lineTo(pad + contentW, pad + 172).stroke();

    // Remetente + Itens resumo
    doc
      .font('Helvetica-Bold')
      .fontSize(6.5)
      .text(
        `REMETENTE: ${data.senderName || 'SAGAS.MODA'}  |  CNPJ: ${formatDocMask(data.senderCnpj)}`,
        pad + 6,
        pad + 177,
        { width: contentW - 12 }
      );
    doc
      .font('Helvetica')
      .fontSize(6.5)
      .text(data.senderAddress || 'Sao Paulo - SP', pad + 6, pad + 187, { width: contentW - 12 });

    doc.moveTo(pad, pad + 200).lineTo(pad + contentW, pad + 200).stroke();

    doc
      .font('Helvetica-Bold')
      .fontSize(6.5)
      .text(
        `ITENS (${data.totalItemsCount || 1}) — VALOR TOTAL: R$ ${Number(data.declarationValue || 0).toFixed(2)}`,
        pad + 6,
        pad + 205
      );
    doc
      .font('Helvetica')
      .fontSize(6.5)
      .text(data.itemsSummary, pad + 6, pad + 216, {
        width: contentW - 12,
        height: 62,
        ellipsis: true,
      });
  }

  // =========================================================================
  // ZONA B (~45mm = 127.6pt): Bloco Fiscal — DANFE SIMPLIFICADO
  // =========================================================================
  let fiscalTopY = ZONE_A_HEIGHT_PT;
  if (overflowSecondPage) {
    doc.addPage({ size: [PAGE_WIDTH_PT, PAGE_HEIGHT_PT], margin: 0 });
    fiscalTopY = pad + 10;
    doc
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('CONTINUACAO FISCAL (ETIQUETA 2/2)', pad, pad, { width: contentW, align: 'center' });
  }

  const fiscalBoxH = 120;
  doc.lineWidth(1.2).rect(pad, fiscalTopY, contentW, fiscalBoxH).stroke();

  const nfeNum = data.nfeNumber || '-';
  const nfeSer = data.nfeSeries || '1';
  const dateStr = data.nfeEmittedAt
    ? new Date(data.nfeEmittedAt).toLocaleDateString('pt-BR')
    : new Date().toLocaleDateString('pt-BR');

  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .text(`DANFE SIMPLIFICADO — NF-e nº ${nfeNum} (Série ${nfeSer})`, pad + 5, fiscalTopY + 5, {
      width: contentW - 10,
    });

  doc
    .font('Helvetica')
    .fontSize(6)
    .text(
      `REM: CNPJ ${formatDocMask(data.senderCnpj)} | IE ${data.senderIe || 'ISENTO'}`,
      pad + 5,
      fiscalTopY + 16,
      { width: contentW - 58 }
    );
  doc.text(
    `DEST: ${data.recipientName.toUpperCase()} | CPF/CNPJ ${formatDocMask(data.recipientDoc)} | UF ${data.state.toUpperCase()}`,
    pad + 5,
    fiscalTopY + 25,
    { width: contentW - 58, ellipsis: true }
  );
  doc.text(
    `TOTAL: R$ ${Number(data.declarationValue || 0).toFixed(2)}  |  ITENS: ${data.totalItemsCount || 1}  |  DATA: ${dateStr}`,
    pad + 5,
    fiscalTopY + 35,
    { width: contentW - 58 }
  );

  // QR Code no canto direito do bloco fiscal
  if (qrPng) {
    doc.image(qrPng, pad + contentW - 50, fiscalTopY + 16, { width: 45, height: 45 });
  }

  if (hasNfe) {
    doc
      .font('Courier-Bold')
      .fontSize(6.2)
      .text(`CHAVE: ${formatKey44(nfeKeyDigits)}`, pad + 5, fiscalTopY + 47, {
        width: contentW - 58,
      });

    if (nfeBarcodePng) {
      doc.image(nfeBarcodePng, pad + 6, fiscalTopY + 66, {
        width: contentW - 12,
        height: 36,
      });
    }

    doc
      .font('Courier')
      .fontSize(6)
      .text(
        `PROTOCOLO: ${data.nfeProtocol || '-'}  |  PEDIDO: #${data.orderId}`,
        pad + 5,
        fiscalTopY + 106,
        { width: contentW - 10 }
      );
  } else {
    doc
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('NF-e pendente de emissão', pad + 5, fiscalTopY + 62, { width: contentW - 60 });
    doc
      .font('Courier')
      .fontSize(6.5)
      .text(`PEDIDO: #${data.orderId}`, pad + 5, fiscalTopY + 106);
  }

  doc.end();
  return pdfDone;
}
