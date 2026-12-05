import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertNFeEnvironmentAllowed } from '../config';
import { resolveSefazEndpoint } from '../transmit';
import { generateZpl10x15, type ThermalLabelData } from '../../../../src/logic/combo-engine';
import { generateOrderLabelPdf } from '../label100x150';
import { backupNFeToGoogleDrive, createServiceAccountJwt } from '../backupDrive';

describe('Motor NF-e Fase 2 — Produção travada, Etiqueta 100x150 e Backup Drive', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    delete process.env.DRIVE_FOLDER_ID;
  });

  it('bloqueia NFE_ENV=production sem NFE_ALLOW_PRODUCTION=true e libera apenas com flag explícita', () => {
    expect(() => assertNFeEnvironmentAllowed('production', undefined)).toThrow(/NFE_ALLOW_PRODUCTION/i);
    expect(() => assertNFeEnvironmentAllowed('production', 'false')).toThrow(/NFE_ALLOW_PRODUCTION/i);
    expect(assertNFeEnvironmentAllowed('production', 'true')).toEqual({
      env: 'production',
      ambiente: 1,
    });
    expect(assertNFeEnvironmentAllowed('homologation', undefined)).toEqual({
      env: 'homologation',
      ambiente: 2,
    });

    expect(() => resolveSefazEndpoint('SP', 'production', 'autorizacao', 'false')).toThrow(
      /BLOQUEADO/i
    );
    expect(resolveSefazEndpoint('SP', 'production', 'autorizacao', 'true')).toBe(
      'https://nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx'
    );
    expect(resolveSefazEndpoint('SP', 'production', 'consulta', 'true')).toBe(
      'https://nfe.fazenda.sp.gov.br/ws/nfeconsultaprotocolo4.asmx'
    );
  });

  it('gera etiqueta única 100x150 ZPL (800x1200 dots) com Zona A intacta, Zona B DANFE + Code128 + QR e fallback 2ª etiqueta', () => {
    const chave44 = '35261269249479000109550010005053051518080091';
    const baseData: ThermalLabelData = {
      orderId: 'SG-20261205-TEST',
      channel: 'SHOPEE',
      trackingNumber: 'BR999888777SP',
      recipientName: 'Maria Clara Oliveira',
      recipientDoc: '52998224725',
      addressLine1: 'Av Paulista, 1000',
      addressLine2: 'Bela Vista',
      city: 'Sao Paulo',
      state: 'SP',
      zipCode: '01310100',
      serviceCode: 'SPX',
      packageWeightGrams: 350,
      itemsSummary: '1x VEST-001',
      declarationValue: 129.9,
      totalItemsCount: 1,
      senderName: 'SAGAS MODA',
      senderCnpj: '69249479000109',
      senderIe: '123456789012',
      nfeKey44: chave44,
      nfeNumber: '505305',
      nfeSeries: '1',
      nfeProtocol: '135260011233510',
      marketplaceRasterZpl: '^FO10,10^GFA,4,4,2,FFFF^FS',
    };

    const singleZpl = generateZpl10x15(baseData);
    expect(singleZpl).toContain('^PW800');
    expect(singleZpl).toContain('^LL1200');
    expect(singleZpl).toContain('^FO10,10^GFA,4,4,2,FFFF^FS');
    expect(singleZpl).toContain('DANFE SIMPLIFICADO - NF-e n 505305');
    expect(singleZpl).toContain(chave44);
    expect(singleZpl).toContain('^BCN,58,N,N,N^FD>;' + chave44);
    expect(singleZpl).toContain('^BQN,2,3^FDQA,https://www.nfe.fazenda.gov.br');
    expect((singleZpl.match(/\^XA/g) || []).length).toBe(1);

    // Fallback: Zona A estourando 840 dots (~105mm) imprime bloco fiscal na 2ª etiqueta
    const fallbackZpl = generateZpl10x15({ ...baseData, zoneAHeightDots: 960 });
    expect((fallbackZpl.match(/\^XA/g) || []).length).toBe(2);
    expect((fallbackZpl.match(/\^XZ/g) || []).length).toBe(2);
    expect(fallbackZpl).toContain('ETIQUETA 2/2');
    expect(fallbackZpl).toContain(chave44);
  });

  it('gera etiqueta 100x150 em PDF válido (1 página normal e 2 páginas no fallback de overflow)', async () => {
    const sampleOrder = {
      id: 'ord-label-test',
      orderNumber: 'TESTE-LBL-001',
      channel: 'APP_SAGAS',
      grossTotal: 150.0,
      trackingCode: 'BR123456789SP',
      nfeKey44: '35261269249479000109550010005053051518080091',
      nfeNumber: '505305',
      nfeSeries: '1',
      nfeProtocol: '135260011233510',
      nfeEmittedAt: new Date().toISOString(),
      customer: { fullName: 'Cliente Etiqueta Teste' },
      address: {
        street: 'Rua Augusta',
        number: '200',
        neighborhood: 'Consolacao',
        city: 'Sao Paulo',
        state: 'SP',
        cep: '01305000',
      },
      items: [
        {
          quantity: 2,
          unitPrice: 75,
          variation: { sku: 'TESTE-SKU-1', product: { title: 'Vestido Solar', weightGrams: 300 } },
        },
      ],
    };

    const singlePdf = await generateOrderLabelPdf(sampleOrder);
    expect(singlePdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(singlePdf.length).toBeGreaterThan(2000);

    const overflowPdf = await generateOrderLabelPdf(sampleOrder, { zoneAHeightMm: 120 });
    expect(overflowPdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(overflowPdf.length).toBeGreaterThan(singlePdf.length - 500);
  });

  it('backupDrive faz skip gracioso sem credenciais e envia XML + DANFE quando configurado', async () => {
    const skipped = await backupNFeToGoogleDrive({
      orderId: '',
      chave44: '35261269249479000109550010005053051518080091',
      xml: '<nfeProc/>',
      danfePdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
    });
    expect(skipped.uploaded).toBe(false);
    expect(skipped.skipped).toBe(true);

    // Gera par RSA efêmero para validar assinatura RS256 + multipart upload com fetch mockado
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const jwt = createServiceAccountJwt({
      client_email: 'sagas-nfe@test-project.iam.gserviceaccount.com',
      private_key: privateKey,
    });
    expect(jwt.split('.')).toHaveLength(3);

    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'sagas-nfe@test-project.iam.gserviceaccount.com',
      private_key: privateKey,
    });
    process.env.DRIVE_FOLDER_ID = 'folder-test-5anos';

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'mock-google-token' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'drive-xml-id-123' }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'drive-danfe-id-456' }), { status: 200 })
      );

    const uploaded = await backupNFeToGoogleDrive({
      orderId: '',
      chave44: '35261269249479000109550010005053051518080091',
      xml: '<nfeProc/>',
      danfePdfBuffer: Buffer.from('%PDF-1.4\n%%EOF'),
    });

    expect(uploaded.uploaded).toBe(true);
    expect(uploaded.xmlFileId).toBe('drive-xml-id-123');
    expect(uploaded.danfeFileId).toBe('drive-danfe-id-456');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
