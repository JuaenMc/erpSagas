/**
 * Sagas Moda - Core Business Logic Engine
 * Regras puras de negócio para:
 * 1. Motor de Combos Dinâmicos: "3 por 100", "Leve 3 Pague 2", "Combo Fixo A+B", "Combo Variável"
 * 2. Rateio fiscal proporcional (NF-e) e cálculo de margem de lucro
 * 3. Gestão de Ofertas Relâmpago (Flash Sales)
 * 4. Gerador de Etiquetas Térmicas ZPL (10x15cm / 203 DPI)
 * 5. Sincronização e Reserva Omnichannel de Estoque
 */

export interface ComboItem {
  id: string;
  sku: string;
  name: string;
  categoryId: string;
  unitPrice: number;
  costPrice?: number;
  size?: string;
  quantity: number;
}

export type ComboRuleType = 
  | 'FIXED_PRICE'        // Ex: 3 por R$100
  | 'BUY_X_PAY_Y'        // Ex: Leve 3 Pague 2
  | 'FIXED_BUNDLE'       // Ex: Produto A + B por R$ X
  | 'VARIABLE_CATEGORY'; // Ex: Escolha 4 itens da categoria por R$ Y

export interface ComboRule {
  id: string;
  name: string;
  tag: string;
  type?: ComboRuleType;
  requiredQuantity: number;
  paidQuantity?: number; // Para Leve 3 Pague 2 (paidQuantity = 2)
  bundlePrice: number;
  eligibleCategoryIds: string[]; // ['infantil', 'feminino', etc.] ou ['*'] para qualquer
  fixedProductIds?: string[];
  channelScope: 'APP_ONLY' | 'ALL_CHANNELS';
  active: boolean;
  priority: number;
}

export interface ComboEvaluationResult {
  isEligible: boolean;
  appliedCombosCount: number;
  originalTotal: number;
  discountedTotal: number;
  totalSavings: number;
  estimatedProfitMargin?: number;
  // Rateio proporcional por SKU (fundamental para NF-e e devoluções parciais)
  allocatedItemPrices: Array<{
    sku: string;
    originalPrice: number;
    finalEffectivePrice: number;
    discountAllocated: number;
  }>;
}

/**
 * Avalia itens de um carrinho contra uma regra de combo flexível.
 * Suporta "Preço Fechado", "Leve X Pague Y", "Combo Fixo" e "Combo Variável",
 * calculando o rateio proporcional de desconto para cumprimento fiscal (NF-e)
 * e margem de contribuição.
 */
