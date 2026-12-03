import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { MercadoPagoConfig, Preference, Payment } from 'mercadopago';
import { prisma } from '../db';
import { OrderStatus, StockMovementType } from '@prisma/client';
import { optionalAuth, AuthRequest, verifyGuestOrderToken } from '../middleware/auth';

const router = Router();

function getClient(): MercadoPagoConfig | null {
  const token = process.env.MERCADOPAGO_ACCESS_TOKEN;
  return token ? new MercadoPagoConfig({ accessToken: token.trim(), options: { timeout: 10000 } }) : null;
}

async function findOwnedOrder(req: AuthRequest, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { customer: true, items: { include: { variation: { include: { product: true } } } } },
  });
  if (!order) return null;
  const guest = verifyGuestOrderToken(req);
  const owner = req.user?.id
    ? order.userId === req.user.id || order.customer.email?.toLowerCase() === req.user.email.toLowerCase()
    : guest?.orderId === order.id || guest?.orderNumber === order.orderNumber;
  return owner ? order : null;
}

router.post('/create-preference', optionalAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { orderId } = req.body || {};
    if (typeof orderId !== 'string') return res.status(400).json({ success: false, error: 'ValidationError', message: 'orderId é obrigatório.' });
    const order = await findOwnedOrder(req, orderId);
    if (!order) return res.status(403).json({ success: false, error: 'Forbidden', message: 'Pedido não encontrado ou não pertence ao solicitante.' });
    if (order.status !== OrderStatus.PENDING_PAYMENT) return res.status(409).json({ success: false, error: 'InvalidStatusError', message: 'Pedido não está aguardando pagamento.' });

    const client = getClient();
    if (!client) return res.status(400).json({ success: false, error: 'MissingToken', message: 'Gateway de pagamento não configurado.' });
    const baseUrl = process.env.APP_PUBLIC_URL || 'https://sagas.moda';
    const preference = new Preference(client);
    const response = await preference.create({
      body: {
        items: [
          {
            id: order.orderNumber,
            title: `Pedido ${order.orderNumber} (${order.items.length} ${order.items.length === 1 ? 'item' : 'itens'})`,
            quantity: 1,
            unit_price: Number(Number(order.grossTotal).toFixed(2)),
            currency_id: 'BRL',
            picture_url: order.items[0]?.variation?.product?.coverImageUrl || undefined,
          },
        ],
        external_reference: order.orderNumber,
        notification_url: `${process.env.API_PUBLIC_URL || baseUrl}/api/payment/webhook`,
        back_urls: {
          success: `${baseUrl}/?status=approved&order=${order.orderNumber}`,
          pending: `${baseUrl}/?status=pending&order=${order.orderNumber}`,
          failure: `${baseUrl}/?status=failure&order=${order.orderNumber}`,
        },
        auto_return: 'approved',
      },
    });
    return res.status(200).json({ success: true, id: response.id, init_point: response.init_point, sandbox_init_point: response.sandbox_init_point });
  } catch {
    return res.status(500).json({ success: false, error: 'PreferenceCreationError', message: 'Falha ao criar preferência de pagamento.' });
  }
});

router.post('/create-pix', optionalAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { orderId } = req.body || {};
    if (typeof orderId !== 'string') return res.status(400).json({ success: false, error: 'ValidationError', message: 'orderId é obrigatório.' });
    const order = await findOwnedOrder(req, orderId);
    if (!order) return res.status(403).json({ success: false, error: 'Forbidden', message: 'Pedido não encontrado ou não pertence ao solicitante.' });
    if (order.status !== OrderStatus.PENDING_PAYMENT) return res.status(409).json({ success: false, error: 'InvalidStatusError', message: 'Pedido não está aguardando pagamento.' });

    const client = getClient();
    if (!client) return res.status(400).json({ success: false, error: 'MissingToken', message: 'Gateway de pagamento não configurado.' });
    const payment = new Payment(client);
    const baseUrl = process.env.API_PUBLIC_URL || process.env.APP_PUBLIC_URL || 'https://sagas.moda';
    const response = await payment.create({
      body: {
        transaction_amount: Number(Number(order.grossTotal).toFixed(2)),
        description: `Pedido ${order.orderNumber} - SAGAS.MODA`,
        payment_method_id: 'pix',
        external_reference: order.orderNumber,
        notification_url: `${baseUrl}/api/payment/webhook`,
        payer: {
          email: order.customer.email || 'cliente@sagas.moda',
          first_name: order.customer.fullName?.split(' ')[0] || 'Cliente',
          last_name: order.customer.fullName?.split(' ').slice(1).join(' ') || 'SAGAS',
        },
      },
    });
    const transactionData = response.point_of_interaction?.transaction_data;
    return res.status(200).json({
      success: true,
      paymentId: response.id,
      status: response.status,
      statusDetail: response.status_detail,
      qrCode: transactionData?.qr_code || '',
      qrCodeBase64: transactionData?.qr_code_base64 || '',
      ticketUrl: transactionData?.ticket_url || '',
    });
  } catch {
    return res.status(500).json({ success: false, error: 'PixCreationError', message: 'Falha ao gerar Pix.' });
  }
});

