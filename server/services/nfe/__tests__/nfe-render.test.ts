import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupDecodedPfxTempFile,
  loadNFeConfig,
  resolvePfxPathFromEnv,
} from '../config';
import app from '../../../index';
import { prisma } from '../../../db';

const ENV_KEYS = [
  'NFE_ENV',
  'NFE_ALLOW_PRODUCTION',
  'NFE_PFX_BASE64',
  'NFE_PFX_PATH',
  'NFE_PASSWORD',
  'NFE_CNPJ',
  'NFE_IE',
  'NFE_RAZAO_SOCIAL',
  'NFE_FANTASIA',
  'NFE_ENDERECO_LOGRADOURO',
  'NFE_ENDERECO_NUMERO',
  'NFE_ENDERECO_BAIRRO',
  'NFE_ENDERECO_CIDADE',
  'NFE_ENDERECO_CMUN',
  'NFE_ENDERECO_UF',
  'NFE_ENDERECO_CEP',
  'NFE_NCM_PADRAO',
  'NFE_CSOSN',
  'NFE_CRT',
  'NFE_SERIE',
  'GOOGLE_SERVICE_ACCOUNT_JSON',
  'DRIVE_FOLDER_ID',
  'PIX_MODE',
  'MERCADOPAGO_ACCESS_TOKEN',
] as const;