export function evaluateComboRule(
  items: ComboItem[],
  rule: ComboRule
): ComboEvaluationResult {
  const safeItems = Array.isArray(items) ? items : [];
  const eligibleCategories = Array.isArray(rule.eligibleCategoryIds)
    ? rule.eligibleCategoryIds
    : [];
  const fixedIds = Array.isArray(rule.fixedProductIds) ? rule.fixedProductIds : [];
  const requiredQuantity = Math.max(1, Number(rule.requiredQuantity || 1));

  const originalTotal = safeItems.reduce((acc, i) => acc + i.unitPrice * i.quantity, 0);

  if (!rule.active) {
    return {
      isEligible: false,
      appliedCombosCount: 0,
      originalTotal,
      discountedTotal: originalTotal,
      totalSavings: 0,
      allocatedItemPrices: safeItems.map(i => ({
        sku: i.sku,
        originalPrice: i.unitPrice,
        finalEffectivePrice: i.unitPrice,
        discountAllocated: 0,
      })),
    };
  }

  // Filtrar itens elegíveis
  const eligibleItems: { sku: string; price: number; cost: number; originalItem: ComboItem }[] = [];
  const nonEligibleItems: { sku: string; price: number; cost: number; originalItem: ComboItem }[] = [];

  for (const item of safeItems) {
    let isEligible = false;

    if (rule.type === 'FIXED_BUNDLE' && fixedIds.length > 0) {
      isEligible = fixedIds.includes(item.id);
    } else {
      isEligible =
        eligibleCategories.includes('*') ||
        eligibleCategories.includes((item.categoryId || '').toLowerCase());
    }

    for (let q = 0; q < item.quantity; q++) {
      if (isEligible) {
        eligibleItems.push({
          sku: item.sku,
          price: item.unitPrice,
          cost: item.costPrice || item.unitPrice * 0.4,
          originalItem: item,
        });
      } else {
        nonEligibleItems.push({
          sku: item.sku,
          price: item.unitPrice,
          cost: item.costPrice || item.unitPrice * 0.4,
          originalItem: item,
        });
      }
    }
  }

  const eligibleCount = eligibleItems.length;
  const combosFormed = Math.floor(eligibleCount / requiredQuantity);

  if (combosFormed === 0) {
    return {
      isEligible: false,
      appliedCombosCount: 0,
      originalTotal,
      discountedTotal: originalTotal,
      totalSavings: 0,
      allocatedItemPrices: safeItems.map(i => ({
        sku: i.sku,
        originalPrice: i.unitPrice,
        finalEffectivePrice: i.unitPrice,
        discountAllocated: 0,
      })),
    };
  }

  // Ordenar decrescente para agrupar as peças de maior valor primeiro
  eligibleItems.sort((a, b) => b.price - a.price);

  const itemsInCombo = eligibleItems.slice(0, combosFormed * requiredQuantity);
  const remainingEligibleItems = eligibleItems.slice(combosFormed * requiredQuantity);

  const comboItemsOriginalSum = itemsInCombo.reduce((acc, i) => acc + i.price, 0);

  // Determinar o preço alvo do combo dependendo da regra (Leve 3 Pague 2 vs Preço Fechado)
  let targetComboSum = 0;
  if (rule.type === 'BUY_X_PAY_Y' && rule.paidQuantity) {
    // Ex: Leve 3 Pague 2 -> os 2 itens mais caros são pagos, o mais barato sai grátis por combo
    let sumPaid = 0;
    for (let c = 0; c < combosFormed; c++) {
      const chunk = itemsInCombo.slice(c * rule.requiredQuantity, (c + 1) * rule.requiredQuantity);
      // Os itens já estão ordenados decrescente
      const paidItemsInChunk = chunk.slice(0, rule.paidQuantity);
      sumPaid += paidItemsInChunk.reduce((acc, ci) => acc + ci.price, 0);
    }
    targetComboSum = sumPaid;
  } else {
    // Preço fixo fechado (ex: R$ 100,00)
    targetComboSum = combosFormed * rule.bundlePrice;
  }

  const comboSavings = Math.max(0, comboItemsOriginalSum - targetComboSum);

  // Rateio proporcional do desconto por SKU para cumprimento de NF-e
  const allocatedItems: Array<{
    sku: string;
    originalPrice: number;
    finalEffectivePrice: number;
    discountAllocated: number;
  }> = [];

  let runningDiscount = 0;
  itemsInCombo.forEach((item, index) => {
    let itemDiscount = 0;
    if (index === itemsInCombo.length - 1) {
      itemDiscount = Math.round((comboSavings - runningDiscount) * 100) / 100;
    } else {
      const proportion = item.price / comboItemsOriginalSum;
      itemDiscount = Math.round(comboSavings * proportion * 100) / 100;
      runningDiscount += itemDiscount;
    }
    const finalPrice = Math.max(0, Math.round((item.price - itemDiscount) * 100) / 100);
    allocatedItems.push({
      sku: item.sku,
      originalPrice: item.price,
      finalEffectivePrice: finalPrice,
      discountAllocated: itemDiscount,
    });
  });

  remainingEligibleItems.forEach(item => {
    allocatedItems.push({
      sku: item.sku,
      originalPrice: item.price,
      finalEffectivePrice: item.price,
      discountAllocated: 0,
    });
  });

  nonEligibleItems.forEach(item => {
    allocatedItems.push({
      sku: item.sku,
      originalPrice: item.price,
      finalEffectivePrice: item.price,
      discountAllocated: 0,
    });
  });

  const finalDiscountedTotal = allocatedItems.reduce((acc, i) => acc + i.finalEffectivePrice, 0);

  // Cálculo de Margem Estimada
  const totalCost = itemsInCombo.reduce((acc, i) => acc + i.cost, 0);
  const profit = targetComboSum - totalCost;
  const estimatedProfitMargin = targetComboSum > 0 ? Math.round((profit / targetComboSum) * 100) : 0;

  return {
    isEligible: true,
    appliedCombosCount: combosFormed,
    originalTotal: Math.round(originalTotal * 100) / 100,
    discountedTotal: Math.round(finalDiscountedTotal * 100) / 100,
    totalSavings: Math.round(comboSavings * 100) / 100,
    estimatedProfitMargin,
    allocatedItemPrices: allocatedItems,
  };
}

