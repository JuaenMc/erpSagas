import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as nfeAdapter from '../nfe';
import {
  assertHomologationOnly,
  resolveCfopAndDestino,
  resolveCsosn,
  type NFeRuntimeConfig,
} from '../config';
import { buildNFeDocument, gerarDanfePdfFromData } from '../engine';
import {
  buildAutorizacaoSoapEnvelope,
  parseRetConsSitNFe,
  parseRetEnviNFe,
  resolveSefazEndpoint,
} from '../transmit';
import type { EmitirNFePayload } from '../types';

function makeFakeConfig(overrides?: Partial<NFeRuntimeConfig>): NFeRuntimeConfig {
  return {
    env: 'homologation',
    ambiente: 2,
    pfxPath: '/tmp/cert-ficticio.pfx',
    pfxPassword: 'fake-password',
    icpCaChainPath: '/tmp/icp-brasil-chain.pem',
    emitente: {
      cnpj: '11222333000181',
      ie: '123456789012',
      razaoSocial: 'SAGAS MODA MEI TESTE',
      fantasia: 'SAGAS MODA',
      crt: 1,
      endereco: {
        logradouro: 'Rua das Flores',
        numero: '100',
        bairro: 'Centro',
        cidade: 'Sao Paulo',
        codigoMunicipio: 3550308,
        uf: 'SP',
        cep: '01001000',
      },
    },
    cUF: 35,
    ncmPadrao: '61091000',
    csosnPadrao: '102',
    seriePadrao: '1',
    outputDir: path.join(os.tmpdir(), 'sagas-nfe-unit-test'),
    ...overrides,
  };
}

function makeSamplePayload(destUf: string = 'SP'): EmitirNFePayload {
  return {
    numero: 1001,
    destinatario: {
      documento: '11222333000181',
      nome: 'Cliente Teste',
      indIEDest: 9,
      endereco: {
        logradouro: 'Av Paulista',
        numero: '500',
        bairro: 'Bela Vista',
        cidade: destUf === 'SP' ? 'Sao Paulo' : 'Rio de Janeiro',
        uf: destUf,
        cep: destUf === 'SP' ? '01310000' : '20040020',
      },
    },
    itens: [
      {
        codigo: 'VEST-001',
        descricao: 'Vestido Teste',
        quantidade: 1,
        valorUnitario: 100.0,
      },
    ],
    valorFrete: 0,
    pagamento: {
      meio: '17',
    },
  };
}

