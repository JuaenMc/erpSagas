import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MarketplaceChannel, OrderStatus } from '@prisma/client';
import prisma from '../../../db';
import adminRouter, { computeFiscalSummary, getStartOfToday } from '../../../routes/admin';
import { generateOrderLabelPdf, generateOrderLabelZpl } from '../label100x150';

const API_KEY = process.env.ERP_INTERNAL_API_KEY || 'test-only-erp-internal-key-for-vitest';

function buildAdminTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  app.use((err: any, _req: any, res: any, _next: any) => {
    const status = err?.statusCode || 500;
    res.status(status).json({
      success: false,
      error: err?.name || 'InternalError',
      message: err?.message || 'Erro interno no teste.',
    });
  });
  return app;
}

describe('ERP Operação — Confirmação manual PIX, Painel Fiscal (Neon) e Etiqueta 100x150 TESTE-', () => {
  const app = buildAdminTestApp();
  const runSuffix = `${String(Date.now()).slice(-6)}${Math.floor(100 + Math.random() * 900)}`;

  let tenantId = '';
  let warehouseId = '';
  let createdCategoryId: string | null = null;
  let fixtureProductId: string | null = null;
  let fixtureVariationId: string | null = null;
  let fixtureStockId: string | null = null;
  let fixtureCustomerId: string | null = null;
  let fixtureAddressId: string | null = null;
  const createdOrderIds: string[] = [];

  beforeAll(async () => {
    const tenant =
      (await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } })) ||
      (await prisma.tenant.findFirst());
    if (!tenant) {
      throw new Error('Nenhum tenant encontrado no Neon para teste ERP Operação.');
    }
    tenantId = tenant.id;

    const warehouse =
      (await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } })) ||
      (await prisma.warehouse.findFirst());
    if (!warehouse) {
      throw new Error('Nenhum depósito encontrado no Neon para teste ERP Operação.');
    }
    warehouseId = warehouse.id;

    let category = await prisma.category.findFirst({
      where: { tenantId, deletedAt: null },
    });
    if (!category) {
      category = await prisma.category.create({
        data: {
          tenantId,
          name: `TESTE-Categoria-${runSuffix}`,
          slug: `teste-cat-${runSuffix}`,
        },
      });
      createdCategoryId = category.id;
    }

    const product = await prisma.product.create({
      data: {
        tenantId,
        masterSku: `TESTE-OPS-${runSuffix}`,
        title: `TESTE-Vestido Operacao ${runSuffix}`,
        description: 'Fixture temporária TESTE- para validação de PIX, NF-e e etiquetas',
        categoryId: category.id,
        basePrice: 120.0,
        costPrice: 45.0,
        weightGrams: 320,
        heightCm: 4,
        widthCm: 22,
        depthCm: 28,
        ncm: '61044200',
        aiVisualTags: ['teste'],
        coverImageUrl: '',
        mediaGallery: [],
      },
    });
    fixtureProductId = product.id;

    const eanDigits = `${Date.now()}${Math.floor(Math.random() * 1000)}`.slice(-10).padStart(10, '0');
    const variation = await prisma.productVariation.create({
      data: {
        productId: product.id,
        sku: `TESTE-OPS-${runSuffix}-M`,
        barcodeEan13: `789${eanDigits}`,
        color: 'Coral',
        size: 'M',
      },
    });
    fixtureVariationId = variation.id;

    const stock = await prisma.warehouseStock.create({
      data: {
        warehouseId,
        variationId: variation.id,
        stockPhysical: 10,
        stockReservedOrder: 4,
        stockReservedPromo: 0,
      },
    });
    fixtureStockId = stock.id;

    const cpfHash = crypto.createHash('sha256').update(`TESTE-CPF-${runSuffix}`).digest('hex');
    const customer = await prisma.customer.create({
      data: {
        tenantId,
        fullName: `TESTE-Cliente PIX ${runSuffix}`,
        cpfHash,
        cpfEnc: '52998224725',
        email: `teste-erp-ops-${runSuffix}@sagas.test`,
        phone: '11999990000',
      },
    });
    fixtureCustomerId = customer.id;

    const address = await prisma.address.create({
      data: {
        customerId: customer.id,
        recipientName: `TESTE-Cliente PIX ${runSuffix}`,
        street: 'Rua Augusta',
        number: '100',
        neighborhood: 'Consolacao',
        city: 'Sao Paulo',
        state: 'SP',
        cep: '01305000',
      },
    });
    fixtureAddressId = address.id;
  });

  afterAll(async () => {
    if (createdOrderIds.length > 0) {
      await prisma.stockMovement.deleteMany({
        where: { referenceDocument: { in: createdOrderIds } },
      });
      await prisma.auditLog.deleteMany({
        where: { entityId: { in: createdOrderIds } },
      });
      await prisma.shipmentPackage.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.orderItem.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }
    if (fixtureAddressId) {
      await prisma.address.deleteMany({ where: { id: fixtureAddressId } });
    }
    if (fixtureCustomerId) {
      await prisma.customer.deleteMany({ where: { id: fixtureCustomerId } });
    }
    if (fixtureStockId) {
      await prisma.stockMovement.deleteMany({ where: { warehouseStockId: fixtureStockId } });
      await prisma.warehouseStock.deleteMany({ where: { id: fixtureStockId } });
    }
    if (fixtureVariationId) {
      await prisma.productVariation.deleteMany({ where: { id: fixtureVariationId } });
    }
    if (fixtureProductId) {
      await prisma.product.deleteMany({ where: { id: fixtureProductId } });
    }
    if (createdCategoryId) {
      await prisma.category.deleteMany({ where: { id: createdCategoryId } });
    }
  });

  async function createTestOrder(params: {
    prefix: string;
    status?: OrderStatus;
    paymentStatus?: string;
    paidAt?: Date | null;
    quantity?: number;
    nfeKey44?: string | null;
    nfeNumber?: string | null;
    nfeStatus?: string | null;
    nfeError?: string | null;
    nfeEmittedAt?: Date | null;
  }) {
    const qty = params.quantity ?? 1;
    const order = await prisma.order.create({
      data: {
        tenantId,
        orderNumber: `${params.prefix}-${runSuffix.slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
        channel: MarketplaceChannel.APP_SAGAS,
        status: params.status ?? OrderStatus.PENDING_PAYMENT,
        customerId: fixtureCustomerId!,
        addressId: fixtureAddressId!,
        grossTotal: 120 * qty,
        discountTotal: 0,
        shippingCharged: 15,
        platformFeeTotal: 0,
        netRevenue: 120 * qty,
        paymentMethod: 'PIX',
        paymentStatus: params.paymentStatus ?? 'PENDING',
        paidAt: params.paidAt ?? null,
        nfeKey44: params.nfeKey44 ?? null,
        nfeNumber: params.nfeNumber ?? null,
        nfeSeries: params.nfeKey44 ? '1' : null,
        nfeStatus: params.nfeStatus ?? null,
        nfeError: params.nfeError ?? null,
        nfeEmittedAt: params.nfeEmittedAt ?? null,
        items: {
          create: [
            {
              variationId: fixtureVariationId!,
              quantity: qty,
              unitPrice: 120,
              unitCostCmv: 45,
            },
          ],
        },
      },
    });
    createdOrderIds.push(order.id);
    return order;
  }

  it('POST /api/admin/orders/:id/confirm-pix baixa estoque atomicamente, grava paymentReference no AuditLog e é idempotente', async () => {
    const order = await createTestOrder({
      prefix: 'TESTE-PIX',
      status: OrderStatus.PENDING_PAYMENT,
      paymentStatus: 'PENDING',
      quantity: 2,
    });

    const pixRef = `E2E-TESTE-PIX-${runSuffix}`;
    const res1 = await request(app)
      .post(`/api/admin/orders/${order.id}/confirm-pix`)
      .set('X-ERP-API-KEY', API_KEY)
      .send({ paymentReference: pixRef });

    expect(res1.status).toBe(200);
    expect(res1.body.success).toBe(true);
    expect(res1.body.idempotent).toBe(false);
    expect(res1.body.data.status).toBe('PAID');
    expect(res1.body.data.paymentStatus).toBe('APPROVED');
    expect(res1.body.data.paidAt).toBeTruthy();
    expect(res1.body.data.paymentReference).toBe(pixRef);

    // Verifica estoque baixado (10 -> 8 físico, 4 -> 2 reservado)
    const stockAfterFirst = await prisma.warehouseStock.findUnique({
      where: { id: fixtureStockId! },
    });
    expect(Number(stockAfterFirst?.stockPhysical)).toBe(8);
    expect(Number(stockAfterFirst?.stockReservedOrder)).toBe(2);

    // Verifica AuditLog gravando paymentReference em afterState
    const auditLogs = await prisma.auditLog.findMany({
      where: { entityId: order.id, action: 'ADMIN_ORDER_PIX_CONFIRM' },
    });
    expect(auditLogs).toHaveLength(1);
    const afterState = auditLogs[0].afterState as Record<string, any>;
    expect(afterState.status).toBe('PAID');
    expect(afterState.paymentStatus).toBe('APPROVED');
    expect(afterState.paymentReference).toBe(pixRef);

    // Segunda chamada idempotente: não pode baixar estoque de novo nem duplicar SALE_OUT
    const res2 = await request(app)
      .post(`/api/admin/orders/${order.id}/confirm-pix`)
      .set('X-ERP-API-KEY', API_KEY)
      .send({ paymentReference: pixRef });

    expect(res2.status).toBe(200);
    expect(res2.body.success).toBe(true);
    expect(res2.body.idempotent).toBe(true);
    expect(res2.body.data.status).toBe('PAID');

    const stockAfterSecond = await prisma.warehouseStock.findUnique({
      where: { id: fixtureStockId! },
    });
    expect(Number(stockAfterSecond?.stockPhysical)).toBe(8);
    expect(Number(stockAfterSecond?.stockReservedOrder)).toBe(2);

    const saleOutMovements = await prisma.stockMovement.findMany({
      where: { referenceDocument: order.id, type: 'SALE_OUT' },
    });
    expect(saleOutMovements).toHaveLength(1);
    expect(saleOutMovements[0].quantity).toBe(-2);

    // Pós-PAID: gera etiqueta única 100x150 em ZPL e PDF via rotas admin reais com pedido TESTE-
    const zplRes = await request(app)
      .get(`/api/admin/orders/${order.id}/label.zpl`)
      .set('X-ERP-API-KEY', API_KEY);
    expect(zplRes.status).toBe(200);
    expect(zplRes.text).toContain('^XA');
    expect(zplRes.text).toContain('^PW800');
    expect(zplRes.text).toContain('^LL1200');
    expect(zplRes.text).toContain(order.orderNumber);
    expect(zplRes.text).toContain('^XZ');

    const pdfRes = await request(app)
      .get(`/api/admin/orders/${order.id}/label.pdf`)
      .set('X-ERP-API-KEY', API_KEY)
      .buffer(true);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers['content-type']).toContain('application/pdf');
    expect(Buffer.isBuffer(pdfRes.body)).toBe(true);
    expect(pdfRes.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfRes.body.length).toBeGreaterThan(1500);
  });

  it('PUT /api/admin/orders/:id/status aceita paymentReference opcional sem quebrar contrato existente e rejeita confirm-pix em pedido CANCELLED', async () => {
    const orderPut = await createTestOrder({
      prefix: 'TESTE-PUT',
      status: OrderStatus.PENDING_PAYMENT,
      paymentStatus: 'PENDING',
      quantity: 2,
    });

    const refPut = `E2E-TESTE-PUT-${runSuffix}`;
    const resPut = await request(app)
      .put(`/api/admin/orders/${orderPut.id}/status`)
      .set('X-ERP-API-KEY', API_KEY)
      .send({ status: 'PAID', paymentReference: refPut });

    expect(resPut.status).toBe(200);
    expect(resPut.body.success).toBe(true);
    expect(resPut.body.data.id).toBe(orderPut.id);
    expect(resPut.body.data.orderNumber).toBe(orderPut.orderNumber);
    expect(resPut.body.data.status).toBe('PAID');
    expect(resPut.body.data.paymentStatus).toBe('APPROVED');
    expect(resPut.body.data.paymentReference).toBe(refPut);
    expect(resPut.body.data.paidAt).toBeTruthy();

    const auditPut = await prisma.auditLog.findFirst({
      where: { entityId: orderPut.id, action: 'ADMIN_ORDER_STATUS_UPDATE' },
      orderBy: { createdAt: 'desc' },
    });
    expect((auditPut?.afterState as any)?.paymentReference).toBe(refPut);

    const cancelledOrder = await createTestOrder({
      prefix: 'TESTE-CANC',
      status: OrderStatus.CANCELLED,
      paymentStatus: 'CANCELLED',
      quantity: 1,
    });

    const resCancelled = await request(app)
      .post(`/api/admin/orders/${cancelledOrder.id}/confirm-pix`)
      .set('X-ERP-API-KEY', API_KEY)
      .send({ paymentReference: 'E2E-INVALID' });

    expect(resCancelled.status).toBe(400);
    expect(resCancelled.body.success).toBe(false);
  });

  it('computeFiscalSummary e GET /api/admin/stats calculam nfeToday, nfePending, nfeRejected e nfeAuthorizedTotal em tempo real no Neon', async () => {
    // 1. Teste unitário determinístico com Prisma count mockado
    const refDate = new Date('2026-12-05T15:30:00.000Z');
    const mockCount = vi
      .fn()
      .mockResolvedValueOnce(3) // nfeToday
      .mockResolvedValueOnce(5) // nfePending
      .mockResolvedValueOnce(1) // nfeRejected
      .mockResolvedValueOnce(42); // nfeAuthorizedTotal

    const unitSummary = await computeFiscalSummary(
      { order: { count: mockCount } as any },
      refDate
    );
    expect(unitSummary).toEqual({
      nfeToday: 3,
      nfePending: 5,
      nfeRejected: 1,
      nfeAuthorizedTotal: 42,
    });
    expect(mockCount).toHaveBeenCalledTimes(4);
    expect(mockCount.mock.calls[0][0].where.nfeEmittedAt.gte).toEqual(getStartOfToday(refDate));

    // 2. Teste real no Neon via GET /api/admin/stats (medindo delta exato dos registros TESTE-)
    const beforeStatsRes = await request(app)
      .get('/api/admin/stats')
      .set('X-ERP-API-KEY', API_KEY);
    expect(beforeStatsRes.status).toBe(200);
    expect(beforeStatsRes.body.success).toBe(true);
    const beforeFiscal = beforeStatsRes.body.data.fiscalSummary;
    expect(beforeFiscal).toBeDefined();

    const chave44 = '35261269249479000109550010005099991518080091';
    await createTestOrder({
      prefix: 'TESTE-FISCAL-TODAY',
      status: OrderStatus.PAID,
      paymentStatus: 'APPROVED',
      paidAt: new Date(),
      nfeKey44: chave44,
      nfeNumber: '509999',
      nfeStatus: 'AUTORIZADA',
      nfeEmittedAt: new Date(),
    });
    await createTestOrder({
      prefix: 'TESTE-FISCAL-PEND',
      status: OrderStatus.PAID,
      paymentStatus: 'APPROVED',
      paidAt: new Date(),
      nfeKey44: null,
      nfeStatus: null,
    });
    await createTestOrder({
      prefix: 'TESTE-FISCAL-REJ',
      status: OrderStatus.PAID,
      paymentStatus: 'APPROVED',
      paidAt: new Date(),
      nfeKey44: null,
      nfeStatus: 'REJEITADA',
      nfeError: 'TESTE Rejeicao simulada',
    });

    const afterStatsRes = await request(app)
      .get('/api/admin/stats')
      .set('X-ERP-API-KEY', API_KEY);
    expect(afterStatsRes.status).toBe(200);
    expect(afterStatsRes.body.success).toBe(true);
    // Campos existentes preservados
    expect(typeof afterStatsRes.body.data.totalRevenue).toBe('number');
    expect(typeof afterStatsRes.body.data.totalOrdersCount).toBe('number');
    expect(afterStatsRes.body.data.channelBreakdown).toBeDefined();

    const afterFiscal = afterStatsRes.body.data.fiscalSummary;
    expect(afterFiscal.nfeToday).toBe(beforeFiscal.nfeToday + 1);
    expect(afterFiscal.nfePending).toBe(beforeFiscal.nfePending + 1);
    expect(afterFiscal.nfeRejected).toBe(beforeFiscal.nfeRejected + 1);
    expect(afterFiscal.nfeAuthorizedTotal).toBe(beforeFiscal.nfeAuthorizedTotal + 1);
  });

  it('gera etiqueta 100x150 ZPL e PDF com dados TESTE- contendo DANFE Simplificado (Chave 44 + Code128 + QR)', async () => {
    const chave44 = '35261269249479000109550010005088881518080091';
    const orderTeste = {
      id: `teste-lbl-${runSuffix}`,
      orderNumber: `TESTE-ETQ-${runSuffix}`,
      channel: 'APP_SAGAS',
      grossTotal: 240.0,
      trackingCode: 'BR000111222SP',
      nfeKey44: chave44,
      nfeNumber: '508888',
      nfeSeries: '1',
      nfeProtocol: '135260099988877',
      nfeEmittedAt: new Date().toISOString(),
      customer: { fullName: 'TESTE Cliente Etiqueta 100x150' },
      address: {
        street: 'Av Paulista',
        number: '1500',
        neighborhood: 'Bela Vista',
        city: 'Sao Paulo',
        state: 'SP',
        cep: '01310200',
      },
      items: [
        {
          quantity: 2,
          unitPrice: 120,
          variation: {
            sku: `TESTE-SKU-${runSuffix}`,
            product: { title: 'TESTE Vestido Solar', weightGrams: 300 },
          },
        },
      ],
    };

    const zpl = generateOrderLabelZpl(orderTeste);
    expect(zpl).toContain('^PW800');
    expect(zpl).toContain('^LL1200');
    expect(zpl).toContain(orderTeste.orderNumber);
    expect(zpl).toContain(chave44);
    expect(zpl).toContain('^BCN,58,N,N,N^FD>;' + chave44);
    expect(zpl).toContain('^BQN,2,3^FDQA,https://www.nfe.fazenda.gov.br');

    const pdf = await generateOrderLabelPdf(orderTeste);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(2000);
  });
});
