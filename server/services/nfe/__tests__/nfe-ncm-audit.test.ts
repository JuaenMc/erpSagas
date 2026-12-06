import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  auditIcpBrasilChain,
  auditProductFiscalRecord,
  PRODUCT_CREATE_FALLBACK_NCM,
} from '../../../scripts/audit-catalog-ncm';

describe('Auditoria Fiscal de Catálogo (NCM / CSOSN / Origem) e Cadeia ICP-Brasil', () => {
  it('aprova produto com NCM válido de 8 dígitos (não-fallback), origem 0, CSOSN 102, preço e estoque positivos', () => {
    const result = auditProductFiscalRecord({
      masterSku: 'VEST-LINHO-001',
      title: 'Vestido Midi Linho Solar',
      ncm: '62044200',
      icmsOrigin: 0,
      icmsCstCsosn: '102',
      basePrice: 189.9,
      variations: [
        { sku: 'VEST-LINHO-001-P', stockPhysical: 8 },
        { sku: 'VEST-LINHO-001-M', stockPhysical: 12 },
      ],
    });

    expect(result.status).toBe('OK');
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.ncm).toBe('62044200');
    expect(result.totalStock).toBe(20);
  });

  it('reporta erro para NCM inválido (< 8 dígitos ou vazio)', () => {
    const shortNcm = auditProductFiscalRecord({
      masterSku: 'BLUSA-002',
      title: 'Blusa Viscose Coral',
      ncm: '6104',
      icmsOrigin: 0,
      icmsCstCsosn: '102',
      basePrice: 89.9,
      variations: [{ sku: 'BLUSA-002-U', stockPhysical: 5 }],
    });

    expect(shortNcm.status).toBe('ERROR');
    expect(shortNcm.errors.map((e) => e.code)).toContain('NCM_INVALID');

    const emptyNcm = auditProductFiscalRecord({
      masterSku: 'BLUSA-003',
      title: 'Blusa Algodão',
      ncm: '',
      icmsOrigin: 0,
      icmsCstCsosn: '103',
      basePrice: 79.9,
      variations: [{ sku: 'BLUSA-003-U', stockPhysical: 3 }],
    });

    expect(emptyNcm.status).toBe('ERROR');
    expect(emptyNcm.errors.map((e) => e.code)).toContain('NCM_INVALID');
  });

  it('emite alerta para NCM fallback genérico (61044200 ou NFE_NCM_PADRAO) e produto de teste/placeholder', () => {
    const fallbackProd = auditProductFiscalRecord(
      {
        masterSku: 'SAG-PROD-611',
        title: 'to+',
        ncm: PRODUCT_CREATE_FALLBACK_NCM,
        icmsOrigin: 0,
        icmsCstCsosn: '102',
        basePrice: 120,
        variations: [{ sku: 'SAG-PROD-611-P', stockPhysical: 4 }],
      },
      { defaultNcm: '61091000' }
    );

    expect(fallbackProd.status).toBe('WARNING');
    expect(fallbackProd.errors).toHaveLength(0);
    expect(fallbackProd.warnings.map((w) => w.code)).toContain('NCM_FALLBACK');
    expect(fallbackProd.warnings.map((w) => w.code)).toContain(
      'TEST_OR_PLACEHOLDER_PRODUCT'
    );

    const envDefaultProd = auditProductFiscalRecord(
      {
        masterSku: 'CAM-BASICA-01',
        title: 'Camiseta Básica Algodão',
        ncm: '61091000',
        icmsOrigin: 0,
        icmsCstCsosn: '102',
        basePrice: 69.9,
        variations: [{ sku: 'CAM-BASICA-01-M', stockPhysical: 10 }],
      },
      { defaultNcm: '61091000' }
    );

    expect(envDefaultProd.status).toBe('WARNING');
    expect(envDefaultProd.warnings.map((w) => w.code)).toContain('NCM_FALLBACK');
  });

  it('reporta erro para CSOSN inválido, origem fora de 0..8 e preço <= 0', () => {
    const invalidFiscal = auditProductFiscalRecord({
      masterSku: 'CALCA-005',
      title: 'Calça Alfaiataria',
      ncm: '62046200',
      icmsOrigin: 99,
      icmsCstCsosn: '500',
      basePrice: 0,
      variations: [{ sku: 'CALCA-005-M', stockPhysical: 0 }],
    });

    expect(invalidFiscal.status).toBe('ERROR');
    const errorCodes = invalidFiscal.errors.map((e) => e.code);
    expect(errorCodes).toContain('CSOSN_INVALID');
    expect(errorCodes).toContain('ICMS_ORIGIN_INVALID');
    expect(errorCodes).toContain('PRICE_INVALID');
    expect(invalidFiscal.warnings.map((w) => w.code)).toContain('ZERO_STOCK');
  });

  it('valida integridade, presença das raízes v5/v10 e validade futura de certs/icp-brasil-chain.pem', () => {
    const chainPath = path.resolve(process.cwd(), 'certs', 'icp-brasil-chain.pem');
    const chainAudit = auditIcpBrasilChain(chainPath);

    expect(chainAudit.ok).toBe(true);
    expect(chainAudit.exists).toBe(true);
    expect(chainAudit.certCount).toBeGreaterThanOrEqual(10);
    expect(chainAudit.rootCount).toBeGreaterThanOrEqual(2);
    expect(chainAudit.hasRootV5).toBe(true);
    expect(chainAudit.hasRootV10).toBe(true);
    expect(chainAudit.expiredCount).toBe(0);
    expect(chainAudit.earliestValidTo).toBeTruthy();
    expect(chainAudit.daysUntilEarliestExpiry).toBeGreaterThan(0);

    const missingAudit = auditIcpBrasilChain(
      path.resolve(process.cwd(), 'certs', 'inexistente-chain.pem')
    );
    expect(missingAudit.ok).toBe(false);
    expect(missingAudit.exists).toBe(false);
    expect(missingAudit.errors.length).toBeGreaterThan(0);
  });
});
