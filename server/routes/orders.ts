import { Router, Request, Response, NextFunction } from 'express';
import { OrderStatus, MarketplaceChannel, StockMovementType } from '@prisma/client';
import { prisma } from '../db';
import crypto from 'crypto';
import { optionalAuth, requireAuth, requireAdmin, signGuestOrderToken, verifyGuestOrderToken, AuthRequest } from '../middleware/auth';
import { calculateShippingCost } from '../services/shippingService';
import { encryptPii } from '../utils/piiCrypto';
import { getOrderDanfePdfBuffer } from '../services/nfe/orderNfeService';

const router = Router();

// Helper para gerar hash determinístico para cliente Firebase / LGPD
function generateCustomerHash(identifier: string): string {
  return crypto.createHash('sha256').update(identifier.trim().toLowerCase()).digest('hex');
}

/**
 * Função utilitária para expirar pedidos pendentes há mais de X minutos e liberar o estoque
 */
export async function expirePendingOrders(maxAgeMinutes = 30): Promise<string[]> {
  const maxAgeMs = maxAgeMinutes * 60 * 1000;
  const expirationThreshold = maxAgeMinutes === 0 ? new Date(Date.now() + 5000) : new Date(Date.now() - maxAgeMs);

  const expiredOrders = await prisma.order.findMany({
    where: {
      status: OrderStatus.PENDING_PAYMENT,
      createdAt: { lte: expirationThreshold },
    },
    select: { id: true, orderNumber: true },
  });

  if (expiredOrders.length === 0) {
    return [];
  }

  const warehouse = await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await prisma.warehouse.findFirst();
  if (!warehouse) return [];

  const cancelledOrderNumbers: string[] = [];

  for (const ord of expiredOrders) {
    try {
      await prisma.$transaction(async (tx) => {
        const fullOrder = await tx.order.findUnique({
          where: { id: ord.id },
          include: { items: true, customer: true },
        });

        if (fullOrder && fullOrder.status === OrderStatus.PENDING_PAYMENT) {
          for (const item of fullOrder.items) {
            const stockRows: any[] = await tx.$queryRaw`
              SELECT id, "stockPhysical", "stockReservedOrder"
              FROM "WarehouseStock"
              WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${item.variationId}
              FOR UPDATE
            `;

            if (stockRows && stockRows.length > 0) {
              const st = stockRows[0];
              const newReserved = Math.max(0, Number(st.stockReservedOrder) - item.quantity);

              await tx.warehouseStock.update({
                where: { id: st.id },
                data: { stockReservedOrder: newReserved },
              });

              await tx.stockMovement.create({
                data: {
                  warehouseStockId: st.id,
                  type: StockMovementType.RESERVE_RELEASE,
                  quantity: item.quantity,
                  balanceAfter: Number(st.stockPhysical),
                  referenceDocument: fullOrder.id,
                  notes: `Liberação automática de reserva por expiração de PIX (> ${maxAgeMinutes} min)`,
                },
              });
            }
          }

          await tx.order.update({
            where: { id: ord.id },
            data: { status: OrderStatus.CANCELLED },
          });

          await tx.auditLog.create({
            data: {
              tenantId: fullOrder.tenantId,
              entityName: 'Order',
              entityId: fullOrder.id,
              action: 'AUTO_EXPIRED',
              afterState: { status: OrderStatus.CANCELLED, reason: `Expirado após ${maxAgeMinutes} minutos sem pagamento` },
            },
          });

          cancelledOrderNumbers.push(ord.orderNumber);
        }
      });
    } catch (err: any) {
      console.error(`[expirePendingOrders] Erro ao expirar pedido ${ord.orderNumber}:`, err.message);
    }
  }

  return cancelledOrderNumbers;
}

// C3: Agendamento automático a cada 5 minutos para expirar pedidos pendentes há mais de 30 minutos
const EXPIRE_INTERVAL_MS = 5 * 60 * 1000;
setInterval(() => {
  expirePendingOrders(30).catch(err => {
    console.warn('[Auto-Expire Job] Erro na execução periódica:', err.message);
  });
}, EXPIRE_INTERVAL_MS);

/**
 * A1. POST /api/orders
 * Criação transacional de pedido com reserva de estoque (PENDING_PAYMENT) e idempotência
 */