describe('Deploy Render — NFE_PFX_BASE64 e GET /api/health', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const tempFilesToClean: string[] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    cleanupDecodedPfxTempFile();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDecodedPfxTempFile();
    for (const f of tempFilesToClean.splice(0)) {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
      }
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  describe('Suporte a NFE_PFX_BASE64 em config.ts', () => {
    it('decodifica NFE_PFX_BASE64 em os.tmpdir() com permissão 0o600 e reaproveita o arquivo', () => {
      const fakePfxBytes = Buffer.from('FAKE-PKCS12-CERT-CONTENT-FOR-TEST-001', 'utf8');
      const fakeBase64 = fakePfxBytes.toString('base64');
      process.env.NFE_PFX_BASE64 = fakeBase64;
      process.env.NFE_PFX_PATH = '/caminho/inexistente/nao-deve-ser-usado.pfx';

      const writeSpy = vi.spyOn(fs, 'writeFileSync');
      const chmodSpy = vi.spyOn(fs, 'chmodSync');

      const firstPath = resolvePfxPathFromEnv();
      expect(path.dirname(firstPath)).toBe(os.tmpdir());
      expect(fs.existsSync(firstPath)).toBe(true);
      expect(fs.readFileSync(firstPath).equals(fakePfxBytes)).toBe(true);

      // Confirma permissão restrita 0o600 no writeFileSync e chmodSync
      expect(writeSpy).toHaveBeenCalledWith(
        firstPath,
        expect.any(Buffer),
        expect.objectContaining({ mode: 0o600 })
      );
      expect(chmodSpy).toHaveBeenCalledWith(firstPath, 0o600);
      if (process.platform !== 'win32') {
        expect(fs.statSync(firstPath).mode & 0o777).toBe(0o600);
      }

      // Segunda chamada com mesmo conteúdo reaproveita sem reescrever
      const writeCallsBeforeReuse = writeSpy.mock.calls.length;
      const secondPath = resolvePfxPathFromEnv();
      expect(secondPath).toBe(firstPath);
      expect(writeSpy.mock.calls.length).toBe(writeCallsBeforeReuse);

      // Rotação: novo conteúdo remove o anterior e cria novo arquivo
      const rotatedBytes = Buffer.from('FAKE-PKCS12-CERT-ROTATED-002', 'utf8');
      process.env.NFE_PFX_BASE64 = rotatedBytes.toString('base64');
      const rotatedPath = resolvePfxPathFromEnv();
      expect(rotatedPath).not.toBe(firstPath);
      expect(fs.existsSync(firstPath)).toBe(false);
      expect(fs.existsSync(rotatedPath)).toBe(true);
      expect(fs.readFileSync(rotatedPath).equals(rotatedBytes)).toBe(true);

      // Limpeza explícita remove o temporário do disco
      cleanupDecodedPfxTempFile();
      expect(fs.existsSync(rotatedPath)).toBe(false);
    });

    it('faz fallback para NFE_PFX_PATH quando NFE_PFX_BASE64 não estiver definido', () => {
      const localPfx = path.join(os.tmpdir(), `sagas-fallback-test-${Date.now()}.pfx`);
      fs.writeFileSync(localPfx, Buffer.from('LOCAL-PFX-FALLBACK'));
      tempFilesToClean.push(localPfx);

      delete process.env.NFE_PFX_BASE64;
      process.env.NFE_PFX_PATH = localPfx;

      expect(resolvePfxPathFromEnv()).toBe(localPfx);

      // Também faz fallback quando NFE_PFX_BASE64 é string vazia/espaços
      process.env.NFE_PFX_BASE64 = '   ';
      expect(resolvePfxPathFromEnv()).toBe(localPfx);
    });

    it('nunca loga nem vaza conteúdo base64 ou senha em logs ou mensagens de erro', () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const secretPayload = 'SUPER-SECRET-PFX-BINARY-PAYLOAD-987654';
      const secretBase64 = Buffer.from(secretPayload, 'utf8').toString('base64');
      const secretPassword = 'SENHA-ULTRA-SECRETA-A1-XYZ';

      process.env.NFE_ENV = 'homologation';
      process.env.NFE_PFX_BASE64 = secretBase64;
      process.env.NFE_PASSWORD = secretPassword;
      process.env.NFE_CNPJ = '11222333000181';
      process.env.NFE_RAZAO_SOCIAL = 'SAGAS MODA MEI TESTE';
      process.env.NFE_ENDERECO_LOGRADOURO = 'Rua Teste';
      process.env.NFE_ENDERECO_NUMERO = '100';
      process.env.NFE_ENDERECO_BAIRRO = 'Centro';
      process.env.NFE_ENDERECO_CIDADE = 'Sao Paulo';
      process.env.NFE_ENDERECO_UF = 'SP';
      process.env.NFE_ENDERECO_CEP = '01001000';
      process.env.NFE_CRT = '4';

      const cfg = loadNFeConfig();
      expect(cfg.env).toBe('homologation');
      expect(cfg.emitente.crt).toBe(4);
      expect(path.dirname(cfg.pfxPath)).toBe(os.tmpdir());

      const allLogText = [
        ...logSpy.mock.calls,
        ...warnSpy.mock.calls,
        ...errSpy.mock.calls,
      ]
        .flat()
        .map(String)
        .join(' ');
      expect(allLogText).not.toContain(secretBase64);
      expect(allLogText).not.toContain(secretPayload);
      expect(allLogText).not.toContain(secretPassword);

      // Base64 inválido lança erro sem vazar o conteúdo informado
      const invalidSecret = '%%%INVALID-SECRET-TOKEN-12345%%%';
      process.env.NFE_PFX_BASE64 = invalidSecret;
      try {
        resolvePfxPathFromEnv();
        expect.fail('Esperado erro para NFE_PFX_BASE64 inválido');
      } catch (err: any) {
        expect(String(err?.message || '')).toMatch(/NFE_PFX_BASE64 inválido/i);
        expect(String(err?.message || '')).not.toContain(invalidSecret);
      }
    });
  });

  describe('GET /api/health (contrato aditivo)', () => {
    it('mantém campos existentes e retorna db=ok, nfeEnv, driveConfigured e pixMode', async () => {
      vi.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([{ '?column?': 1 }] as any);

      process.env.NFE_ENV = 'homologation';
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON = '{"client_email":"sa@test.iam.gserviceaccount.com","private_key":"secret-key"}';
      process.env.DRIVE_FOLDER_ID = 'folder-test-123';
      process.env.PIX_MODE = 'static';

      const res = await request(app).get('/api/health');

      expect(res.status).toBe(200);
      // Campos originais preservados
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('sagas.moda ERP Omnichannel API');
      expect(typeof res.body.timestamp).toBe('string');
      expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);

      // Campos aditivos
      expect(res.body.db).toBe('ok');
      expect(res.body.nfeEnv).toBe('homologation');
      expect(res.body.driveConfigured).toBe(true);
      expect(res.body.pixMode).toBe('static');

      // Nunca vaza segredos no payload
      const rawJson = JSON.stringify(res.body);
      expect(rawJson).not.toContain('secret-key');
      expect(rawJson).not.toContain('folder-test-123');
    });

    it('retorna db=error com catch seguro quando SELECT 1 falha e infere pixMode/driveConfigured', async () => {
      vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(
        new Error('Connection refused postgresql://user:SUPER_SECRET_DB_PASS@host/db')
      );

      delete process.env.NFE_ENV;
      delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
      delete process.env.DRIVE_FOLDER_ID;
      delete process.env.PIX_MODE;
      process.env.MERCADOPAGO_ACCESS_TOKEN = 'APP_USR-SECRET-MP-TOKEN';

      const res = await request(app).get('/api/health');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('sagas.moda ERP Omnichannel API');
      expect(res.body.db).toBe('error');
      expect(res.body.nfeEnv).toBe('unconfigured');
      expect(res.body.driveConfigured).toBe(false);
      expect(res.body.pixMode).toBe('mercadopago');

      const rawJson = JSON.stringify(res.body);
      expect(rawJson).not.toContain('SUPER_SECRET_DB_PASS');
      expect(rawJson).not.toContain('APP_USR-SECRET-MP-TOKEN');
    });
  });
});