export interface FlashSale {
  id: string;
  name: string;
  startIso: string;
  endIso: string;
  discountPercentage: number;
  maxReservedStock: number;
  soldCount: number;
  active: boolean;
}

export function evaluateFlashSale(
  productPrice: number,
  flashSale?: FlashSale,
  currentTimeMs: number = Date.now()
): {
  isLive: boolean;
  remainingSeconds: number;
  promotionalPrice: number;
  hasStockAvailable: boolean;
  progressPercent: number;
} {
  if (!flashSale || !flashSale.active) {
    return {
      isLive: false,
      remainingSeconds: 0,
      promotionalPrice: productPrice,
      hasStockAvailable: false,
      progressPercent: 0,
    };
  }

  const startTime = new Date(flashSale.startIso).getTime();
  const endTime = new Date(flashSale.endIso).getTime();

  const isLive = currentTimeMs >= startTime && currentTimeMs < endTime;
  const remainingSeconds = Math.max(0, Math.floor((endTime - currentTimeMs) / 1000));
  const hasStockAvailable = flashSale.soldCount < flashSale.maxReservedStock;

  const promoPrice = isLive && hasStockAvailable
    ? Math.round(productPrice * (1 - flashSale.discountPercentage / 100) * 100) / 100
    : productPrice;

  const progressPercent = Math.min(
    100,
    Math.round((flashSale.soldCount / Math.max(1, flashSale.maxReservedStock)) * 100)
  );

  return {
    isLive,
    remainingSeconds,
    promotionalPrice: promoPrice,
    hasStockAvailable,
    progressPercent,
  };
}

export interface ThermalLabelData {
  orderId: string;
  channel: 'SHOPEE' | 'MERCADO_LIVRE' | 'TIKTOK_SHOP' | 'APP_SAGAS';
  trackingNumber: string;
  recipientName: string;
  recipientDoc: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  state: string;
  zipCode: string;
  serviceCode: string; // 'SEDEX' | 'PAC' | 'ME_ENVIOS' | 'SPX'
  packageWeightGrams: number;
  itemsSummary: string;
  declarationValue: number;
  // Campos Fase 2 — Etiqueta única 100x150 (800x1200 dots @203dpi, Zona A ~105mm + Zona B ~45mm)
  totalItemsCount?: number;
  senderName?: string;
  senderCnpj?: string;
  senderIe?: string;
  senderAddress?: string;
  nfeKey44?: string | null;
  nfeNumber?: string | null;
  nfeSeries?: string | null;
  nfeProtocol?: string | null;
  nfeEmittedAt?: string | null;
  /** Comando ZPL raster (^GFA,...) da etiqueta do marketplace a preservar intacto na Zona A (~105mm). */
  marketplaceRasterZpl?: string;
  /** Altura ocupada pela Zona A em dots (máx. 840 dots ≈ 105mm). Se > 840, Zona B vai para 2ª etiqueta. */
  zoneAHeightDots?: number;
}

