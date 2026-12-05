import { Router, Request, Response, NextFunction } from 'express';
import { OrderStatus, StockMovementType } from '@prisma/client';
import { prisma } from '../db';
import { requireAdmin } from '../middleware/auth';
import {
  emitNFeForOrder,
  extractCustomerCpfCnpj,
  findOrderByIdOrNumber,
  getOrderDanfePdfBuffer,
} from '../services/nfe/orderNfeService';
import {
  generateOrderLabelPdf,
  generateOrderLabelZpl,
} from '../services/nfe/label100x150';

const router = Router();
router.use(requireAdmin);

// ============================================================================
// 1. GET /api/admin/stats - KPIs Financeiros e Operacionais Reais (Prisma Sum/Count)
// ============================================================================
router.get('/stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const validStatuses: OrderStatus[] = [
      OrderStatus.PAID,
      OrderStatus.PICKING,
      OrderStatus.CHECKED,
      OrderStatus.PACKED,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ];

    const [
      paidAgg,
      allNonCancelledAgg,
      totalOrdersCount,
      paidOrdersCount,
      pendingOrdersCount,
      shippedOrdersCount,
      deliveredOrdersCount,
      cancelledOrdersCount,
      totalProductsCount,
      stockAgg,
      nonCancelledOrdersWithItems,
    ] = await Promise.all([
      prisma.order.aggregate({
        where: { status: { in: validStatuses } },
        _sum: {
          grossTotal: true,
          netRevenue: true,
          platformFeeTotal: true,
          shippingCharged: true,
          discountTotal: true,
        },
      }),
      prisma.order.aggregate({
        where: { status: { not: OrderStatus.CANCELLED } },
        _sum: {
          grossTotal: true,
          netRevenue: true,
          platformFeeTotal: true,
          shippingCharged: true,
        },
      }),
      prisma.order.count(),
      prisma.order.count({ where: { status: { in: validStatuses } } }),
      prisma.order.count({ where: { status: OrderStatus.PENDING_PAYMENT } }),
      prisma.order.count({
        where: { status: { in: [OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY] } },
      }),
      prisma.order.count({ where: { status: OrderStatus.DELIVERED } }),
      prisma.order.count({ where: { status: OrderStatus.CANCELLED } }),
      prisma.product.count({ where: { deletedAt: null } }),
      prisma.warehouseStock.aggregate({
        _sum: {
          stockPhysical: true,
          stockReservedOrder: true,
          stockReservedPromo: true,
        },
      }),
      prisma.order.findMany({
        where: { status: { not: OrderStatus.CANCELLED } },
        include: {
          items: {
            select: {
              quantity: true,
              unitPrice: true,
              unitCostCmv: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // Faturamento bruto e líquido considerando pedidos ativos (não cancelados)
    const totalRevenue = Number(allNonCancelledAgg._sum.grossTotal || 0);
    const paidRevenue = Number(paidAgg._sum.grossTotal || 0);
    const totalNetRevenue = Number(allNonCancelledAgg._sum.netRevenue || 0);
    const totalPlatformFees = Number(allNonCancelledAgg._sum.platformFeeTotal || 0);

    // Calcular CMV real a partir dos itens dos pedidos
    let totalCmv = 0;
    const channelTotals: Record<string, { gross: number; net: number; fees: number; orders: number }> = {
      APP_SAGAS: { gross: 0, net: 0, fees: 0, orders: 0 },
      SHOPEE: { gross: 0, net: 0, fees: 0, orders: 0 },
      MERCADO_LIVRE: { gross: 0, net: 0, fees: 0, orders: 0 },
      TIKTOK_SHOP: { gross: 0, net: 0, fees: 0, orders: 0 },
    };

    for (const ord of nonCancelledOrdersWithItems) {
      const ch = ord.channel || 'APP_SAGAS';
      if (!channelTotals[ch]) {
        channelTotals[ch] = { gross: 0, net: 0, fees: 0, orders: 0 };
      }
      channelTotals[ch].gross += Number(ord.grossTotal || 0);
      channelTotals[ch].net += Number(ord.netRevenue || 0);
      channelTotals[ch].fees += Number(ord.platformFeeTotal || 0);
      channelTotals[ch].orders += 1;

      for (const it of ord.items) {
        totalCmv += Number(it.unitCostCmv || 0) * Number(it.quantity || 1);
      }
    }

    const activeOrdersCount = totalOrdersCount - cancelledOrdersCount;
    const averageTicket = activeOrdersCount > 0 ? totalRevenue / activeOrdersCount : 0;
    const netProfit = totalNetRevenue - totalCmv;
    const avgMarginPct = totalRevenue > 0 ? (netProfit / totalRevenue) * 100 : 0;

    const totalPhysicalStock = Number(stockAgg._sum.stockPhysical || 0);
    const totalReservedStock =
      Number(stockAgg._sum.stockReservedOrder || 0) + Number(stockAgg._sum.stockReservedPromo || 0);

    return res.status(200).json({
      success: true,
      data: {
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        paidRevenue: Math.round(paidRevenue * 100) / 100,
        totalNetRevenue: Math.round(totalNetRevenue * 100) / 100,
        totalPlatformFees: Math.round(totalPlatformFees * 100) / 100,
        totalCmv: Math.round(totalCmv * 100) / 100,
        netProfit: Math.round(netProfit * 100) / 100,
        avgMarginPct: Math.round(avgMarginPct * 10) / 10,
        totalOrdersCount,
        activeOrdersCount,
        paidOrdersCount,
        pendingOrdersCount,
        shippedOrdersCount,
        deliveredOrdersCount,
        cancelledOrdersCount,
        averageTicket: Math.round(averageTicket * 100) / 100,
        totalProductsCount,
        totalPhysicalStock,
        totalReservedStock,
        channelBreakdown: channelTotals,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// 2. GET /api/admin/orders - Lista todos os pedidos com clientes e itens
// ============================================================================
router.get('/orders', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { status, search, limit = '100' } = req.query;
    const validOrderStatuses = Object.values(OrderStatus) as string[];
    const parsedLimit = Number(limit);
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.min(200, Math.max(1, Math.trunc(parsedLimit)))
      : 100;

    const where: any = {};
    if (status && typeof status === 'string' && status !== 'ALL') {
      if (!validOrderStatuses.includes(status)) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: `Status de pedido inválido: ${status}.`,
        });
      }
      where.status = status as OrderStatus;
    }

    if (search && typeof search === 'string') {
      where.OR = [
        { orderNumber: { contains: search, mode: 'insensitive' } },
        { customer: { fullName: { contains: search, mode: 'insensitive' } } },
        { customer: { email: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        address: true,
        packages: true,
        items: {
          include: {
            variation: {
              include: {
                product: {
                  select: { id: true, title: true, coverImageUrl: true, masterSku: true },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    });

    const formatted = orders.map((o) => {
      const itemsSubtotal = Math.round(
        (o.items || []).reduce(
          (sum, it) => sum + Number(it.unitPrice || 0) * Number(it.quantity || 1),
          0
        ) * 100
      ) / 100;

      return {
        id: o.id,
        orderNumber: o.orderNumber,
        externalOrderId: o.externalOrderId || null,
        channel: o.channel,
        status: o.status,
        paymentMethod: o.paymentMethod || 'PIX',
        paymentStatus: o.paymentStatus || (o.status === 'PENDING_PAYMENT' ? 'PENDING' : 'APPROVED'),
        trackingCode: o.trackingCode || o.packages?.[0]?.trackingCode || null,
        subtotal: itemsSubtotal,
        grossTotal: Number(o.grossTotal),
        discountTotal: Number(o.discountTotal),
        shippingCharged: Number(o.shippingCharged),
        netRevenue: Number(o.netRevenue),
        couponCode: o.couponCode || null,
        nfeKey44: o.nfeKey44 ? o.nfeKey44.trim() : null,
        nfeNumber: o.nfeNumber || null,
        nfeSeries: o.nfeSeries || null,
        nfeProtocol: o.nfeProtocol || null,
        nfeStatus: o.nfeStatus || (o.nfeKey44 ? 'AUTORIZADA' : null),
        nfeError: o.nfeError || null,
        nfeEmittedAt: o.nfeEmittedAt ? o.nfeEmittedAt.toISOString() : null,
        driveFileId: o.driveFileId || null,
        driveDanfeFileId: o.driveDanfeFileId || null,
        marketplaceLabelUrl: o.marketplaceLabelUrl || null,
        customerDoc: extractCustomerCpfCnpj(o.customer?.cpfEnc) || '',
        labelPrintedAt: o.labelPrintedAt ? o.labelPrintedAt.toISOString() : null,
        createdAt: o.createdAt.toISOString(),
        paidAt: o.paidAt ? o.paidAt.toISOString() : null,
        shippedAt: o.shippedAt ? o.shippedAt.toISOString() : null,
        deliveredAt: o.deliveredAt ? o.deliveredAt.toISOString() : null,
        customer: {
          id: o.customer.id,
          fullName: o.customer.fullName,
          email: o.customer.email,
          phone: o.customer.phone,
        },
        address: o.address,
        packages: o.packages || [],
        items: (o.items || []).map((it) => ({
          id: it.id,
          variationId: it.variationId,
          sku: it.variation?.sku || '',
          size: it.variation?.size || 'Único',
          color: it.variation?.color || 'Padrão',
          quantity: it.quantity,
          unitPrice: Number(it.unitPrice || 0),
          unitCostCmv: Number(it.unitCostCmv || 0),
          productTitle: it.variation?.product?.title || 'Produto removido',
          productImage: it.variation?.product?.coverImageUrl || '',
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

// ============================================================================
// 3. PUT /api/admin/orders/:id/status - Atualizar status e rastreio do pedido
// ============================================================================
router.put('/orders/:id/status', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const { status, trackingCode, carrierName = 'Correios SEDEX' } = req.body;
    const validOrderStatuses = Object.values(OrderStatus) as string[];

    if (status !== undefined && (typeof status !== 'string' || !validOrderStatuses.includes(status))) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Status de pedido inválido.',
      });
    }

    let existing = await prisma.order.findUnique({
      where: { id },
      include: { items: true, customer: true, packages: true },
    });

    if (!existing) {
      existing = await prisma.order.findFirst({
        where: { orderNumber: id },
        include: { items: true, customer: true, packages: true },
      });
    }

    if (!existing) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Pedido não encontrado.',
      });
    }

    const warehouse =
      (await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } })) ||
      (await prisma.warehouse.findFirst());

    const paidTargetStatuses: OrderStatus[] = [
      OrderStatus.PAID,
      OrderStatus.PICKING,
      OrderStatus.CHECKED,
      OrderStatus.PACKED,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ];

    const expeditionStatuses: OrderStatus[] = [
      OrderStatus.PICKING,
      OrderStatus.CHECKED,
      OrderStatus.PACKED,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ];

    const updated = await prisma.$transaction(async (tx) => {
      // Lock exclusivo na linha do pedido para prevenir race conditions em transições concorrentes
      const lockedOrders: Array<{
        id: string;
        status: OrderStatus;
        paidAt?: Date | null;
        paymentStatus?: string | null;
      }> = await tx.$queryRaw`
        SELECT id, status, "paidAt", "paymentStatus" FROM "Order" WHERE id = ${existing!.id} FOR UPDATE
      `;
      if (!lockedOrders || lockedOrders.length === 0) {
        const err: any = new Error('Pedido não encontrado.');
        err.statusCode = 404;
        err.name = 'NotFoundError';
        throw err;
      }

      const prevStatus = lockedOrders[0].status;
      const lockedPaidAt = lockedOrders[0].paidAt !== undefined ? lockedOrders[0].paidAt : existing!.paidAt;
      const lockedPaymentStatus =
        lockedOrders[0].paymentStatus !== undefined ? lockedOrders[0].paymentStatus : existing!.paymentStatus;
      const nextStatus = (status as OrderStatus) || prevStatus;

      // Bloqueio 409: não permitir separar, imprimir etiqueta ou expedir sem pagamento confirmado
      const isUnpaidPending =
        prevStatus === OrderStatus.PENDING_PAYMENT &&
        !lockedPaidAt &&
        lockedPaymentStatus !== 'APPROVED';

      if (isUnpaidPending && expeditionStatuses.includes(nextStatus)) {
        const err: any = new Error(
          'Pagamento não confirmado. Confirme o pagamento (PAID) antes de separar, imprimir etiqueta ou expedir o pedido.'
        );
        err.statusCode = 409;
        err.name = 'PaymentRequiredError';
        throw err;
      }

      // Impor transições de estado válidas
      if (
        (prevStatus === OrderStatus.CANCELLED || prevStatus === OrderStatus.RETURNED) &&
        nextStatus !== prevStatus
      ) {
        const err: any = new Error(
          `Não é permitido alterar o status de um pedido ${prevStatus} para ${nextStatus}.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }
      if (
        nextStatus === OrderStatus.PENDING_PAYMENT &&
        prevStatus !== OrderStatus.PENDING_PAYMENT
      ) {
        const err: any = new Error(
          `Não é permitido retornar um pedido ${prevStatus} para PENDING_PAYMENT.`
        );
        err.statusCode = 400;
        err.name = 'InvalidStatusError';
        throw err;
      }

      // Agregar itens por variationId ordenados para evitar deadlocks e múltiplas atualizações na mesma linha
      const qtyByVariation = new Map<string, number>();
      for (const item of existing!.items || []) {
        qtyByVariation.set(
          item.variationId,
          (qtyByVariation.get(item.variationId) || 0) + Number(item.quantity || 0)
        );
      }
      const sortedVariationEntries = Array.from(qtyByVariation.entries()).sort(([a], [b]) =>
        a.localeCompare(b)
      );

      // Se mudou de PENDING_PAYMENT para estado pago/em expedição, baixa o estoque físico e libera a reserva com lock FOR UPDATE
      if (
        prevStatus === OrderStatus.PENDING_PAYMENT &&
        paidTargetStatuses.includes(nextStatus) &&
        warehouse
      ) {
        for (const [variationId, totalQty] of sortedVariationEntries) {
          const stockRows: any[] = await tx.$queryRaw`
            SELECT id, "stockPhysical", "stockReservedOrder"
            FROM "WarehouseStock"
            WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${variationId}
            FOR UPDATE
          `;
          const stockRow = stockRows?.[0];
          if (stockRow) {
            const newPhysical = Math.max(0, Number(stockRow.stockPhysical) - totalQty);
            const newReserved = Math.max(0, Number(stockRow.stockReservedOrder) - totalQty);
            await tx.warehouseStock.update({
              where: { id: stockRow.id },
              data: {
                stockPhysical: newPhysical,
                stockReservedOrder: newReserved,
              },
            });
            await tx.stockMovement.create({
              data: {
                warehouseStockId: stockRow.id,
                type: StockMovementType.SALE_OUT,
                quantity: -totalQty,
                balanceAfter: newPhysical,
                referenceDocument: existing!.id,
                notes: `Baixa definitiva de estoque via aprovação no ERP Admin (Pedido ${existing!.orderNumber})`,
              },
            });
          }
        }

        await tx.customer.update({
          where: { id: existing!.customerId },
          data: {
            ordersCount: { increment: 1 },
            ltvTotal: { increment: existing!.grossTotal },
            lastPurchaseAt: new Date(),
          },
        });
      }

      // Se mudou para CANCELLED a partir de status já pago/expedido, estorna estoque físico e LTV do cliente
      const paidStatuses: OrderStatus[] = [
        OrderStatus.PAID,
        OrderStatus.PICKING,
        OrderStatus.CHECKED,
        OrderStatus.PACKED,
        OrderStatus.SHIPPED,
        OrderStatus.OUT_FOR_DELIVERY,
        OrderStatus.DELIVERED,
      ];
      const wasAlreadyPaid = paidStatuses.includes(prevStatus);

      if (wasAlreadyPaid && nextStatus === OrderStatus.CANCELLED && warehouse) {
        for (const [variationId, totalQty] of sortedVariationEntries) {
          const stockRows: any[] = await tx.$queryRaw`
            SELECT id, "stockPhysical", "stockReservedOrder"
            FROM "WarehouseStock"
            WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${variationId}
            FOR UPDATE
          `;
          const stockRow = stockRows?.[0];
          if (stockRow) {
            const newPhysical = Number(stockRow.stockPhysical) + totalQty;
            await tx.warehouseStock.update({
              where: { id: stockRow.id },
              data: { stockPhysical: newPhysical },
            });
            await tx.stockMovement.create({
              data: {
                warehouseStockId: stockRow.id,
                type: StockMovementType.RETURN_IN_QA,
                quantity: totalQty,
                balanceAfter: newPhysical,
                referenceDocument: existing!.id,
                notes: `Estorno automático de estoque por cancelamento/reembolso de pedido pago (${existing!.orderNumber})`,
              },
            });
          }
        }

        const currentCustomer = await tx.customer.findUnique({
          where: { id: existing!.customerId },
          select: { ordersCount: true, ltvTotal: true },
        });
        if (currentCustomer) {
          await tx.customer.update({
            where: { id: existing!.customerId },
            data: {
              ordersCount: Math.max(0, Number(currentCustomer.ordersCount || 0) - 1),
              ltvTotal: Math.max(0, Number(currentCustomer.ltvTotal || 0) - Number(existing!.grossTotal || 0)),
            },
          });
        }
      }

      // Se mudou para CANCELLED a partir de PENDING_PAYMENT, libera reserva com lock FOR UPDATE
      if (
        prevStatus === OrderStatus.PENDING_PAYMENT &&
        nextStatus === OrderStatus.CANCELLED &&
        warehouse
      ) {
        for (const [variationId, totalQty] of sortedVariationEntries) {
          const stockRows: any[] = await tx.$queryRaw`
            SELECT id, "stockPhysical", "stockReservedOrder"
            FROM "WarehouseStock"
            WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${variationId}
            FOR UPDATE
          `;
          const stockRow = stockRows?.[0];
          if (stockRow) {
            const newReserved = Math.max(0, Number(stockRow.stockReservedOrder) - totalQty);
            await tx.warehouseStock.update({
              where: { id: stockRow.id },
              data: { stockReservedOrder: newReserved },
            });
            await tx.stockMovement.create({
              data: {
                warehouseStockId: stockRow.id,
                type: StockMovementType.RESERVE_RELEASE,
                quantity: totalQty,
                balanceAfter: Number(stockRow.stockPhysical),
                referenceDocument: existing!.id,
                notes: `Liberação de reserva por cancelamento no ERP Admin (Pedido ${existing!.orderNumber})`,
              },
            });
          }
        }
      }

      const updateData: any = { status: nextStatus };

      if (trackingCode !== undefined) {
        updateData.trackingCode = trackingCode;
      }

      if (nextStatus === OrderStatus.PAID && !existing!.paidAt) {
        updateData.paidAt = new Date();
        updateData.paymentStatus = 'APPROVED';
      } else if (nextStatus === OrderStatus.PACKED) {
        updateData.labelPrintedAt = new Date();
      } else if (nextStatus === OrderStatus.SHIPPED && !existing!.shippedAt) {
        updateData.shippedAt = new Date();
      } else if (nextStatus === OrderStatus.DELIVERED && !existing!.deliveredAt) {
        updateData.deliveredAt = new Date();
      } else if (nextStatus === OrderStatus.CANCELLED && !existing!.cancelledAt) {
        updateData.cancelledAt = new Date();
        updateData.paymentStatus = wasAlreadyPaid ? 'REFUNDED' : 'CANCELLED';
      }

      const ord = await tx.order.update({
        where: { id: existing!.id },
        data: updateData,
      });

      // Atualizar ou criar pacote de rastreio se trackingCode foi fornecido
      const resolvedTracking = trackingCode || ord.trackingCode;
      if (resolvedTracking) {
        const pkgStatus =
          nextStatus === OrderStatus.DELIVERED
            ? 'DELIVERED'
            : nextStatus === OrderStatus.SHIPPED
            ? 'IN_TRANSIT'
            : 'POSTED';

        if (existing!.packages && existing!.packages.length > 0) {
          const prevEvents = Array.isArray(existing!.packages[0].eventsJson)
            ? (existing!.packages[0].eventsJson as any[])
            : [];
          const nextEvents = [
            {
              timestamp: new Date().toISOString(),
              location: 'CD Principal SAGAS - São Paulo/SP',
              description: `Status atualizado para ${nextStatus} (${resolvedTracking})`,
              notifiedCustomer: false,
            },
            ...prevEvents,
          ];
          await tx.shipmentPackage.update({
            where: { id: existing!.packages[0].id },
            data: {
              trackingCode: resolvedTracking,
              carrierName,
              currentStatus: pkgStatus,
              eventsJson: nextEvents,
              ...(nextStatus === OrderStatus.DELIVERED ? { deliveredAt: new Date() } : {}),
            },
          });
        } else {
          await tx.shipmentPackage.create({
            data: {
              orderId: ord.id,
              carrierName,
              trackingCode: resolvedTracking,
              packageIndex: 1,
              currentStatus: pkgStatus,
              eventsJson: [
                {
                  timestamp: new Date().toISOString(),
                  location: 'CD Principal SAGAS - São Paulo/SP',
                  description: `Status atualizado para ${nextStatus} (${resolvedTracking})`,
                  notifiedCustomer: false,
                },
              ],
            },
          });
        }
      }

      await tx.auditLog.create({
        data: {
          tenantId: existing!.tenantId,
          actorUserId: (req as any).user?.id && (req as any).user.id !== 'internal-service' ? (req as any).user.id : null,
          entityName: 'Order',
          entityId: ord.id,
          action: 'ADMIN_ORDER_STATUS_UPDATE',
          beforeState: { status: prevStatus, trackingCode: existing!.trackingCode },
          afterState: { status: ord.status, trackingCode: ord.trackingCode },
        },
      });

      return ord;
    });

    // Estrutura preparada para Webhook / E-mail Transacional ao Cliente (Fase 2) — sem PII no log
    console.log(
      `[Customer Notification Webhook Ready] Pedido ${updated.orderNumber}: Status=${updated.status}, Rastreio=${updated.trackingCode || 'N/A'}`
    );

    return res.status(200).json({
      success: true,
      message: `Pedido ${updated.orderNumber} atualizado para ${updated.status}.`,
      data: {
        id: updated.id,
        orderNumber: updated.orderNumber,
        status: updated.status,
        trackingCode: updated.trackingCode,
        paidAt: updated.paidAt,
        labelPrintedAt: updated.labelPrintedAt,
        shippedAt: updated.shippedAt,
        deliveredAt: updated.deliveredAt,
      },
    });
  } catch (error: any) {
    if (error?.statusCode === 409 || error?.name === 'PaymentRequiredError') {
      return res.status(409).json({
        success: false,
        error: 'PaymentRequiredError',
        message:
          error.message ||
          'Pagamento não confirmado. Confirme o pagamento (PAID) antes de separar, imprimir etiqueta ou expedir o pedido.',
      });
    }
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

// ============================================================================
// 4. GET /api/admin/customers - Lista todos os clientes cadastrados
// ============================================================================
router.get('/customers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsedLimit = Number(req.query.limit ?? 100);
    const safeLimit = Number.isFinite(parsedLimit)
      ? Math.min(200, Math.max(1, Math.trunc(parsedLimit)))
      : 100;

    const customers = await prisma.customer.findMany({
      include: {
        _count: {
          select: { orders: true, addresses: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: safeLimit,
    });

    const formatted = customers.map((c) => ({
      id: c.id,
      fullName: c.fullName,
      email: c.email,
      phone: c.phone,
      ordersCount: c._count.orders || c.ordersCount,
      addressesCount: c._count.addresses,
      ltvTotal: Number(c.ltvTotal),
      lastPurchaseAt: c.lastPurchaseAt ? c.lastPurchaseAt.toISOString() : null,
      createdAt: c.createdAt.toISOString(),
    }));

    return res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// 5. GET /api/admin/reports - Relatório de vendas por período e produtos mais vendidos
// ============================================================================
router.get('/reports', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { days = '30' } = req.query;
    const daysNum = Math.max(1, Math.min(365, Number(days) || 30));
    const sinceDate = new Date(Date.now() - daysNum * 24 * 60 * 60 * 1000);

    const orders = await prisma.order.findMany({
      where: {
        createdAt: { gte: sinceDate },
        status: { not: OrderStatus.CANCELLED },
      },
      include: {
        items: {
          include: {
            variation: {
              include: {
                product: {
                  select: { id: true, title: true, masterSku: true, coverImageUrl: true },
                },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    // Agrupar vendas por dia
    const salesByDayMap: Record<
      string,
      {
        date: string;
        revenue: number;
        netRevenue: number;
        platformFees: number;
        cmv: number;
        orders: number;
        appSales: number;
        shopeeSales: number;
        mlSales: number;
        tiktokSales: number;
      }
    > = {};
    // Agrupar top produtos
    const productSalesMap: Record<
      string,
      {
        productId: string;
        title: string;
        masterSku: string;
        quantitySold: number;
        revenue: number;
        cmv: number;
      }
    > = {};

    for (const o of orders) {
      const dayKey = o.createdAt.toISOString().slice(0, 10);
      if (!salesByDayMap[dayKey]) {
        salesByDayMap[dayKey] = {
          date: dayKey,
          revenue: 0,
          netRevenue: 0,
          platformFees: 0,
          cmv: 0,
          orders: 0,
          appSales: 0,
          shopeeSales: 0,
          mlSales: 0,
          tiktokSales: 0,
        };
      }
      const gross = Number(o.grossTotal);
      const net = Number(o.netRevenue);
      const fees = Number(o.platformFeeTotal);

      salesByDayMap[dayKey].revenue += gross;
      salesByDayMap[dayKey].netRevenue += net;
      salesByDayMap[dayKey].platformFees += fees;
      salesByDayMap[dayKey].orders += 1;

      if (o.channel === 'SHOPEE') salesByDayMap[dayKey].shopeeSales += gross;
      else if (o.channel === 'MERCADO_LIVRE') salesByDayMap[dayKey].mlSales += gross;
      else if (o.channel === 'TIKTOK_SHOP') salesByDayMap[dayKey].tiktokSales += gross;
      else salesByDayMap[dayKey].appSales += gross;

      for (const it of o.items || []) {
        const itemCmv = Number(it.unitCostCmv || 0) * it.quantity;
        salesByDayMap[dayKey].cmv += itemCmv;

        const prod = it.variation?.product;
        if (!prod) continue;

        if (!productSalesMap[prod.id]) {
          productSalesMap[prod.id] = {
            productId: prod.id,
            title: prod.title,
            masterSku: prod.masterSku,
            quantitySold: 0,
            revenue: 0,
            cmv: 0,
          };
        }
        productSalesMap[prod.id].quantitySold += it.quantity;
        productSalesMap[prod.id].revenue += Number(it.unitPrice) * it.quantity;
        productSalesMap[prod.id].cmv += itemCmv;
      }
    }

    const salesByDay = Object.values(salesByDayMap);
    const topProducts = Object.values(productSalesMap)
      .map((p) => ({
        ...p,
        marginPct:
          p.revenue > 0 ? Math.round(((p.revenue - p.cmv) / p.revenue) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.quantitySold - a.quantitySold)
      .slice(0, 10);

    return res.status(200).json({
      success: true,
      data: {
        periodDays: daysNum,
        salesByDay,
        topProducts,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// 6. POST /api/admin/orders/:id/emit-nfe - Emissão NF-e real a partir de pedido Neon
// ============================================================================
router.post('/orders/:id/emit-nfe', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const overrideCustomerDoc =
      typeof req.body?.customerDoc === 'string' ? req.body.customerDoc : undefined;

    const result = await emitNFeForOrder({
      orderId: id,
      actorUserId: (req as any).user?.id,
      ipAddress:
        (req.headers['x-forwarded-for'] as string)?.split(',')[0] ||
        req.socket.remoteAddress ||
        '127.0.0.1',
      userAgent: req.headers['user-agent'] || 'erp-admin',
      overrideCustomerDoc,
    });

    return res.status(200).json({
      success: true,
      message: `NF-e nº ${result.nfeNumber} autorizada com sucesso pela SEFAZ.`,
      data: result,
    });
  } catch (error: any) {
    if (error?.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
      return res.status(error.statusCode).json({
        success: false,
        error: error.name || 'NFeError',
        message: error.message || 'Falha ao emitir NF-e.',
        ...(error.details ? { details: error.details } : {}),
      });
    }
    next(error);
  }
});

// ============================================================================
// 7. GET /api/admin/orders/:id/nfe.xml - Download do XML autorizado (nfeProc)
// ============================================================================
router.get('/orders/:id/nfe.xml', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Pedido não encontrado.',
      });
    }
    if (!order.nfeKey44 || !order.nfeXml) {
      return res.status(404).json({
        success: false,
        error: 'NFeXmlNotFound',
        message: 'XML da NF-e ainda não disponível para este pedido.',
      });
    }

    const chave = order.nfeKey44.trim();
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${chave}.xml"`);
    return res.status(200).send(order.nfeXml);
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// 8. GET /api/admin/orders/:id/nfe.pdf - Download/visualização do DANFE PDF
// ============================================================================
router.get('/orders/:id/nfe.pdf', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Pedido não encontrado.',
      });
    }

    const pdfBuffer = await getOrderDanfePdfBuffer(order);
    const chave = (order.nfeKey44 || order.orderNumber).trim();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${chave}-danfe.pdf"`);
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

// ============================================================================
// 9. GET /api/admin/orders/:id/label.zpl - Etiqueta única 100x150 em ZPL nativo
// ============================================================================
router.get('/orders/:id/label.zpl', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Pedido não encontrado.',
      });
    }

    const zoneAHeightDots = req.query.zoneAHeightDots
      ? Number(req.query.zoneAHeightDots)
      : undefined;
    const zpl = generateOrderLabelZpl(order, {
      zoneAHeightDots: Number.isFinite(zoneAHeightDots) ? zoneAHeightDots : undefined,
    });

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="etiqueta-100x150-${order.orderNumber}.zpl"`
    );
    return res.status(200).send(zpl);
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// 10. GET /api/admin/orders/:id/label.pdf - Etiqueta única 100x150 em PDF
// ============================================================================
router.get('/orders/:id/label.pdf', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const order = await findOrderByIdOrNumber(req.params.id);
    if (!order) {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Pedido não encontrado.',
      });
    }

    const zoneAHeightMm = req.query.zoneAHeightMm ? Number(req.query.zoneAHeightMm) : undefined;
    const pdfBuffer = await generateOrderLabelPdf(order, {
      zoneAHeightMm: Number.isFinite(zoneAHeightMm) ? zoneAHeightMm : undefined,
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="etiqueta-100x150-${order.orderNumber}.pdf"`
    );
    return res.status(200).send(pdfBuffer);
  } catch (error) {
    next(error);
  }
});

export default router;
