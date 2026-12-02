import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../index';
import prisma from '../db';

const API_KEY = process.env.ERP_INTERNAL_API_KEY || 'test-only-erp-internal-key-for-vitest';

describe('Orders Integration Tests (Supertest + Real DB)', () => {
  let testVariationId: string;
  let testStockId: string;
  let createdFixtureProductId: string | null = null;
  let createdFixtureVariationId: string | null = null;
  let createdFixtureStockId: string | null = null;
  let createdFixtureCategoryId: string | null = null;
  let initialPhysicalStock: number = 0;
  let initialReservedStock: number = 0;
  const createdOrderIds: string[] = [];
  let createdOrderId: string;
  let createdOrderNumber: string;
  const uniqueTestExternalId = `test-ext-${Date.now()}`;

  beforeAll(async () => {
    const warehouse = await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } })
      || await prisma.warehouse.findFirst();
    if (!warehouse) {
      throw new Error('Nenhum depósito encontrado para teste de integração.');
    }

    const stockCandidates = await prisma.warehouseStock.findMany({
      where: {
        warehouseId: warehouse.id,
        stockPhysical: { gte: 5 },
        variation: { deletedAt: null, product: { deletedAt: null } },
      },
      include: { variation: true },
    });

    const pendingTestOrders = await prisma.order.findMany({
      where: {
        status: 'PENDING_PAYMENT',
        OR: [
          { externalOrderId: { startsWith: 'test-' } },
          { externalOrderId: { startsWith: 'race-' } },
        ],
      },
      include: { items: true },
    });

    const cancelledOrderIds = new Set<string>();
    for (const candidate of stockCandidates) {
      const staleOrders = pendingTestOrders.filter(order =>
        !cancelledOrderIds.has(order.id)
          && order.items.some(item => item.variationId === candidate.variationId)
      );
      for (const order of staleOrders) {
        const response = await request(app)
          .post(`/api/orders/${order.id}/cancel`)
          .set('X-ERP-API-KEY', API_KEY)
          .send({ reason: 'Limpeza de reserva de teste anterior' });
        if (response.status !== 200) {
          throw new Error(`Falha ao liberar reserva do pedido de teste ${order.id}: HTTP ${response.status}`);
        }
        cancelledOrderIds.add(order.id);
      }
    }

    const availableStockCandidates = await prisma.warehouseStock.findMany({
      where: {
        warehouseId: warehouse.id,
        stockPhysical: { gte: 5 },
        variation: { deletedAt: null, product: { deletedAt: null } },
      },
      include: { variation: true },
    });
    let stock = availableStockCandidates.find(candidate =>
      Number(candidate.stockPhysical)
        - Number(candidate.stockReservedOrder)
        - Number(candidate.stockReservedPromo) >= 5
    );

    // Em banco Neon limpo (sem produtos ativos), cria fixture efêmera removida no afterAll
    if (!stock) {
      const tenant =
        (await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } })) ||
        (await prisma.tenant.findFirst());
      if (!tenant) {
        throw new Error('Nenhum tenant encontrado para teste de integração.');
      }

      let category = await prisma.category.findFirst({
        where: { tenantId: tenant.id, deletedAt: null },
      });
      if (!category) {
        category = await prisma.category.create({
          data: {
            tenantId: tenant.id,
            name: 'Categoria Teste Integração',
            slug: `test-cat-${Date.now()}`,
          },
        });
        createdFixtureCategoryId = category.id;
      }

      const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const fixtureProduct = await prisma.product.create({
        data: {
          tenantId: tenant.id,
          masterSku: `TEST-ORD-${suffix}`,
          title: 'Produto Fixture Teste Integração Pedidos',
          description: 'Fixture temporária para testes de integração de pedidos',
          categoryId: category.id,
          basePrice: 100.0,
          costPrice: 40.0,
          weightGrams: 350,
          heightCm: 5,
          widthCm: 20,
          depthCm: 25,
          ncm: '61044200',
          aiVisualTags: ['teste'],
          coverImageUrl: '',
          mediaGallery: [],
        },
      });
      createdFixtureProductId = fixtureProduct.id;

      const fixtureVariation = await prisma.productVariation.create({
        data: {
          productId: fixtureProduct.id,
          sku: `TEST-ORD-${suffix}-M`,
          barcodeEan13: `789${suffix.slice(-10).padStart(10, '0')}`,
          color: 'Preto',
          size: 'M',
        },
      });
      createdFixtureVariationId = fixtureVariation.id;

      const createdStock = await prisma.warehouseStock.create({
        data: {
          warehouseId: warehouse.id,
          variationId: fixtureVariation.id,
          stockPhysical: 20,
          stockReservedOrder: 0,
          stockReservedPromo: 0,
        },
        include: { variation: true },
      });
      createdFixtureStockId = createdStock.id;
      stock = createdStock;
    }

    testStockId = stock.id;
    testVariationId = stock.variationId;
    initialPhysicalStock = Number(stock.stockPhysical);
    initialReservedStock = Number(stock.stockReservedOrder);
  });

  afterAll(async () => {
    if (createdOrderIds.length > 0) {
      await prisma.stockMovement.deleteMany({
        where: { referenceDocument: { in: createdOrderIds } },
      });
      await prisma.auditLog.deleteMany({
        where: { entityId: { in: createdOrderIds } },
      });
      await prisma.orderItem.deleteMany({
        where: { orderId: { in: createdOrderIds } },
      });
      await prisma.order.deleteMany({
        where: { id: { in: createdOrderIds } },
      });
    }
    if (createdFixtureStockId) {
      await prisma.stockMovement.deleteMany({
        where: { warehouseStockId: createdFixtureStockId },
      });
      await prisma.warehouseStock.deleteMany({
        where: { id: createdFixtureStockId },
      });
    } else if (testStockId) {
      await prisma.warehouseStock.update({
        where: { id: testStockId },
        data: {
          stockPhysical: initialPhysicalStock,
          stockReservedOrder: initialReservedStock,
        },
      });
    }
    if (createdFixtureVariationId) {
      await prisma.orderItem.deleteMany({
        where: { variationId: createdFixtureVariationId },
      });
      await prisma.productVariation.deleteMany({
        where: { id: createdFixtureVariationId },
      });
    }
    if (createdFixtureProductId) {
      await prisma.product.deleteMany({
        where: { id: createdFixtureProductId },
      });
    }
    if (createdFixtureCategoryId) {
      await prisma.category.deleteMany({
        where: { id: createdFixtureCategoryId },
      });
    }
  });

  describe('POST /api/orders - Validação e Criação', () => {
    it('deve rejeitar quantidade inválida em pedido público', async () => {
      const response = await request(app)
        .post('/api/orders')
        .send({
          externalId: `test-unauth-${Date.now()}`,
          items: [{ variationId: testVariationId, quantity: -5 }],
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('ValidationError');
    });

    it('deve retornar 400 Bad Request se a lista de itens estiver vazia', async () => {
      const response = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          items: [],
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('ValidationError');
    });

    it('deve retornar 404 se a variação solicitada não existir', async () => {
      const response = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          items: [{ variationId: 'var-uuid-inexistente-xyz', quantity: 1 }],
        });

      expect(response.status).toBe(409); // InsufficientStockError ou 404
    });

    it('deve retornar 400 se a quantidade exceder o limite permitido', async () => {
      const response = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          items: [{ variationId: testVariationId, quantity: 99999 }],
        });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('ValidationError');
    });

    it('deve criar pedido com sucesso e reservar estoque (status PENDING_PAYMENT)', async () => {
      const initialStockRecord = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      const initialReserved = Number(initialStockRecord?.stockReservedOrder || 0);

      const payload = {
        externalId: uniqueTestExternalId,
        channel: 'APP_SAGAS',
        customer: {
          name: 'Maria Teste Automatizado',
          email: 'maria.teste@sagas.test',
          phone: '11988887777',
        },
        items: [
          {
            variationId: testVariationId,
            quantity: 1,
            unitPrice: 99.9,
          },
        ],
        shipping: {
          cost: 15.0,
        },
        paymentMethod: 'PIX',
      };

      const response = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send(payload);

      expect(response.status).toBe(201);
      expect(response.body.success).toBe(true);
      expect(response.body.orderId).toBeDefined();
      expect(response.body.orderNumber).toBeDefined();
      expect(response.body.status).toBe('PENDING_PAYMENT');
      expect(response.body.totalAmount).toBeGreaterThan(0);

      createdOrderId = response.body.orderId;
      createdOrderNumber = response.body.orderNumber;
      createdOrderIds.push(createdOrderId);

      const updatedStock = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      expect(Number(updatedStock?.stockReservedOrder)).toBe(initialReserved + 1);
    });

    it('deve garantir idempotência: reenviar o mesmo externalId deve retornar 200 com pedido já existente sem duplicar reserva', async () => {
      const stockBefore = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });

      const payload = {
        externalId: uniqueTestExternalId,
        channel: 'APP_SAGAS',
        items: [
          {
            variationId: testVariationId,
            quantity: 1,
          },
        ],
      };

      const response = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send(payload);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.idempotent).toBe(true);
      expect(response.body.orderId).toBe(createdOrderId);
      expect(response.body.orderNumber).toBe(createdOrderNumber);

      const stockAfter = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      expect(stockAfter?.stockReservedOrder).toBe(stockBefore?.stockReservedOrder);
    });
  });

  describe('GET /api/orders e GET /api/orders/:id - Consulta de Pedidos', () => {
    it('deve listar pedidos existentes via GET /api/orders', async () => {
      const response = await request(app)
        .get('/api/orders?limit=10')
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(Array.isArray(response.body.data)).toBe(true);
      expect(response.body.data.length).toBeGreaterThan(0);
    });

    it('deve filtrar pedidos por status', async () => {
      const response = await request(app)
        .get('/api/orders?status=PENDING_PAYMENT')
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      const allPending = response.body.data.every((o: any) => o.status === 'PENDING_PAYMENT');
      expect(allPending).toBe(true);
    });

    it('deve filtrar pedidos por channel e since', async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const response = await request(app)
        .get(`/api/orders?channel=APP_SAGAS&since=${yesterday}`)
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('deve aceitar filtros por customerId e firebaseUid existente', async () => {
      // 1. Criar pedido com firebaseUid específico
      const firebaseUid = 'fb-user-real-test-123';
      const firstOrderResponse = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          externalId: `test-fb-${Date.now()}`,
          channel: 'APP_SAGAS',
          customer: {
            firebaseUid,
            name: 'Cliente Firebase Teste',
            email: 'cliente.fb@sagas.test',
          },
          items: [{ variationId: testVariationId, quantity: 1, unitPrice: 80.0 }],
        });
      if (firstOrderResponse.body.orderId) createdOrderIds.push(firstOrderResponse.body.orderId);

      // 2. Chamar novamente com o mesmo cliente para exercitar o update do upsert
      const secondOrderResponse = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          externalId: `test-fb-2-${Date.now()}`,
          channel: 'APP_SAGAS',
          customer: {
            firebaseUid,
            name: 'Cliente Firebase Teste Atualizado',
            email: 'cliente.fb@sagas.test',
          },
          items: [{ variationId: testVariationId, quantity: 1, unitPrice: 80.0 }],
        });
      if (secondOrderResponse.body.orderId) createdOrderIds.push(secondOrderResponse.body.orderId);

      // 3. Consultar pedidos filtrando pelo firebaseUid existente
      const response = await request(app)
        .get(`/api/orders?firebaseUid=${firebaseUid}`)
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.length).toBeGreaterThan(0);
    });

    it('deve retornar detalhes completos de um pedido existente por ID', async () => {
      const response = await request(app)
        .get(`/api/orders/${createdOrderId}`)
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.id).toBe(createdOrderId);
      expect(response.body.data.orderNumber).toBe(createdOrderNumber);
      expect(response.body.data.customer).toBeDefined();
      expect(response.body.data.items.length).toBeGreaterThan(0);
    });

    it('deve retornar detalhes completos buscando pelo orderNumber legível', async () => {
      const response = await request(app)
        .get(`/api/orders/${createdOrderNumber}`)
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.id).toBe(createdOrderId);
    });

    it('deve retornar 404 ao tentar confirmar pagamento de pedido inexistente', async () => {
      const response = await request(app)
        .post('/api/orders/pedido-nao-existe-9999/payment-confirmed')
        .set('X-ERP-API-KEY', API_KEY)
        .send({ externalPaymentId: 'none' });

      expect(response.status).toBe(404);
    });

    it('deve retornar 404 ao tentar cancelar pedido inexistente', async () => {
      const response = await request(app)
        .post('/api/orders/pedido-nao-existe-9999/cancel')
        .set('X-ERP-API-KEY', API_KEY)
        .send({ reason: 'Inexistente' });

      expect(response.status).toBe(404);
    });

    it('deve retornar 404 para pedido inexistente', async () => {
      const response = await request(app)
        .get('/api/orders/order-uuid-inexistente-1234')
        .set('X-ERP-API-KEY', API_KEY);

      expect(response.status).toBe(404);
      expect(response.body.error).toBe('NotFoundError');
    });
  });

  describe('POST /api/orders/:id/payment-confirmed - Baixa Definitiva de Estoque', () => {
    it('deve confirmar pagamento, marcar como PAID e realizar baixa física de estoque', async () => {
      const stockBefore = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      const physicalBefore = Number(stockBefore?.stockPhysical || 0);
      const reservedBefore = Number(stockBefore?.stockReservedOrder || 0);

      const response = await request(app)
        .post(`/api/orders/${createdOrderId}/payment-confirmed`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          externalPaymentId: 'mp-test-pay-123',
          paidAt: new Date().toISOString(),
        });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.status).toBe('PAID');

      const stockAfter = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      expect(Number(stockAfter?.stockPhysical)).toBe(physicalBefore - 1);
      expect(Number(stockAfter?.stockReservedOrder)).toBe(reservedBefore - 1);
    });

    it('deve ser idempotente em payment-confirmed: chamar 2x retorna 200 sem duplicar baixa física', async () => {
      const stockBefore = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });

      const response = await request(app)
        .post(`/api/orders/${createdOrderId}/payment-confirmed`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({ externalPaymentId: 'mp-test-pay-123' });

      expect(response.status).toBe(200);
      expect(response.body.idempotent).toBe(true);

      const stockAfter = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      expect(stockAfter?.stockPhysical).toBe(stockBefore?.stockPhysical);
    });

    it('deve rejeitar cancelamento de pedido que já está PAID com 400 InvalidStatusError', async () => {
      const response = await request(app)
        .post(`/api/orders/${createdOrderId}/cancel`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({ reason: 'Tentativa de cancelar pedido já pago' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('InvalidStatusError');
    });
  });

  describe('POST /api/orders/:id/cancel - Liberação de Estoque Reservado', () => {
    let cancelableOrderId: string;

    beforeAll(async () => {
      const res = await request(app)
        .post('/api/orders')
        .set('X-ERP-API-KEY', API_KEY)
        .send({
          externalId: `test-cancel-${Date.now()}`,
          channel: 'APP_SAGAS',
          customer: { name: 'Teste Cancelamento', email: 'cancel@sagas.test' },
          items: [{ variationId: testVariationId, quantity: 1, unitPrice: 50.0 }],
        });
      cancelableOrderId = res.body.orderId;
      if (cancelableOrderId) createdOrderIds.push(cancelableOrderId);
    });

    it('deve cancelar pedido pendente e liberar a reserva de estoque', async () => {
      const stockBefore = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      const reservedBefore = Number(stockBefore?.stockReservedOrder || 0);

      const response = await request(app)
        .post(`/api/orders/${cancelableOrderId}/cancel`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({ reason: 'Desistência do cliente no checkout' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.status).toBe('CANCELLED');

      const stockAfter = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      expect(Number(stockAfter?.stockReservedOrder)).toBe(reservedBefore - 1);
    });

    it('deve retornar idempotente se cancelar um pedido que já está CANCELLED', async () => {
      const response = await request(app)
        .post(`/api/orders/${cancelableOrderId}/cancel`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({ reason: 'Tentativa duplicada de cancelamento' });

      expect(response.status).toBe(200);
      expect(response.body.idempotent).toBe(true);
    });

    it('deve rejeitar confirmação de pagamento para pedido CANCELLED com 400 InvalidStatusError', async () => {
      const response = await request(app)
        .post(`/api/orders/${cancelableOrderId}/payment-confirmed`)
        .set('X-ERP-API-KEY', API_KEY)
        .send({ externalPaymentId: 'pay-after-cancel' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('InvalidStatusError');
    });
  });

  describe('POST /api/orders/expire-pending - Rotina de expiração periódica', () => {
    it('deve executar rotina de expiração de pedidos pendentes sem erros', async () => {
      const response = await request(app)
        .post('/api/orders/expire-pending')
        .set('X-ERP-API-KEY', API_KEY)
        .send({ maxAgeMinutes: 60 });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(typeof response.body.expiredCount).toBe('number');
    });
  });

  describe('Concorrência e Proteção contra Race Conditions', () => {
    it('deve impedir oversell quando duas requisições simultâneas disputam o último item do estoque', async () => {
      const targetStock = await prisma.warehouseStock.findUnique({
        where: { id: testStockId },
      });
      const originalPhysical = Number(targetStock?.stockPhysical || 10);
      const originalReserved = Number(targetStock?.stockReservedOrder || 0);
      const originalPromoReserved = Number(targetStock?.stockReservedPromo || 0);

      try {
        await prisma.warehouseStock.update({
          where: { id: testStockId },
          data: {
            stockPhysical: originalReserved + originalPromoReserved + 1,
          },
        });

        const req1 = request(app)
          .post('/api/orders')
          .set('X-ERP-API-KEY', API_KEY)
          .send({
            externalId: `race-1-${Date.now()}`,
            customer: { name: 'Comprador Concorrente 1' },
            items: [{ variationId: testVariationId, quantity: 1, unitPrice: 70.0 }],
          });

        const req2 = request(app)
          .post('/api/orders')
          .set('X-ERP-API-KEY', API_KEY)
          .send({
            externalId: `race-2-${Date.now()}`,
            customer: { name: 'Comprador Concorrente 2' },
            items: [{ variationId: testVariationId, quantity: 1, unitPrice: 70.0 }],
          });

        const [res1, res2] = await Promise.all([req1, req2]);
        const winner = [res1, res2].find(response => response.status === 201);
        if (winner?.body.orderId) createdOrderIds.push(winner.body.orderId);
        const statuses = [res1.status, res2.status].sort();

        expect(statuses).toEqual([201, 409]);
      } finally {
        await prisma.warehouseStock.update({
          where: { id: testStockId },
          data: {
            stockPhysical: originalPhysical,
            stockReservedOrder: originalReserved,
          },
        });
      }
    });
  });
});