router.post('/', optionalAuth, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const {
      externalId,
      channel = 'APP_SAGAS',
      customer,
      items,
      shipping,
      paymentMethod = 'PIX',
      couponCode,
      addressId,
    } = req.body;

    if (!items || !Array.isArray(items) || items.length < 1 || items.length > 50) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'O pedido deve conter ao menos um item com variationId e quantity.',
      });
    }
    for (const item of items) {
      if (!Number.isInteger(item?.quantity) || item.quantity < 1 || item.quantity > 50) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: 'Cada quantity deve ser um inteiro entre 1 e 50.',
        });
      }
    }

    // 1. Idempotência: se externalId foi fornecido e já existe, retornar 200 com pedido existente
    if (externalId && typeof externalId === 'string') {
      const existingOrder = await prisma.order.findFirst({
        where: { externalOrderId: externalId },
        include: {
          items: {
            include: {
              variation: {
                select: { id: true, sku: true, size: true, color: true },
              },
            },
          },
        },
      });

      if (existingOrder) {
        const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
        if (existingOrder.userId) {
          if (!isAdmin && req.user?.id !== existingOrder.userId) {
            return res.status(409).json({
              success: false,
              error: 'DuplicateExternalId',
              message: 'Pedido duplicado.',
            });
          }
        } else {
          const guest = verifyGuestOrderToken(req);
          if (!isAdmin && guest?.orderId !== existingOrder.id) {
            return res.status(409).json({
              success: false,
              error: 'DuplicateExternalId',
              message: 'Pedido duplicado.',
            });
          }
        }
        console.log(`[POST /api/orders] Idempotência acionada para externalId=${externalId} (Pedido: ${existingOrder.orderNumber})`);
        return res.status(200).json({
          success: true,
          idempotent: true,
          orderId: existingOrder.id,
          orderNumber: existingOrder.orderNumber,
          status: existingOrder.status,
          totalAmount: Number(existingOrder.grossTotal),
          createdAt: existingOrder.createdAt.toISOString(),
          expiresAt: new Date(existingOrder.createdAt.getTime() + 30 * 60 * 1000).toISOString(),
          message: 'Pedido já existente retornado com sucesso (idempotente).',
        });
      }
    }

    // Identificar tenant principal
    const tenant = await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } }) || await prisma.tenant.findFirst();
    if (!tenant) {
      return res.status(500).json({ success: false, error: 'TenantError', message: 'Tenant sagas-moda não encontrado.' });
    }

    // Identificar depósito principal
    const warehouse = await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await prisma.warehouse.findFirst();
    if (!warehouse) {
      return res.status(500).json({ success: false, error: 'WarehouseError', message: 'Depósito principal não encontrado.' });
    }

    // Obter taxas do canal APP_SAGAS para cálculo de margem (M10)
    const channelConfig = await prisma.channelFeeConfig.findFirst({
      where: { channel: MarketplaceChannel.APP_SAGAS, tenantId: tenant.id },
    });

    // 2. Execução da Transação Atômica com Bloqueio de Concorrência
    const createOrderTransaction = () => prisma.$transaction(async (tx) => {
      // 2a. Upsert do Cliente (espelhamento Firebase -> Postgres)
      if (addressId) {
        if (!req.user?.id) {
          const err: any = new Error('Endereço exige login.');
          err.statusCode = 401;
          throw err;
        }
        const ownedAddress = await tx.address.findFirst({ where: { id: String(addressId), userId: req.user.id } });
        if (!ownedAddress) {
          const err: any = new Error('Endereço não pertence ao usuário autenticado.');
          err.statusCode = 403;
          throw err;
        }
      }
      const authenticatedUserId =
        req.user?.id && req.user.id !== 'internal-service' ? req.user.id : undefined;
      const trustedFirebaseUid =
        req.user?.id === 'internal-service' ? customer?.firebaseUid?.trim() : undefined;
      const customerIdentifier =
        authenticatedUserId ||
        trustedFirebaseUid ||
        customer?.email?.trim().toLowerCase() ||
        customer?.phone?.trim() ||
        `anon-${Date.now()}`;
      const cpfHash = generateCustomerHash(customerIdentifier);
      const customerName = customer?.name || customer?.fullName || 'Cliente SAGAS';
      const customerEmail = customer?.email || `${customerIdentifier}@app.sagas.moda`;
      const customerPhone = customer?.phone || '11999999999';

      const isAuthenticatedOrTrusted = Boolean(authenticatedUserId || trustedFirebaseUid);
      const customerRecord = await tx.customer.upsert({
        where: { cpfHash },
        update: isAuthenticatedOrTrusted
          ? {
              fullName: customerName,
              email: customerEmail,
              phone: customerPhone,
              updatedAt: new Date(),
            }
          : {},
        create: {
          tenantId: tenant.id,
          fullName: customerName,
          cpfHash,
          cpfEnc: encryptPii(customerIdentifier),
          email: customerEmail,
          phone: customerPhone,
          AcquisitionChannel: MarketplaceChannel.APP_SAGAS,
        },
      });

      // 2a-bis. Persistir endereço inline quando addressId não foi informado
      let resolvedAddressId: string | undefined = addressId ? String(addressId) : undefined;
      const inlineAddress = req.body.address || customer?.address;
      if (!resolvedAddressId && inlineAddress && inlineAddress.street && inlineAddress.city) {
        const createdAddress = await tx.address.create({
          data: {
            ...(authenticatedUserId ? { userId: authenticatedUserId } : {}),
            customerId: customerRecord.id,
            recipientName: inlineAddress.recipientName || customerName,
            street: String(inlineAddress.street).trim(),
            number: String(inlineAddress.number || 'S/N').trim(),
            complement: inlineAddress.complement ? String(inlineAddress.complement).trim() : null,
            neighborhood: String(inlineAddress.neighborhood || 'Centro').trim(),
            city: String(inlineAddress.city).trim(),
            state: String(inlineAddress.state || 'SP').trim().slice(0, 2).toUpperCase(),
            cep: String(inlineAddress.cep || inlineAddress.zipCode || customer?.zipCode || '').replace(/\D/g, '') || '00000000',
          },
        });
        resolvedAddressId = createdAddress.id;
      }

      // 2b. Agregar quantidades por variationId (com fallback por variationSku/sku) ordenadas lexicograficamente antes do SELECT FOR UPDATE
      const aggregatedItemsMap = new Map<string, number>();
      for (const item of items) {
        const rawVarId = String(item.variationId || '').trim();
        const rawSku = String(item.variationSku || item.sku || '').trim();
        let resolvedVarId = rawVarId;

        if (resolvedVarId) {
          const byId = await tx.productVariation.findUnique({
            where: { id: resolvedVarId },
            select: { id: true },
          });
          if (!byId) {
            const candidateSku = rawSku || resolvedVarId;
            const bySku = await tx.productVariation.findFirst({
              where: { sku: candidateSku, deletedAt: null },
              select: { id: true },
            });
            if (bySku) resolvedVarId = bySku.id;
          }
        } else if (rawSku) {
          const bySku = await tx.productVariation.findFirst({
            where: { sku: rawSku, deletedAt: null },
            select: { id: true },
          });
          if (bySku) resolvedVarId = bySku.id;
          else resolvedVarId = rawSku;
        }

        if (!resolvedVarId) {
          const err: any = new Error('variationId inválido.');
          err.statusCode = 400;
          err.name = 'ValidationError';
          throw err;
        }
        aggregatedItemsMap.set(
          resolvedVarId,
          (aggregatedItemsMap.get(resolvedVarId) || 0) + item.quantity
        );
      }
      const sortedAggregatedItems = Array.from(aggregatedItemsMap.entries()).sort(([a], [b]) =>
        a.localeCompare(b)
      );

      let calculatedGrossTotal = 0;
      let calculatedTotalCmv = 0;
      let totalWeightGrams = 0;
      const orderItemsToCreate: any[] = [];
      const stockUpdates: { stockId: string; variationId: string; qty: number; currentPhysical: number }[] = [];

      for (const [requestedVarId, qty] of sortedAggregatedItems) {
        // Query com lock de linha para prevenir race conditions estritamente
        const stockRows: any[] = await tx.$queryRaw`
          SELECT id, "stockPhysical", "stockReservedOrder", "stockReservedPromo"
          FROM "WarehouseStock"
          WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${requestedVarId}
          FOR UPDATE
        `;

        if (!stockRows || stockRows.length === 0) {
          const err: any = new Error(`Item ${requestedVarId} não encontrado no estoque do depósito principal.`);
          err.statusCode = 409;
          err.name = 'InsufficientStockError';
          throw err;
        }

        const stockRow = stockRows[0];
        const physical = Number(stockRow.stockPhysical);
        const reservedOrder = Number(stockRow.stockReservedOrder);
        const reservedPromo = Number(stockRow.stockReservedPromo);
        const available = Math.max(0, physical - reservedOrder - reservedPromo);

        if (available < qty) {
          const err: any = new Error(`Estoque insuficiente para a variação ${requestedVarId}. Disponível: ${available}, Solicitado: ${qty}.`);
          err.statusCode = 409;
          err.name = 'InsufficientStockError';
          throw err;
        }

        // Buscar dados da variação (preço e custo)
        const variation = await tx.productVariation.findUnique({
          where: { id: requestedVarId },
          include: { product: true },
        });

        if (!variation) {
          const err: any = new Error(`Variação ${requestedVarId} não existe.`);
          err.statusCode = 404;
          throw err;
        }
        if (variation.deletedAt || variation.product.deletedAt) {
          const err: any = new Error('Produto ou variação indisponível.');
          err.statusCode = 404;
          throw err;
        }

        const unitPrice = Number(variation.priceOverride ?? variation.product.basePrice);
        const unitCost = Number(variation.costPriceOverride || variation.product.costPrice || 0);

        calculatedGrossTotal += unitPrice * qty;
        calculatedTotalCmv += unitCost * qty;
        totalWeightGrams += Math.max(350, Number(variation.product.weightGrams || 350)) * qty;

        stockUpdates.push({
          stockId: stockRow.id,
          variationId: requestedVarId,
          qty,
          currentPhysical: physical,
        });

        orderItemsToCreate.push({
          variationId: requestedVarId,
          quantity: qty,
          unitPrice,
          unitCostCmv: unitCost,
        });
      }

      // Descontos são recalculados exclusivamente a partir do banco.
      let appliedDiscount = 0;
      if (couponCode) {
        const coupon = await tx.coupon.findUnique({ where: { code: String(couponCode).trim().toUpperCase() } });
        if (!coupon || !coupon.isActive) {
          const err: any = new Error('Cupom inválido ou inativo.');
          err.statusCode = 400;
          throw err;
        }
        const now = new Date();
        if (now < coupon.validFrom || now > coupon.validUntil) {
          const err: any = new Error('Cupom expirado.');
          err.statusCode = 400;
          throw err;
        }
        const merchandiseSubtotal = calculatedGrossTotal;
        if (merchandiseSubtotal < Number(coupon.minPurchase)) {
          const err: any = new Error(`Este cupom exige compra mínima de R$ ${Number(coupon.minPurchase).toFixed(2)}.`);
          err.statusCode = 400;
          throw err;
        }
        if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
          const err: any = new Error('Limite de usos do cupom excedido.');
          err.statusCode = 409;
          err.name = 'CouponLimitExceeded';
          throw err;
        }
        let couponDiscount = coupon.type === 'PERCENTAGE'
          ? (merchandiseSubtotal * Number(coupon.value)) / 100
          : Number(coupon.value);
        if (coupon.maxDiscount) couponDiscount = Math.min(couponDiscount, Number(coupon.maxDiscount));
        appliedDiscount = Math.min(Math.round(couponDiscount * 100) / 100, merchandiseSubtotal);
        const couponIncrement = await tx.coupon.updateMany({
          where: {
            id: coupon.id,
            OR: [
              { usageLimit: null },
              { usedCount: { lt: coupon.usageLimit ?? 2147483647 } },
            ],
          },
          data: { usedCount: { increment: 1 } },
        });
        if (couponIncrement.count !== 1) {
          const err: any = new Error('Limite de usos do cupom excedido.');
          err.statusCode = 409;
          err.name = 'CouponLimitExceeded';
          throw err;
        }
      }

      // Frete e desconto PIX calculados no servidor com arredondamento consistente de 2 casas.
      const subtotal = Math.round(calculatedGrossTotal * 100) / 100;
      const couponDiscount = Math.round(appliedDiscount * 100) / 100;
      const afterCouponSubtotal = Math.max(0, Math.round((subtotal - couponDiscount) * 100) / 100);
      const pixDiscount =
        String(paymentMethod).toUpperCase() === 'PIX'
          ? Math.round(afterCouponSubtotal * 0.05 * 100) / 100
          : 0;
      const discountTotal = Math.round((couponDiscount + pixDiscount) * 100) / 100;

      let shippingCost = 0;
      if (resolvedAddressId) {
        const address = await tx.address.findUnique({ where: { id: resolvedAddressId } });
        shippingCost = calculateShippingCost({
          method: shipping?.method,
          cep: address?.cep || inlineAddress?.cep || inlineAddress?.zipCode || customer?.zipCode,
          weightGrams: totalWeightGrams,
          subtotal: afterCouponSubtotal,
        });
      } else {
        shippingCost = calculateShippingCost({
          method: shipping?.method,
          cep: inlineAddress?.cep || inlineAddress?.zipCode || customer?.zipCode,
          weightGrams: totalWeightGrams,
          subtotal: afterCouponSubtotal,
        });
      }
      shippingCost = Math.round(shippingCost * 100) / 100;
      appliedDiscount = discountTotal;
      calculatedGrossTotal = Math.round((Math.max(0, subtotal - discountTotal) + shippingCost) * 100) / 100;

      // 2c. Atualizar estoque reservado de forma atômica (stockReservedOrder += qty)
      for (const update of stockUpdates) {
        await tx.warehouseStock.update({
          where: { id: update.stockId },
          data: { stockReservedOrder: { increment: update.qty } },
        });
      }

      // 2d. Criar Pedido com formato SG-YYYYMMDD-XXX
      const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const randomSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
      const orderNumber = `SG-${todayStr}-${randomSuffix}`;
      const platformFeeTotal = channelConfig
        ? calculatedGrossTotal * (Number(channelConfig.commissionPct) / 100) +
          calculatedGrossTotal * (Number(channelConfig.paymentFeePct) / 100) +
          Number(channelConfig.packagingCost)
        : 0;

      const newOrder = await tx.order.create({
        data: {
          tenantId: tenant.id,
          orderNumber,
          externalOrderId: externalId || `local-${Date.now()}`,
          channel: MarketplaceChannel.APP_SAGAS,
          status: OrderStatus.PENDING_PAYMENT,
          customerId: customerRecord.id,
          ...(req.user?.id && req.user.id !== 'internal-service' ? { userId: req.user.id } : {}),
          grossTotal: calculatedGrossTotal,
          discountTotal: appliedDiscount,
          shippingCharged: shippingCost,
          ...(resolvedAddressId ? { addressId: resolvedAddressId } : {}),
          platformFeeTotal,
          netRevenue: calculatedGrossTotal - platformFeeTotal,
          couponCode: couponCode || null,
          paymentMethod: String(paymentMethod).toUpperCase(),
          paymentStatus: 'PENDING',
          items: {
            create: orderItemsToCreate,
          },
        },
        include: {
          items: true,
        },
      });

      // 2e. Criar StockMovement (Auditoria da Reserva)
      for (const update of stockUpdates) {
        await tx.stockMovement.create({
          data: {
            warehouseStockId: update.stockId,
            type: StockMovementType.RESERVE_LOCK,
            quantity: update.qty,
            balanceAfter: update.currentPhysical,
            referenceDocument: newOrder.id,
            notes: `Reserva temporária checkout loja SAGAS (Pedido: ${newOrder.orderNumber}, Canal: APP_SAGAS)`,
          },
        });
      }

      // 2f. Auditoria Imutável (AuditLog)
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          entityName: 'Order',
          entityId: newOrder.id,
          action: 'CREATE',
          afterState: {
            orderNumber: newOrder.orderNumber,
            status: newOrder.status,
            grossTotal: calculatedGrossTotal,
            paymentMethod,
            channel: 'APP_SAGAS',
            itemsCount: items.length,
          },
          ipAddress: (req.headers['x-forwarded-for'] as string)?.split(',')[0] || req.socket.remoteAddress || '127.0.0.1',
          userAgent: req.headers['user-agent'] || 'sagas-mobile-store',
        },
      });

      // Calcular margem estimada (M10)
      const netProfit = calculatedGrossTotal - platformFeeTotal - calculatedTotalCmv;
      const estimatedMarginPct = calculatedGrossTotal > 0 ? (netProfit / calculatedGrossTotal) * 100 : 0;

      return {
        order: newOrder,
        estimatedMarginPct: Math.round(estimatedMarginPct * 10) / 10,
      };
    });

    let transactionResult: Awaited<ReturnType<typeof createOrderTransaction>>;
    for (let attempt = 0; ; attempt++) {
      try {
        transactionResult = await createOrderTransaction();
        break;
      } catch (error: any) {
        const target = error?.meta?.target;
        const orderNumberCollision = error?.code === 'P2002'
          && (Array.isArray(target)
            ? target.some((field: string) => field.toLowerCase().includes('ordernumber'))
            : String(target || '').toLowerCase().includes('ordernumber'));
        if (!orderNumberCollision || attempt >= 2) throw error;
      }
    }

    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    return res.status(201).json({
      success: true,
      orderId: transactionResult.order.id,
      orderNumber: transactionResult.order.orderNumber,
      status: transactionResult.order.status,
      totalAmount: Number(transactionResult.order.grossTotal),
      estimatedMarginPct: transactionResult.estimatedMarginPct,
      expiresAt,
      ...(!req.user?.id ? { guestOrderToken: signGuestOrderToken(transactionResult.order.id, transactionResult.order.orderNumber) } : {}),
      message: 'Pedido criado com sucesso e estoque reservado.',
    });
  } catch (error: any) {
    if (error.statusCode === 409 || error.name === 'InsufficientStockError') {
      return res.status(409).json({
        success: false,
        error: 'InsufficientStockError',
        message: error.message || 'Estoque insuficiente para completar o pedido.',
      });
    }
    next(error);
  }
});