function validWebhookSignature(req: Request, body: any): boolean {
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (!secret) return false;
  const signature = String(req.headers['x-signature'] || '');
  const requestId = String(req.headers['x-request-id'] || '');
  if (!requestId) return false;
  const parts = Object.fromEntries(signature.split(',').map((part) => {
    const index = part.indexOf('=');
    return index >= 0 ? [part.slice(0, index).trim(), part.slice(index + 1).trim()] : ['', ''];
  }));
  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1 || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const dataId = String(body?.data?.id || req.query['data.id'] || req.query.id || '');
  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(v1, 'utf8');
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}

router.post('/webhook', async (req: Request, res: Response) => {
  if (req.body?.mockApproved) return res.status(401).json({ success: false, error: 'InvalidWebhook', message: 'Webhook inválido.' });
  if (!validWebhookSignature(req, req.body)) return res.status(401).json({ success: false, error: 'InvalidWebhook', message: 'Assinatura inválida.' });

  try {
    const paymentId = req.body?.data?.id || req.query['data.id'] || req.query.id;
    if (!paymentId) return res.status(200).send('OK');
    const client = getClient();
    if (!client) return res.status(401).json({ success: false, error: 'InvalidWebhook', message: 'Gateway não configurado.' });
    const paymentData = await new Payment(client).get({ id: String(paymentId) });
    if (paymentData.currency_id && paymentData.currency_id !== 'BRL') return res.status(200).send('OK');

    const order = await prisma.order.findFirst({
      where: { OR: [{ id: String(paymentData.external_reference) }, { orderNumber: String(paymentData.external_reference) }] },
      include: { items: true },
    });
    if (!order) return res.status(200).send('OK');

    const mpStatus = String(paymentData.status || '').toLowerCase();
    if (mpStatus === 'approved') {
      if (Math.abs(Number(paymentData.transaction_amount) - Number(order.grossTotal)) > 0.01) {
        return res.status(401).json({ success: false, error: 'InvalidAmount', message: 'Valor do pagamento diverge do pedido.' });
      }
      await processApprovedPayment(order.id, String(paymentId));
    } else if (mpStatus === 'rejected' || mpStatus === 'cancelled') {
      await processRejectedPayment(order.id, String(paymentId), mpStatus === 'rejected' ? 'REJECTED' : 'CANCELLED');
    } else if (mpStatus === 'refunded' || mpStatus === 'charged_back') {
      await processRefundedPayment(order.id, String(paymentId));
    }
    return res.status(200).send('OK');
  } catch {
    return res.status(200).send('OK');
  }
});

async function processApprovedPayment(orderId: string, externalPaymentId: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order || order.status !== OrderStatus.PENDING_PAYMENT) return;
    const warehouse = await tx.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await tx.warehouse.findFirst();
    if (!warehouse) return;

    for (const item of order.items) {
      const stockRows: any[] = await tx.$queryRaw`
        SELECT id, "stockPhysical", "stockReservedOrder"
        FROM "WarehouseStock"
        WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${item.variationId}
        FOR UPDATE
      `;
      if (!stockRows.length) continue;
      const stock = stockRows[0];
      const physical = Math.max(0, Number(stock.stockPhysical) - item.quantity);
      const reserved = Math.max(0, Number(stock.stockReservedOrder) - item.quantity);
      await tx.warehouseStock.update({
        where: { id: stock.id },
        data: { stockPhysical: physical, stockReservedOrder: reserved },
      });
      await tx.stockMovement.create({
        data: {
          warehouseStockId: stock.id,
          type: StockMovementType.SALE_OUT,
          quantity: -item.quantity,
          balanceAfter: physical,
          referenceDocument: order.id,
          notes: `Baixa via webhook Mercado Pago ${externalPaymentId}`,
        },
      });
    }
    await tx.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.PAID, paymentStatus: 'APPROVED', paymentId: externalPaymentId, paidAt: new Date() },
    });
    await tx.customer.update({
      where: { id: order.customerId },
      data: {
        ordersCount: { increment: 1 },
        ltvTotal: { increment: order.grossTotal },
        lastPurchaseAt: new Date(),
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: order.tenantId,
        entityName: 'Order',
        entityId: order.id,
        action: 'PAYMENT_WEBHOOK_APPROVED',
        beforeState: { status: OrderStatus.PENDING_PAYMENT },
        afterState: { status: OrderStatus.PAID, paymentStatus: 'APPROVED', externalPaymentId },
      },
    });
  });
}