describe('Motor NF-e Fase 1 — Homologação e Adaptador Isolado', () => {
  const createdTempFiles: string[] = [];

  afterEach(() => {
    for (const file of createdTempFiles.splice(0)) {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    }
  });

  it('exporta exclusivamente as 4 funções do contrato estável em nfe.ts', () => {
    const runtimeExports = Object.keys(nfeAdapter).sort();
    expect(runtimeExports).toEqual([
      'cancelarNFe',
      'cartaCorrecao',
      'consultarNFe',
      'emitirNFe',
    ]);
  });

  it('bloqueia em runtime qualquer ambiente diferente de homologation', () => {
    expect(() => assertHomologationOnly('production')).toThrow(/BLOQUEADO/i);
    expect(() => assertHomologationOnly('prod')).toThrow(/BLOQUEADO/i);
    expect(() => assertHomologationOnly('')).toThrow(/BLOQUEADO/i);
    expect(() => assertHomologationOnly(undefined)).toThrow(/BLOQUEADO/i);
    expect(() => assertHomologationOnly('homologation')).not.toThrow();
  });

  it('calcula CFOP 5102 (dentro do estado) e 6102 (fora do estado) automaticamente pela UF destino', () => {
    expect(resolveCfopAndDestino('SP', 'SP')).toEqual({ cfop: 5102, idDest: 1 });
    expect(resolveCfopAndDestino('SP', 'RJ')).toEqual({ cfop: 6102, idDest: 2 });
    expect(resolveCfopAndDestino('mg', 'mg')).toEqual({ cfop: 5102, idDest: 1 });
    expect(resolveCfopAndDestino('MG', 'BA')).toEqual({ cfop: 6102, idDest: 2 });
  });

  it('valida CSOSN configurável (102 ou 103) e rejeita valores fora do escopo', () => {
    expect(resolveCsosn('102')).toBe('102');
    expect(resolveCsosn('103')).toBe('103');
    expect(resolveCsosn(undefined)).toBe('102');
    expect(() => resolveCsosn('500')).toThrow(/CSOSN inválido/i);
  });

  it('monta payload NF-e 4.00 com CRT=1, tpAmb=2, PIX (tPag=17), frete zero e CFOP automático', () => {
    const config = makeFakeConfig({ csosnPadrao: '103' });

    const docInterno = buildNFeDocument(makeSamplePayload('SP'), config);
    const nfeInterno = Array.isArray(docInterno.NFe) ? docInterno.NFe[0] : docInterno.NFe;
    expect(nfeInterno.infNFe.ide.tpAmb).toBe(2);
    expect(nfeInterno.infNFe.ide.idDest).toBe(1);
    expect(nfeInterno.infNFe.emit.CRT).toBe(1);
    expect(nfeInterno.infNFe.dest?.xNome).toBe(
      'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL'
    );
    const itemInterno = Array.isArray(nfeInterno.infNFe.det)
      ? nfeInterno.infNFe.det[0]
      : nfeInterno.infNFe.det;
    expect(itemInterno.prod.CFOP).toBe(5102);
    expect(itemInterno.prod.NCM).toBe('61091000');
    expect(itemInterno.prod.vProd).toBe('100.00');
    expect(itemInterno.imposto.ICMS?.ICMSSN102?.CSOSN).toBe(103);
    expect(nfeInterno.infNFe.total.ICMSTot.vFrete).toBe('0.00');
    expect(nfeInterno.infNFe.total.ICMSTot.vNF).toBe('100.00');
    const detPag = Array.isArray(nfeInterno.infNFe.pag.detPag)
      ? nfeInterno.infNFe.pag.detPag[0]
      : nfeInterno.infNFe.pag.detPag;
    expect(detPag.tPag).toBe('17');

    const docInterestadual = buildNFeDocument(makeSamplePayload('RJ'), config);
    const nfeInter = Array.isArray(docInterestadual.NFe)
      ? docInterestadual.NFe[0]
      : docInterestadual.NFe;
    expect(nfeInter.infNFe.ide.idDest).toBe(2);
    const itemInter = Array.isArray(nfeInter.infNFe.det)
      ? nfeInter.infNFe.det[0]
      : nfeInter.infNFe.det;
    expect(itemInter.prod.CFOP).toBe(6102);
  });

  it('gera DANFE PDF válido via @nfewizard/danfe com marca de homologação', async () => {
    const config = makeFakeConfig();
    const doc = buildNFeDocument(makeSamplePayload('SP'), config);
    const nfeSingle = Array.isArray(doc.NFe) ? doc.NFe[0] : doc.NFe;

    // Normaliza CNPJ para renderização direta no DANFE (como retornado após autorização)
    const emitNormalized = {
      ...nfeSingle.infNFe.emit,
      CNPJ: config.emitente.cnpj,
    };
    const destNormalized = {
      ...nfeSingle.infNFe.dest,
      CNPJ: config.emitente.cnpj,
    };

    const chaveFake44 = '35261211222333000181550010000010011472918361';
    const pdfPath = path.join(os.tmpdir(), `danfe-homolog-${Date.now()}.pdf`);
    createdTempFiles.push(pdfPath);

    const { pdfBuffer, danfePdfBase64 } = await gerarDanfePdfFromData({
      data: {
        NFe: {
          ...nfeSingle,
          infNFe: {
            ...nfeSingle.infNFe,
            emit: emitNormalized,
            dest: destNormalized,
          },
        },
        protNFe: {
          infProt: {
            tpAmb: 2,
            verAplic: 'SP_NFE_PL009_V4',
            chNFe: chaveFake44,
            dhRecbto: '2026-12-04T23:00:00-03:00',
            nProt: '135260000000001',
            digVal: 'test==',
            cStat: '100',
            xMotivo: 'Autorizado o uso da NF-e',
          },
        },
      },
      chave44: chaveFake44,
      outputPath: pdfPath,
    });

    expect(pdfBuffer.length).toBeGreaterThan(2000);
    expect(pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(danfePdfBase64.length).toBeGreaterThan(2000);
  });

  it('monta envelope SOAP 1.2 sem declaracao <?xml?> e resolve endpoint SP homologacao', () => {
    expect(resolveSefazEndpoint('SP', 'homologation', 'autorizacao')).toBe(
      'https://homologacao.nfe.fazenda.sp.gov.br/ws/nfeautorizacao4.asmx'
    );
    expect(() => resolveSefazEndpoint('SP', 'production', 'autorizacao')).toThrow(/BLOQUEADO/i);

    const envelope = buildAutorizacaoSoapEnvelope(
      '<?xml version="1.0" encoding="UTF-8"?><enviNFe versao="4.00"><idLote>1</idLote></enviNFe>'
    );
    expect(envelope).not.toContain('<?xml');
    expect(envelope).toContain('xmlns:soap12="http://www.w3.org/2003/05/soap-envelope"');
    expect(envelope).toContain(
      '<nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeAutorizacao4"><enviNFe'
    );
  });

  it('faz parse tolerante de retEnviNFe (cStat 104 + infProt 100) e retConsSitNFe', () => {
    const soapAutorizado = `<?xml version="1.0" encoding="utf-8"?>
      <soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
        <soap:Body>
          <nfeResultMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeAutorizacao4">
            <retEnviNFe versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe">
              <tpAmb>2</tpAmb>
              <verAplic>SP_NFE_PL009_V4</verAplic>
              <cStat>104</cStat>
              <xMotivo>Lote processado</xMotivo>
              <cUF>35</cUF>
              <dhRecbto>2026-12-05T01:50:00-03:00</dhRecbto>
              <protNFe versao="4.00">
                <infProt Id="ID135260000012345">
                  <tpAmb>2</tpAmb>
                  <verAplic>SP_NFE_PL009_V4</verAplic>
                  <chNFe>35261211222333000181550010000010011472918361</chNFe>
                  <dhRecbto>2026-12-05T01:50:01-03:00</dhRecbto>
                  <nProt>135260000012345</nProt>
                  <digVal>abc123==</digVal>
                  <cStat>100</cStat>
                  <xMotivo>Autorizado o uso da NF-e</xMotivo>
                </infProt>
              </protNFe>
            </retEnviNFe>
          </nfeResultMsg>
        </soap:Body>
      </soap:Envelope>`;

    const parsed = parseRetEnviNFe(soapAutorizado);
    expect(parsed.cStat).toBe('104');
    expect(parsed.xMotivo).toBe('Lote processado');
    expect(parsed.infProt?.cStat).toBe('100');
    expect(parsed.infProt?.chNFe).toBe('35261211222333000181550010000010011472918361');
    expect(parsed.infProt?.nProt).toBe('135260000012345');
    expect(parsed.infProt?.digVal).toBe('abc123==');

    const soapConsulta = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><nfeResultMsg><retConsSitNFe versao="4.00"><tpAmb>2</tpAmb><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo><chNFe>35261211222333000181550010000010011472918361</chNFe><protNFe versao="4.00"><infProt><nProt>135260000012345</nProt><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo><chNFe>35261211222333000181550010000010011472918361</chNFe></infProt></protNFe></retConsSitNFe></nfeResultMsg></soap:Body></soap:Envelope>`;
    const parsedCons = parseRetConsSitNFe(soapConsulta);
    expect(parsedCons.cStat).toBe('100');
    expect(parsedCons.infProt?.nProt).toBe('135260000012345');
  });
});