/**
 * C3. POST /api/orders/expire-pending
 * Rotina para expirar pedidos PENDING_PAYMENT e liberar o estoque reservado
 */
router.post('/expire-pending', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const maxAgeMinutes = Number(req.body?.maxAgeMinutes ?? req.query?.maxAgeMinutes ?? 30);
    const expiredOrders = await expirePendingOrders(maxAgeMinutes);

    return res.status(200).json({
      success: true,
      expiredCount: expiredOrders.length,
      expiredOrders,
      message: `${expiredOrders.length} pedidos expirados e seus estoques foram liberados.`,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * A2. POST /api/orders/:id/payment-confirmed
 * Confirmação de pagamento idempotente via Webhook com baixa definitiva de estoque
 */
router.post('/:id/payment-confirmed', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { externalPaymentId, paidAt } = req.body;

    let order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        customer: true,
      },
    });

    if (!order) {
      order = await prisma.order.findFirst({
        where: { orderNumber: id },
        include: {
          items: true,
          customer: true,
        },
      });
    }

    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: `Pedido ${id} não encontrado no ERP.`,
      });
    }

    // Idempotência: se já está PAID, retorna 200 sem reprocessar estoque
    if (order.status === OrderStatus.PAID) {
      console.log(`[POST /api/orders/${id}/payment-confirmed] Idempotência: pedido já está PAID.`);
      return res.status(200).json({
        success: true,
        idempotent: true,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        message: 'Pagamento já havia sido confirmado anteriormente.',
      });
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      return res.status(400).json({
        success: false,
        error: 'InvalidStatusError',
        message: `Não é possível confirmar pagamento para pedido com status: ${order.status}.`,
      });
    }

    const warehouse = await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await prisma.warehouse.findFirst();
    if (!warehouse) {
      return res.status(500).json({ success: false, error: 'WarehouseError', message: 'Depósito não encontrado.' });
    }

    // Transação de baixa definitiva com lock exclusivo na linha do pedido
    const txResult = await prisma.$transaction(async (tx) => {
      const lockedOrders: Array<{ id: string; status: OrderStatus }> = await tx.$queryRaw`
        SELECT id, status FROM "Order" WHERE id = ${order!.id} FOR UPDATE
      `;
      const lockedStatus = lockedOrders?.[0]?.status;
      if (!lockedStatus) {
        const err: any = new Error(`Pedido ${id} não encontrado no ERP.`);
        err.statusCode = 404;
        err.name = 'NotFoundError';
        throw err;
      }

      if (lockedStatus === OrderStatus.PAID) {
        return { idempotent: true as const, order: order! };
      }

      if (lockedStatus !== OrderStatus.PENDING_PAYMENT) {
        const err: any = new Error(
          `Não é possível confirmar pagamento para pedido com status: ${lockedStatus}.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      const qtyByVar = new Map<string, number>();
      for (const item of order!.items || []) {
        qtyByVar.set(item.variationId, (qtyByVar.get(item.variationId) || 0) + item.quantity);
      }
      const sortedEntries = Array.from(qtyByVar.entries()).sort(([a], [b]) => a.localeCompare(b));

      for (const [variationId, totalQty] of sortedEntries) {
        // Bloquear linha de estoque
        const stockRows: any[] = await tx.$queryRaw`
          SELECT id, "stockPhysical", "stockReservedOrder"
          FROM "WarehouseStock"
          WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${variationId}
          FOR UPDATE
        `;

        if (stockRows && stockRows.length > 0) {
          const st = stockRows[0];
          const newPhysical = Math.max(0, Number(st.stockPhysical) - totalQty);
          const newReserved = Math.max(0, Number(st.stockReservedOrder) - totalQty);

          await tx.warehouseStock.update({
            where: { id: st.id },
            data: {
              stockPhysical: newPhysical,
              stockReservedOrder: newReserved,
            },
          });

          // Registrar saída definitiva por venda (SALE_OUT)
          await tx.stockMovement.create({
            data: {
              warehouseStockId: st.id,
              type: StockMovementType.SALE_OUT,
              quantity: -totalQty,
              balanceAfter: newPhysical,
              referenceDocument: order!.id,
              notes: `Baixa definitiva por venda confirmada (Pedido: ${order!.orderNumber}, Pagamento: ${externalPaymentId || 'Aprovado'})`,
            },
          });
        }
      }

      // Atualizar status do pedido para PAID
      const updated = await tx.order.update({
        where: { id: order!.id },
        data: {
          status: OrderStatus.PAID,
          paidAt: paidAt ? new Date(paidAt) : new Date(),
          paymentStatus: 'APPROVED',
          ...(externalPaymentId ? { paymentId: String(externalPaymentId) } : {}),
          updatedAt: paidAt ? new Date(paidAt) : new Date(),
        },
      });

      // Atualizar estatísticas do cliente (LTV, contagem de pedidos)
      await tx.customer.update({
        where: { id: order!.customerId },
        data: {
          ordersCount: { increment: 1 },
          ltvTotal: { increment: order!.grossTotal },
          lastPurchaseAt: new Date(),
        },
      });

      // Auditoria
      await tx.auditLog.create({
        data: {
          tenantId: order!.tenantId,
          entityName: 'Order',
          entityId: order!.id,
          action: 'PAYMENT_CONFIRMED',
          beforeState: { status: OrderStatus.PENDING_PAYMENT },
          afterState: { status: OrderStatus.PAID, externalPaymentId },
          ipAddress: (req.headers['x-forwarded-for'] as string)?.split(',')[0] || req.socket.remoteAddress || '127.0.0.1',
          userAgent: req.headers['user-agent'] || 'sagas-webhook',
        },
      });

      return { idempotent: false as const, order: updated };
    });

    if (txResult.idempotent) {
      return res.status(200).json({
        success: true,
        idempotent: true,
        orderId: txResult.order.id,
        orderNumber: txResult.order.orderNumber,
        status: OrderStatus.PAID,
        message: 'Pagamento já havia sido confirmado anteriormente.',
      });
    }

    const updatedOrder = txResult.order;
    console.log(`[POST /api/orders/${id}/payment-confirmed] Sucesso! Pedido ${order.orderNumber} marcado como PAID.`);

    return res.status(200).json({
      success: true,
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      status: updatedOrder.status,
      message: 'Pagamento confirmado com sucesso e estoque baixado definitivamente.',
    });
  } catch (error: any) {
    if (error?.statusCode === 400 || error?.name === 'InvalidStatusError') {
      return res.status(400).json({
        success: false,
        error: 'InvalidStatusError',
        message: error.message || 'Status inválido para confirmação de pagamento.',
      });
    }
    if (error?.statusCode === 404 || error?.name === 'NotFoundError') {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: error.message || 'Pedido não encontrado.',
      });
    }
    next(error);
  }
});

/**
 * A3. POST /api/orders/:id/cancel
 * Cancelamento com liberação de estoque reservado
 */
router.post('/:id/cancel', optionalAuth, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { reason = 'Cancelado pelo cliente ou expirado' } = req.body;

    let order = await prisma.order.findUnique({
      where: { id },
      include: { items: true, customer: true },
    });

    if (!order) {
      order = await prisma.order.findFirst({
        where: { orderNumber: id },
        include: { items: true, customer: true },
      });
    }

    if (!order) {
      return res.status(404).json({ success: false, error: 'NotFoundError', message: `Pedido ${id} não encontrado.` });
    }

    const guest = verifyGuestOrderToken(req);
    const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
    const isOwner = Boolean(
      req.user?.id &&
      (order.userId
        ? order.userId === req.user.id
        : order.customer.email?.toLowerCase() === req.user.email.toLowerCase())
    );
    const isGuestOwner = Boolean(
      guest && (guest.orderId === order.id || guest.orderNumber === order.orderNumber)
    );
    if (!isAdmin && !isOwner && !isGuestOwner) {
      return res.status(req.user?.id ? 403 : 401).json({
        success: false,
        error: 'Forbidden',
        message: 'Você não pode acessar este pedido.',
      });
    }

    if (order.status === OrderStatus.CANCELLED) {
      return res.status(200).json({
        success: true,
        idempotent: true,
        orderId: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        message: 'Pedido já se encontra cancelado.',
      });
    }

    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      return res.status(400).json({
        success: false,
        error: 'InvalidStatusError',
        message: `Não é possível cancelar pedido com status: ${order.status}. Apenas PENDING_PAYMENT pode ser cancelado diretamente.`,
      });
    }

    const warehouse = await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await prisma.warehouse.findFirst();
    if (!warehouse) {
      return res.status(500).json({ success: false, error: 'WarehouseError', message: 'Depósito não encontrado.' });
    }

    // Transação de liberação de estoque com lock exclusivo na linha do pedido
    const txCancel = await prisma.$transaction(async (tx) => {
      const lockedOrders: Array<{ id: string; status: OrderStatus }> = await tx.$queryRaw`
        SELECT id, status FROM "Order" WHERE id = ${order!.id} FOR UPDATE
      `;
      const lockedStatus = lockedOrders?.[0]?.status;
      if (!lockedStatus) {
        const err: any = new Error(`Pedido ${id} não encontrado.`);
        err.statusCode = 404;
        err.name = 'NotFoundError';
        throw err;
      }

      if (lockedStatus === OrderStatus.CANCELLED) {
        return { idempotent: true as const, order: order! };
      }

      if (lockedStatus !== OrderStatus.PENDING_PAYMENT) {
        const err: any = new Error(
          `Não é possível cancelar pedido com status: ${lockedStatus}. Apenas PENDING_PAYMENT pode ser cancelado diretamente.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      const qtyByVar = new Map<string, number>();
      for (const item of order!.items || []) {
        qtyByVar.set(item.variationId, (qtyByVar.get(item.variationId) || 0) + item.quantity);
      }
      const sortedEntries = Array.from(qtyByVar.entries()).sort(([a], [b]) => a.localeCompare(b));

      for (const [variationId, totalQty] of sortedEntries) {
        const stockRows: any[] = await tx.$queryRaw`
          SELECT id, "stockPhysical", "stockReservedOrder"
          FROM "WarehouseStock"
          WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${variationId}
          FOR UPDATE
        `;

        if (stockRows && stockRows.length > 0) {
          const st = stockRows[0];
          const newReserved = Math.max(0, Number(st.stockReservedOrder) - totalQty);

          await tx.warehouseStock.update({
            where: { id: st.id },
            data: { stockReservedOrder: newReserved },
          });

          // Registrar liberação de reserva (RESERVE_RELEASE)
          await tx.stockMovement.create({
            data: {
              warehouseStockId: st.id,
              type: StockMovementType.RESERVE_RELEASE,
              quantity: totalQty,
              balanceAfter: Number(st.stockPhysical),
              referenceDocument: order!.id,
              notes: `Liberação de estoque reservado por cancelamento (Pedido: ${order!.orderNumber}, Motivo: ${reason})`,
            },
          });
        }
      }

      const updated = await tx.order.update({
        where: { id: order!.id },
        data: { status: OrderStatus.CANCELLED, cancelledAt: new Date(), paymentStatus: 'CANCELLED' },
      });

      await tx.auditLog.create({
        data: {
          tenantId: order!.tenantId,
          entityName: 'Order',
          entityId: order!.id,
          action: 'CANCELLED',
          beforeState: { status: OrderStatus.PENDING_PAYMENT },
          afterState: { status: OrderStatus.CANCELLED, reason },
        },
      });

      return { idempotent: false as const, order: updated };
    });

    if (txCancel.idempotent) {
      return res.status(200).json({
        success: true,
        idempotent: true,
        orderId: txCancel.order.id,
        orderNumber: txCancel.order.orderNumber,
        status: OrderStatus.CANCELLED,
        message: 'Pedido já se encontra cancelado.',
      });
    }

    const cancelledOrder = txCancel.order;
    return res.status(200).json({
      success: true,
      orderId: cancelledOrder.id,
      orderNumber: cancelledOrder.orderNumber,
      status: cancelledOrder.status,
      message: 'Pedido cancelado e estoque reservado liberado com sucesso.',
    });
  } catch (error: any) {
    if (error?.statusCode === 400 || error?.name === 'InvalidStatusError') {
      return res.status(400).json({
        success: false,
        error: 'InvalidStatusError',
        message: error.message || 'Status inválido para cancelamento.',
      });
    }
    if (error?.statusCode === 404 || error?.name === 'NotFoundError') {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: error.message || 'Pedido não encontrado.',
      });
    }
    next(error);
  }
});