function sanitizeZplText(input?: string | null, maxLen = 64): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\^~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatKey44Groups(key?: string | null): string {
  const digits = String(key || '').replace(/\D/g, '');
  if (digits.length !== 44) return digits;
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

function formatCpfCnpjMask(doc?: string | null): string {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 11) {
    return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  }
  if (d.length === 14) {
    return `${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
  }
  return sanitizeZplText(doc, 20) || 'NAO INFORMADO';
}

function buildFiscalZoneZplLines(data: ThermalLabelData, offsetY: number): string[] {
  const nfeKeyDigits = String(data.nfeKey44 || '').replace(/\D/g, '');
  const hasNfe = nfeKeyDigits.length === 44;
  const nfeNum = sanitizeZplText(data.nfeNumber, 12) || '-';
  const nfeSer = sanitizeZplText(data.nfeSeries || '1', 4);
  const senderCnpj = formatCpfCnpjMask(data.senderCnpj);
  const senderIe = sanitizeZplText(data.senderIe, 20) || 'ISENTO';
  const recipientName = sanitizeZplText(data.recipientName, 36).toUpperCase();
  const recipientDoc = formatCpfCnpjMask(data.recipientDoc);
  const recipientUf = sanitizeZplText(data.state, 2).toUpperCase() || '--';
  const itemsQty = Number(data.totalItemsCount ?? 1);
  const dateStr = data.nfeEmittedAt
    ? new Date(data.nfeEmittedAt).toLocaleDateString('pt-BR')
    : new Date().toLocaleDateString('pt-BR');
  const qrUrl = hasNfe
    ? `https://www.nfe.fazenda.gov.br/portal/consultaRecaptcha.aspx?chNFe=${nfeKeyDigits}`
    : `SAGAS|PEDIDO:${sanitizeZplText(data.orderId, 24)}`;

  const lines: string[] = [
    // Divisória / Moldura Zona B (45mm = 360 dots)
    `^FO16,${offsetY}^GB768,3,3^FS`,
    `^FO24,${offsetY + 10}^A0N,24,24^FDDANFE SIMPLIFICADO - NF-e n ${nfeNum} (Serie ${nfeSer})^FS`,
    `^FO24,${offsetY + 38}^A0N,18,18^FDREM: ${sanitizeZplText(data.senderName || 'SAGAS.MODA', 28)} | CNPJ: ${senderCnpj} | IE: ${senderIe}^FS`,
    `^FO24,${offsetY + 60}^A0N,18,18^FDDEST: ${recipientName} | CPF/CNPJ: ${recipientDoc} | UF: ${recipientUf}^FS`,
    `^FO24,${offsetY + 82}^A0N,18,18^FDVALOR TOTAL: R$ ${Number(data.declarationValue || 0).toFixed(2)} | ITENS: ${itemsQty} | DATA: ${dateStr}^FS`,
  ];

  if (hasNfe) {
    lines.push(
      `^FO24,${offsetY + 106}^A0N,16,16^FDCHAVE 44: ${formatKey44Groups(nfeKeyDigits)}^FS`,
      // Code128 nativo ZPL (subconjunto C para 44 dígitos numéricos -> ultra nítido e compacto em 800 dots)
      `^FO24,${offsetY + 132}^BY2,2,58^BCN,58,N,N,N^FD>;${nfeKeyDigits}^FS`,
      // QR Code nativo ZPL para consulta SEFAZ
      `^FO636,${offsetY + 114}^BQN,2,3^FDQA,${qrUrl}^FS`,
      `^FO24,${offsetY + 202}^A0N,16,16^FDPROT: ${sanitizeZplText(data.nfeProtocol, 24)} | PEDIDO: #${sanitizeZplText(data.orderId, 22)}^FS`
    );
  } else {
    lines.push(
      `^FO24,${offsetY + 112}^A0N,20,20^FDSTATUS FISCAL: NF-e pendente de emissao^FS`,
      `^FO24,${offsetY + 144}^A0N,18,18^FDPEDIDO: #${sanitizeZplText(data.orderId, 24)} | RASTREIO: ${sanitizeZplText(data.trackingNumber, 24)}^FS`,
      `^FO636,${offsetY + 114}^BQN,2,3^FDQA,${qrUrl}^FS`
    );
  }

  return lines;
}

/**
 * Gera ZPL nativo para etiqueta térmica única 100x150mm (800x1200 dots @203dpi — modo economia de papel):
 * - Zona A (y: 0..840 dots ≈ 105mm): etiqueta de envio/marketplace intacta
 * - Zona B (y: 840..1200 dots ≈ 45mm): bloco fiscal DANFE Simplificado em ZPL nativo (Code128 + QR)
 * - Fallback automático: se Zona A exceder 840 dots, imprime bloco fiscal em 2ª etiqueta.
 */
export function generateZpl10x15(data: ThermalLabelData): string {
  const ZONE_A_MAX_DOTS = 840; // ~105mm @203dpi
  const overflowToSecondLabel = Number(data.zoneAHeightDots || 0) > ZONE_A_MAX_DOTS;

  const zoneALines: string[] = [];

  if (data.marketplaceRasterZpl && data.marketplaceRasterZpl.trim()) {
    // Preserva o raster da etiqueta do marketplace intacto na Zona A
    zoneALines.push(data.marketplaceRasterZpl.trim());
  } else {
    zoneALines.push(
      '^FO16,16^GB768,810,2^FS',
      '^FO32,30^A0N,34,34^FDSAGAS.MODA - EXPEDICAO 100x150^FS',
      `^FO32,70^A0N,22,22^FDCANAL: ${sanitizeZplText(data.channel, 20)} | SERVICO: ${sanitizeZplText(data.serviceCode, 20)}^FS`,
      '^FO16,102^GB768,2,2^FS',
      `^FO64,116^BY3,3,84^BCN,84,Y,N,N^FD${sanitizeZplText(data.trackingNumber || data.orderId, 32)}^FS`,
      '^FO16,236^GB768,2,2^FS',
      '^FO32,250^A0N,20,20^FDDESTINATARIO:^FS',
      `^FO32,276^A0N,30,30^FD${sanitizeZplText(data.recipientName, 36).toUpperCase()}^FS`,
      `^FO32,312^A0N,22,22^FDCPF/CNPJ: ${formatCpfCnpjMask(data.recipientDoc)}^FS`,
      `^FO32,340^A0N,24,24^FD${sanitizeZplText(data.addressLine1, 48)}^FS`,
      `^FO32,370^A0N,24,24^FD${sanitizeZplText(data.addressLine2, 48)}^FS`,
      `^FO32,402^A0N,28,28^FD${sanitizeZplText(data.city, 30).toUpperCase()} - ${sanitizeZplText(data.state, 2).toUpperCase()}^FS`,
      `^FO32,438^A0N,34,34^FDCEP: ${sanitizeZplText(data.zipCode, 12)}^FS`,
      `^FO610,260^BQN,2,5^FDQA,${sanitizeZplText(data.trackingNumber || data.orderId, 32)}|${sanitizeZplText(data.zipCode, 12)}|${sanitizeZplText(data.orderId, 24)}^FS`,
      '^FO16,492^GB768,2,2^FS',
      `^FO32,506^A0N,20,20^FDREMETENTE: ${sanitizeZplText(data.senderName || 'SAGAS.MODA', 32)} (CNPJ: ${formatCpfCnpjMask(data.senderCnpj)})^FS`,
      `^FO32,534^A0N,18,18^FD${sanitizeZplText(data.senderAddress || 'Sao Paulo - SP', 62)}^FS`,
      '^FO16,564^GB768,2,2^FS',
      `^FO32,578^A0N,20,20^FDPEDIDO: #${sanitizeZplText(data.orderId, 24)} | PESO: ${data.packageWeightGrams}g | VALOR: R$ ${Number(data.declarationValue || 0).toFixed(2)}^FS`,
      `^FO32,608^FB736,3,6,L^A0N,19,19^FDITENS: ${sanitizeZplText(data.itemsSummary, 160)}^FS`,
      `^FO160,712^BY2,3,64^BCN,64,Y,N,N^FD${sanitizeZplText(data.orderId, 28)}^FS`
    );
  }

  if (overflowToSecondLabel) {
    // Fallback: Zona A estoura 105mm -> imprime Zona A na Etiqueta 1 e Bloco Fiscal na Etiqueta 2
    const label1 = ['^XA', '^PW800', '^LL1200', '^LH0,0', ...zoneALines, '^XZ'];
    const label2 = [
      '^XA',
      '^PW800',
      '^LL1200',
      '^LH0,0',
      '^FO24,24^A0N,24,24^FDCONTINUACAO FISCAL (ETIQUETA 2/2) — MODO FALLBACK^FS',
      ...buildFiscalZoneZplLines(data, 64),
      '^XZ',
    ];
    return [...label1, ...label2].join('\n');
  }

  const unifiedLabel = [
    '^XA',
    '^PW800',
    '^LL1200',
    '^LH0,0',
    ...zoneALines,
    ...buildFiscalZoneZplLines(data, ZONE_A_MAX_DOTS),
    '^XZ',
  ];

  return unifiedLabel.join('\n');
}

export function processStockDeduction(
  sku: string,
  currentStock: number,
  quantitySold: number,
  originChannel: string
) {
  const newReal = Math.max(0, currentStock - quantitySold);
  const channels = ['SHOPEE', 'MERCADO_LIVRE', 'TIKTOK_SHOP', 'APP_SAGAS'].filter(
    c => c !== originChannel
  );

  const webhooks = channels.map(channel => ({
    channel,
    action: 'UPDATE_INVENTORY',
    payload: { sku, availableStock: newReal },
    status: 'SUCCESS' as const,
    timestamp: new Date().toISOString(),
  }));

  return {
    sku,
    previousStock: currentStock,
    newRealStock: newReal,
    newAvailableStock: newReal,
    webhooksDispatched: webhooks,
  };
}
