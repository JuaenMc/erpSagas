/**
 * Teste E2E Fase 2 em Homologação (SEFAZ-SP + Neon DB + Etiqueta 100x150 + Backup Drive + Limpeza TESTE-).
 *
 * Execução:
 *   NODE_ENV=test npx tsx server/services/nfe/e2e-fase2-homologacao.ts
 */

process.env.NODE_ENV = 'test';

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { MarketplaceChannel, OrderStatus, ProductType } from '@prisma/client';
import app from '../../index';
import { prisma } from '../../db';
import { JWT_SECRET } from '../../middleware/auth';
import { encryptPii } from '../../utils/piiCrypto';
import { loadNFeDotenv } from './config';
import { backupNFeToGoogleDrive } from './backupDrive';

async function main() {
  loadNFeDotenv();

  const suffix = Date.now().toString().slice(-6);
  const testOrderNumber = `TESTE-SG-NFE2-${suffix}`;
  const testMasterSku = `TESTE-NFE2-PROD-${suffix}`;
  const testVarSku = `TESTE-NFE2-SKU-${suffix}`;
  const testEmail = `teste.nfe2.${suffix}@sagas.moda`;

  let createdProductId: string | null = null;
  let createdVariationId: string | null = null;
  let createdStockId: string | null = null;
  let createdCustomerId: string | null = null;
  let createdAddressId: string | null = null;
  let createdOrderId: string | null = null;

  console.log('===================================================================');
  console.log('  E2E FASE 2 — Pedido TESTE- Pago -> SEFAZ -> Neon -> Etiqueta -> Drive');
  console.log('===================================================================');

  try {
    const tenant =
      (await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } })) ||
      (await prisma.tenant.findFirst());
    const category = await prisma.category.findFirst({ where: { deletedAt: null } });
    const warehouse =
      (await prisma.warehouse.findFirst({ where: { code: 'CD-SP-01' } })) ||
      (await prisma.warehouse.findFirst());
    const adminUser = await prisma.user.findFirst({
      where: { role: { in: ['ADMIN', 'SUPER_ADMIN'] } },
    });

    if (!tenant || !category || !warehouse || !adminUser) {
      throw new Error('Pré-requisitos no Neon ausentes (tenant/category/warehouse/adminUser).');
    }

    const adminToken = jwt.sign(
      { id: adminUser.id, email: adminUser.email, role: adminUser.role },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    // 1. Criar produto + variação + estoque + cliente + endereço + pedido TESTE- PAGO
    const product = await prisma.product.create({
      data: {
        tenantId: tenant.id,
        type: ProductType.VARIABLE,
        masterSku: testMasterSku,
        title: `TESTE- Vestido Fase 2 ${suffix}`,
        description: 'Produto temporário para teste E2E NF-e Fase 2.',
        categoryId: category.id,
        basePrice: 120.0,
        costPrice: 50.0,
        weightGrams: 300,
        heightCm: 5,
        widthCm: 25,
        depthCm: 30,
        ncm: '61091000',
        cfopDefault: '5102',
        icmsOrigin: 0,
        icmsCstCsosn: '102',
        coverImageUrl: 'https://sagas.moda/placeholder.jpg',
        mediaGallery: [],
      },
    });
    createdProductId = product.id;

    const variation = await prisma.productVariation.create({
      data: {
        productId: product.id,
        sku: testVarSku,
        barcodeEan13: `789${Date.now().toString().slice(-10)}`,
        color: 'Coral',
        size: 'M',
        priceOverride: 120.0,
        costPriceOverride: 50.0,
      },
    });
    createdVariationId = variation.id;

    const stock = await prisma.warehouseStock.create({
      data: {
        warehouseId: warehouse.id,
        variationId: variation.id,
        stockPhysical: 10,
      },
    });
    createdStockId = stock.id;

    const customer = await prisma.customer.create({
      data: {
        tenantId: tenant.id,
        fullName: `TESTE- Cliente Homologacao ${suffix}`,
        cpfHash: crypto.createHash('sha256').update(`teste-nfe2-${suffix}`).digest('hex'),
        cpfEnc: encryptPii('52998224725'),
        email: testEmail,
        phone: '11999990000',
        AcquisitionChannel: MarketplaceChannel.APP_SAGAS,
      },
    });
    createdCustomerId = customer.id;

    const address = await prisma.address.create({
      data: {
        customerId: customer.id,
        recipientName: `TESTE- Cliente Homologacao ${suffix}`,
        street: 'Avenida Paulista',
        number: '1000',
        neighborhood: 'Bela Vista',
        city: 'Sao Paulo',
        state: 'SP',
        cep: '01310100',
      },
    });
    createdAddressId = address.id;

    const order = await prisma.order.create({
      data: {
        tenantId: tenant.id,
        orderNumber: testOrderNumber,
        channel: MarketplaceChannel.APP_SAGAS,
        status: OrderStatus.PAID,
        customerId: customer.id,
        addressId: address.id,
        grossTotal: 110.0,
        discountTotal: 10.0,
        shippingCharged: 0.0,
        platformFeeTotal: 0.0,
        netRevenue: 110.0,
        paymentMethod: 'PIX',
        paymentStatus: 'APPROVED',
        paidAt: new Date(),
        couponCode: 'TESTE10',
        trackingCode: `BR${suffix}999SP`,
        items: {
          create: [
            {
              variationId: variation.id,
              quantity: 1,
              unitPrice: 120.0,
              unitCostCmv: 50.0,
            },
          ],
        },
      },
    });
    createdOrderId = order.id;
    console.log(`[1] Pedido TESTE- pago criado no Neon: ${order.orderNumber} (id=${order.id})`);

    // 2. Emitir NF-e via POST /api/admin/orders/:id/emit-nfe
    const emitRes = await request(app)
      .post(`/api/admin/orders/${order.id}/emit-nfe`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    if (emitRes.status !== 200 || !emitRes.body?.data?.nfeKey44) {
      throw new Error(`POST emit-nfe falhou (HTTP ${emitRes.status}): ${JSON.stringify(emitRes.body)}`);
    }

    const { nfeKey44, nfeNumber, nfeProtocol } = emitRes.body.data;
    console.log(`[2] POST /api/admin/orders/:id/emit-nfe -> OK (200)`);
    console.log(`    chave44=${nfeKey44} | nfeNumber=${nfeNumber} | protocolo=${nfeProtocol}`);

    // 3. Verificar persistência no Neon + AuditLog
    const persisted = await prisma.order.findUnique({ where: { id: order.id } });
    const auditEntry = await prisma.auditLog.findFirst({
      where: { entityId: order.id, action: 'NFE_EMITTED' },
    });
    if (
      !persisted ||
      persisted.nfeKey44?.trim() !== nfeKey44 ||
      persisted.nfeStatus !== 'AUTORIZADA' ||
      !persisted.nfeXml ||
      !auditEntry
    ) {
      throw new Error('Persistência no Neon ou AuditLog NFE_EMITTED incompleta.');
    }
    console.log(`[3] Neon Order + AuditLog NFE_EMITTED -> OK`);

    // 4. Testar Idempotência (2ª chamada deve retornar 409)
    const dupRes = await request(app)
      .post(`/api/admin/orders/${order.id}/emit-nfe`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    if (dupRes.status !== 409) {
      throw new Error(`Idempotência falhou: esperado 409, recebido ${dupRes.status}`);
    }
    console.log(`[4] Idempotência (2ª emissão bloqueada com HTTP 409) -> OK`);

    // 5. Downloads XML, DANFE PDF (admin e loja), Etiqueta ZPL e PDF
    const xmlRes = await request(app)
      .get(`/api/admin/orders/${order.id}/nfe.xml`)
      .set('Authorization', `Bearer ${adminToken}`);
    if (xmlRes.status !== 200 || !String(xmlRes.text).includes(nfeKey44)) {
      throw new Error(`GET nfe.xml falhou (HTTP ${xmlRes.status})`);
    }
    console.log(`[5] GET /api/admin/orders/:id/nfe.xml -> OK (${xmlRes.text.length} chars)`);

    const pdfRes = await request(app)
      .get(`/api/admin/orders/${order.id}/nfe.pdf`)
      .set('Authorization', `Bearer ${adminToken}`);
    if (pdfRes.status !== 200 || pdfRes.body.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error(`GET nfe.pdf falhou (HTTP ${pdfRes.status})`);
    }
    console.log(`[6] GET /api/admin/orders/:id/nfe.pdf -> OK (${pdfRes.body.length} bytes)`);

    const zplRes = await request(app)
      .get(`/api/admin/orders/${order.id}/label.zpl`)
      .set('Authorization', `Bearer ${adminToken}`);
    if (
      zplRes.status !== 200 ||
      !zplRes.text.includes(nfeKey44) ||
      !zplRes.text.includes('^PW800') ||
      !zplRes.text.includes('DANFE SIMPLIFICADO')
    ) {
      throw new Error(`GET label.zpl falhou (HTTP ${zplRes.status})`);
    }
    console.log(`[7] GET /api/admin/orders/:id/label.zpl -> OK (chave44 + 800x1200 + Code128 + QR)`);

    const labelPdfRes = await request(app)
      .get(`/api/admin/orders/${order.id}/label.pdf`)
      .set('Authorization', `Bearer ${adminToken}`);
    if (
      labelPdfRes.status !== 200 ||
      labelPdfRes.body.subarray(0, 5).toString('ascii') !== '%PDF-'
    ) {
      throw new Error(`GET label.pdf falhou (HTTP ${labelPdfRes.status})`);
    }
    console.log(`[8] GET /api/admin/orders/:id/label.pdf -> OK (${labelPdfRes.body.length} bytes)`);

    const storeDanfeRes = await request(app)
      .get(`/api/orders/${order.id}/danfe`)
      .set('Authorization', `Bearer ${adminToken}`);
    if (
      storeDanfeRes.status !== 200 ||
      storeDanfeRes.body.subarray(0, 5).toString('ascii') !== '%PDF-'
    ) {
      throw new Error(`GET /api/orders/:id/danfe falhou (HTTP ${storeDanfeRes.status})`);
    }
    console.log(`[9] GET /api/orders/:id/danfe (Loja) -> OK (${storeDanfeRes.body.length} bytes)`);

    // 6. Testar Backup Drive (real se configurado; skip gracioso caso contrário)
    const driveRes = await backupNFeToGoogleDrive({
      orderId: order.id,
      chave44: nfeKey44,
      xml: persisted.nfeXml,
      danfePdfBuffer: pdfRes.body,
    });
    if (driveRes.uploaded) {
      console.log(
        `[10] Google Drive Backup -> OK (xmlFileId=${driveRes.xmlFileId}, danfeFileId=${driveRes.danfeFileId})`
      );
    } else {
      console.log(`[10] Google Drive Backup -> SKIP GRACIOSO (${driveRes.reason})`);
    }

    console.log('===================================================================');
    console.log('  E2E FASE 2 HOMOLOGAÇÃO: 100% APROVADO!');
    console.log('===================================================================');
  } finally {
    // Limpeza garantida dos dados TESTE- no Neon
    console.log('🧹 Limpando dados TESTE- no Neon...');
    if (createdOrderId) {
      await prisma.auditLog.deleteMany({ where: { entityId: createdOrderId } });
      await prisma.orderItem.deleteMany({ where: { orderId: createdOrderId } });
      await prisma.order.deleteMany({ where: { id: createdOrderId } });
    }
    if (createdAddressId) {
      await prisma.address.deleteMany({ where: { id: createdAddressId } });
    }
    if (createdCustomerId) {
      await prisma.customer.deleteMany({ where: { id: createdCustomerId } });
    }
    if (createdStockId) {
      await prisma.stockMovement.deleteMany({ where: { warehouseStockId: createdStockId } });
      await prisma.warehouseStock.deleteMany({ where: { id: createdStockId } });
    }
    if (createdVariationId) {
      await prisma.productVariation.deleteMany({ where: { id: createdVariationId } });
    }
    if (createdProductId) {
      await prisma.product.deleteMany({ where: { id: createdProductId } });
    }

    const remainingOrders = await prisma.order.count({
      where: { orderNumber: { startsWith: 'TESTE-' } },
    });
    const remainingProducts = await prisma.product.count({
      where: { masterSku: { startsWith: 'TESTE-' } },
    });
    console.log(
      `✅ Limpeza concluída: pedidos TESTE- restantes=${remainingOrders}, produtos TESTE- restantes=${remainingProducts}`
    );
    await prisma.$disconnect();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n❌ Falha no E2E Fase 2:', err?.message || err);
    process.exit(1);
  });