/**
 * A4. GET /api/orders
 * Listagem de pedidos com filtros (status, channel, customerId, firebaseUid, since)
 */
router.get('/', requireAuth, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { status, channel, customerId, firebaseUid, since, limit = '50', offset = '0' } = req.query;
    const validStatuses = Object.values(OrderStatus) as string[];
    const validChannels = Object.values(MarketplaceChannel) as string[];

    const parsedLimit = Number(limit);
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.min(200, Math.max(1, Math.trunc(parsedLimit)))
      : 50;
    const parsedOffset = Number(offset);
    const safeOffset = Number.isFinite(parsedOffset)
      ? Math.max(0, Math.trunc(parsedOffset))
      : 0;

    const where: any = {};

    if (status && typeof status === 'string') {
      if (!validStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: `Status de pedido inválido: ${status}.`,
        });
      }
      where.status = status as OrderStatus;
    }

    if (channel && typeof channel === 'string') {
      if (!validChannels.includes(channel)) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: `Canal inválido: ${channel}.`,
        });
      }
      where.channel = channel as MarketplaceChannel;
    }

    if (since && typeof since === 'string') {
      const sinceDate = new Date(since);
      if (Number.isNaN(sinceDate.getTime())) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: 'Parâmetro "since" deve ser uma data ISO válida.',
        });
      }
      where.createdAt = { gte: sinceDate };
    }

    const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
    if (isAdmin) {
      if (customerId && typeof customerId === 'string') where.customerId = customerId;
      if (firebaseUid && typeof firebaseUid === 'string') {
        const cpfHash = generateCustomerHash(firebaseUid);
        const cust = await prisma.customer.findFirst({ where: { cpfHash } });
        if (!cust) {
          return res.status(200).json({
            success: true,
            count: 0,
            data: [],
          });
        }
        where.customerId = cust.id;
      }
    } else {
      where.OR = [
        { userId: req.user?.id },
        { AND: [{ userId: null }, { customer: { email: req.user?.email } }] },
      ];
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: {
          select: { id: true, fullName: true, email: true, phone: true },
        },
        address: true,
        packages: true,
        items: {
          include: {
            variation: {
              select: {
                id: true,
                sku: true,
                size: true,
                color: true,
                product: {
                  select: { id: true, title: true, coverImageUrl: true },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
      skip: safeOffset,
    });

    const formatted = orders.map(o => {
      const itemsSubtotal = Math.round(
        (o.items || []).reduce(
          (sum, it) => sum + Number(it.unitPrice || 0) * Number(it.quantity || 1),
          0
        ) * 100
      ) / 100;

      return {
        id: o.id,
        orderNumber: o.orderNumber,
        externalOrderId: o.externalOrderId,
        channel: o.channel,
        status: o.status,
        paymentMethod: o.paymentMethod || 'PIX',
        paymentStatus: o.paymentStatus || (o.status === 'PENDING_PAYMENT' ? 'PENDING' : 'APPROVED'),
        paidAt: o.paidAt ? o.paidAt.toISOString() : null,
        shippedAt: o.shippedAt ? o.shippedAt.toISOString() : null,
        deliveredAt: o.deliveredAt ? o.deliveredAt.toISOString() : null,
        couponCode: o.couponCode || null,
        nfeKey44: o.nfeKey44 ? o.nfeKey44.trim() : null,
        nfeNumber: o.nfeNumber || null,
        nfeSeries: o.nfeSeries || null,
        nfeProtocol: o.nfeProtocol || null,
        nfeStatus: o.nfeStatus || (o.nfeKey44 ? 'AUTORIZADA' : null),
        danfeUrl: o.nfeKey44 ? `/api/orders/${o.id}/danfe` : null,
        labelPrintedAt: o.labelPrintedAt ? o.labelPrintedAt.toISOString() : null,
        trackingCode: o.trackingCode || o.packages?.[0]?.trackingCode || null,
        customerId: o.customerId || o.customer.id,
        customerName: o.customer.fullName,
        customerEmail: o.customer.email,
        customerPhone: o.customer.phone,
        address: o.address,
        packages: o.packages || [],
        subtotal: itemsSubtotal,
        discountTotal: Number(o.discountTotal || 0),
        total: Number(o.grossTotal),
        grossTotal: Number(o.grossTotal),
        shipping: Number(o.shippingCharged),
        shippingCharged: Number(o.shippingCharged),
        createdAt: o.createdAt.toISOString(),
        updatedAt: o.updatedAt.toISOString(),
        items: (o.items || []).map(it => ({
          id: it.id,
          productId: it.variation?.product?.id || '',
          variationId: it.variationId,
          name: it.variation?.product?.title || 'Produto removido',
          productTitle: it.variation?.product?.title || 'Produto removido',
          sku: it.variation?.sku || '',
          size: it.variation?.size || 'Único',
          color: it.variation?.color || 'Padrão',
          image: it.variation?.product?.coverImageUrl || '',
          quantity: it.quantity,
          unitPrice: Number(it.unitPrice || 0),
        })),
      };
    });

    return res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * A5. GET /api/orders/:id
 * Detalhes completos do pedido
 */
router.get('/:id', optionalAuth, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;

    let order = await prisma.order.findUnique({
      where: { id },
      include: {
        customer: true,
        address: true,
        items: {
          include: {
            variation: {
              include: { product: true },
            },
          },
        },
        packages: true,
      },
    });

    if (!order) {
      order = await prisma.order.findFirst({
        where: { orderNumber: id },
        include: {
          customer: true,
          address: true,
          items: {
            include: {
              variation: {
                include: { product: true },
              },
            },
          },
          packages: true,
        },
      });
    }

    if (!order) {
      return res.status(404).json({ success: false, error: 'NotFoundError', message: `Pedido ${id} não encontrado.` });
    }

    const guest = verifyGuestOrderToken(req);
    const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
    const isOwner = Boolean(
      req.user?.id &&
      (order.userId
        ? order.userId === req.user.id
        : order.customer.email?.toLowerCase() === req.user.email.toLowerCase())
    );
    const isGuestOwner = Boolean(
      guest && (guest.orderId === order.id || guest.orderNumber === order.orderNumber)
    );
    if (!isAdmin && !isOwner && !isGuestOwner) {
      return res.status(req.user?.id ? 403 : 401).json({
        success: false,
        error: 'Forbidden',
        message: 'Você não pode acessar este pedido.',
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        id: order.id,
        orderNumber: order.orderNumber,
        externalOrderId: order.externalOrderId,
        channel: order.channel,
        status: order.status,
        paymentMethod: order.paymentMethod || 'PIX',
        paymentStatus: order.paymentStatus || (order.status === 'PENDING_PAYMENT' ? 'PENDING' : 'APPROVED'),
        paymentId: order.paymentId || null,
        trackingCode: order.trackingCode || order.packages?.[0]?.trackingCode || null,
        paidAt: order.paidAt ? order.paidAt.toISOString() : null,
        shippedAt: order.shippedAt ? order.shippedAt.toISOString() : null,
        deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
        nfeKey44: order.nfeKey44 ? order.nfeKey44.trim() : null,
        nfeNumber: order.nfeNumber || null,
        nfeSeries: order.nfeSeries || null,
        nfeProtocol: order.nfeProtocol || null,
        nfeStatus: order.nfeStatus || (order.nfeKey44 ? 'AUTORIZADA' : null),
        danfeUrl: order.nfeKey44 ? `/api/orders/${order.id}/danfe` : null,
        address: order.address || null,
        customer: {
          id: order.customer.id,
          fullName: order.customer.fullName,
          email: order.customer.email,
          phone: order.customer.phone,
        },
        grossTotal: Number(order.grossTotal),
        shippingCharged: Number(order.shippingCharged),
        couponCode: order.couponCode,
        createdAt: order.createdAt.toISOString(),
        updatedAt: order.updatedAt.toISOString(),
        items: (order.items || []).map(it => ({
          id: it.id,
          variationId: it.variationId,
          name: it.variation?.product?.title || 'Produto removido',
          sku: it.variation?.sku || '',
          size: it.variation?.size || 'Único',
          color: it.variation?.color || 'Padrão',
          image: it.variation?.product?.coverImageUrl || '',
          quantity: it.quantity,
          unitPrice: Number(it.unitPrice || 0),
        })),
        packages: order.packages,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * A6. PUT /api/orders/:id/status
 * Atualização direta de status operacional do pedido
 */
router.put('/:id/status', requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status, trackingCode } = req.body;
    const validStatuses = Object.values(OrderStatus) as string[];

    if (status !== undefined && (typeof status !== 'string' || !validStatuses.includes(status))) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Status de pedido inválido.',
      });
    }

    let order = await prisma.order.findUnique({ where: { id }, include: { items: true } });
    if (!order) {
      order = await prisma.order.findFirst({ where: { orderNumber: id }, include: { items: true } });
    }

    if (!order) {
      return res.status(404).json({ success: false, error: 'NotFoundError', message: `Pedido ${id} não encontrado.` });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const lockedOrders: Array<{ id: string; status: OrderStatus }> = await tx.$queryRaw`
        SELECT id, status FROM "Order" WHERE id = ${order!.id} FOR UPDATE
      `;
      if (!lockedOrders || lockedOrders.length === 0) {
        const err: any = new Error(`Pedido ${id} não encontrado.`);
        err.statusCode = 404;
        err.name = 'NotFoundError';
        throw err;
      }

      const previousStatus = lockedOrders[0].status;
      const nextStatus = (status as OrderStatus) || previousStatus;

      // Bloqueia transições que pulam a lógica de reserva/baixa de estoque ou reabrem estados terminais
      if (
        (previousStatus === OrderStatus.CANCELLED || previousStatus === OrderStatus.RETURNED) &&
        nextStatus !== previousStatus
      ) {
        const err: any = new Error(
          `Não é permitido alterar o status de um pedido ${previousStatus} para ${nextStatus}.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      if (
        nextStatus === OrderStatus.PENDING_PAYMENT &&
        previousStatus !== OrderStatus.PENDING_PAYMENT
      ) {
        const err: any = new Error(
          `Não é permitido retornar um pedido ${previousStatus} para PENDING_PAYMENT.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      if (
        previousStatus === OrderStatus.PENDING_PAYMENT &&
        nextStatus !== OrderStatus.PENDING_PAYMENT
      ) {
        const err: any = new Error(
          'Transições a partir de PENDING_PAYMENT exigem confirmação de pagamento (/payment-confirmed), cancelamento (/cancel) ou /api/admin/orders/:id/status para garantir baixa/liberação atômica de estoque.'
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      if (
        nextStatus === OrderStatus.CANCELLED &&
        previousStatus !== OrderStatus.CANCELLED
      ) {
        const err: any = new Error(
          'Cancelamento de pedido exige o endpoint /cancel ou /api/admin/orders/:id/status.'
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      const saved = await tx.order.update({
        where: { id: order!.id },
        data: {
          ...(status ? { status: nextStatus } : {}),
          ...(trackingCode !== undefined ? { trackingCode } : {}),
          ...(nextStatus === OrderStatus.SHIPPED && !order!.shippedAt ? { shippedAt: new Date() } : {}),
          ...(nextStatus === OrderStatus.DELIVERED && !order!.deliveredAt ? { deliveredAt: new Date() } : {}),
          updatedAt: new Date(),
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: order!.tenantId,
          entityName: 'Order',
          entityId: order!.id,
          action: 'STATUS_UPDATED',
          beforeState: { status: previousStatus },
          afterState: { status: saved.status, trackingCode },
        },
      });

      return saved;
    });

    return res.status(200).json({
      success: true,
      message: `Status atualizado para ${updated.status}`,
      data: updated,
    });
  } catch (error: any) {
    if (error?.statusCode === 400 || error?.name === 'InvalidStatusError') {
      return res.status(400).json({
        success: false,
        error: 'InvalidStatusError',
        message: error.message || 'Transição de status inválida.',
      });
    }
    if (error?.statusCode === 404 || error?.name === 'NotFoundError') {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: error.message || 'Pedido não encontrado.',
      });
    }
    next(error);
  }
});

/**
 * A7. GET /api/orders/:id/danfe
 * Download/visualização do DANFE PDF pelo cliente dono do pedido (somente quando nfeKey44 existir)
 */
router.get('/:id/danfe', optionalAuth, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    let order = await prisma.order.findUnique({
      where: { id },
      include: { customer: true },
    });
    if (!order) {
      order = await prisma.order.findFirst({
        where: { orderNumber: id },
        include: { customer: true },
      });
    }
    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: `Pedido ${id} não encontrado.`,
      });
    }

    const guest = verifyGuestOrderToken(req);
    const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
    const isOwner = Boolean(
      req.user?.id &&
      (order.userId
        ? order.userId === req.user.id
        : order.customer.email?.toLowerCase() === req.user.email.toLowerCase())
    );
    const isGuestOwner = Boolean(
      guest && (guest.orderId === order.id || guest.orderNumber === order.orderNumber)
    );

    if (!isAdmin && !isOwner && !isGuestOwner) {
      return res.status(req.user?.id ? 403 : 401).json({
        success: false,
        error: 'Forbidden',
        message: 'Você não pode acessar a nota fiscal deste pedido.',
      });
    }

    if (!order.nfeKey44) {
      return res.status(404).json({
        success: false,
        error: 'NFeProcessing',
        message: 'Nota fiscal em processamento para este pedido.',
      });
    }

    const pdfBuffer = await getOrderDanfePdfBuffer(order);
    const chave = order.nfeKey44.trim();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="DANFE-${chave}.pdf"`);
    return res.status(200).send(pdfBuffer);
  } catch (error: any) {
    if (error?.statusCode === 404) {
      return res.status(404).json({
        success: false,
        error: error.name || 'DanfeNotFoundError',
        message: error.message,
      });
    }
    next(error);
  }
});

export default router;