async function processRejectedPayment(orderId: string, externalPaymentId: string, paymentStatus: 'REJECTED' | 'CANCELLED') {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order || order.status !== OrderStatus.PENDING_PAYMENT) return;
    const warehouse = await tx.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await tx.warehouse.findFirst();

    if (warehouse) {
      for (const item of order.items) {
        const stockRows: any[] = await tx.$queryRaw`
          SELECT id, "stockPhysical", "stockReservedOrder"
          FROM "WarehouseStock"
          WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${item.variationId}
          FOR UPDATE
        `;
        if (!stockRows.length) continue;
        const stock = stockRows[0];
        const reserved = Math.max(0, Number(stock.stockReservedOrder) - item.quantity);
        await tx.warehouseStock.update({
          where: { id: stock.id },
          data: { stockReservedOrder: reserved },
        });
        await tx.stockMovement.create({
          data: {
            warehouseStockId: stock.id,
            type: StockMovementType.RESERVE_RELEASE,
            quantity: item.quantity,
            balanceAfter: Number(stock.stockPhysical),
            referenceDocument: order.id,
            notes: `Liberação de reserva via webhook Mercado Pago (${paymentStatus}: ${externalPaymentId})`,
          },
        });
      }
    }

    await tx.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.CANCELLED, paymentStatus, paymentId: externalPaymentId, cancelledAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        tenantId: order.tenantId,
        entityName: 'Order',
        entityId: order.id,
        action: 'PAYMENT_WEBHOOK_REJECTED',
        beforeState: { status: OrderStatus.PENDING_PAYMENT },
        afterState: { status: OrderStatus.CANCELLED, paymentStatus, externalPaymentId },
      },
    });
  });
}

async function processRefundedPayment(orderId: string, externalPaymentId: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
    const paidStatuses: OrderStatus[] = [
      OrderStatus.PAID,
      OrderStatus.PICKING,
      OrderStatus.CHECKED,
      OrderStatus.PACKED,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
      OrderStatus.DELIVERED,
    ];
    if (!order || !paidStatuses.includes(order.status)) return;
    const warehouse = await tx.warehouse.findFirst({ where: { code: 'CD-SP-01' } }) || await tx.warehouse.findFirst();

    if (warehouse) {
      for (const item of order.items) {
        const stockRows: any[] = await tx.$queryRaw`
          SELECT id, "stockPhysical", "stockReservedOrder"
          FROM "WarehouseStock"
          WHERE "warehouseId" = ${warehouse.id} AND "variationId" = ${item.variationId}
          FOR UPDATE
        `;
        if (!stockRows.length) continue;
        const stock = stockRows[0];
        const physical = Number(stock.stockPhysical) + item.quantity;
        await tx.warehouseStock.update({
          where: { id: stock.id },
          data: { stockPhysical: physical },
        });
        await tx.stockMovement.create({
          data: {
            warehouseStockId: stock.id,
            type: StockMovementType.RETURN_IN_QA,
            quantity: item.quantity,
            balanceAfter: physical,
            referenceDocument: order.id,
            notes: `Estorno de estoque via webhook Mercado Pago (REFUNDED: ${externalPaymentId})`,
          },
        });
      }
    }

    const currentCustomer = await tx.customer.findUnique({
      where: { id: order.customerId },
      select: { ordersCount: true, ltvTotal: true },
    });
    if (currentCustomer) {
      await tx.customer.update({
        where: { id: order.customerId },
        data: {
          ordersCount: Math.max(0, Number(currentCustomer.ordersCount || 0) - 1),
          ltvTotal: Math.max(0, Number(currentCustomer.ltvTotal || 0) - Number(order.grossTotal || 0)),
        },
      });
    }

    await tx.order.update({
      where: { id: order.id },
      data: { status: OrderStatus.CANCELLED, paymentStatus: 'REFUNDED', paymentId: externalPaymentId, cancelledAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        tenantId: order.tenantId,
        entityName: 'Order',
        entityId: order.id,
        action: 'PAYMENT_WEBHOOK_REFUNDED',
        beforeState: { status: order.status },
        afterState: { status: OrderStatus.CANCELLED, paymentStatus: 'REFUNDED', externalPaymentId },
      },
    });
  });
}

export default router;
