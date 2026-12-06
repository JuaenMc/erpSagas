import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertNFeEnvironmentAllowed,
  loadNFeConfig,
  loadNFeDotenv,
} from '../config';
import { resolveSefazEndpoint } from '../transmit';
import { runDriveBackupCheck } from '../drive-test';

const PEM_CERT_REGEX =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

describe('Fiscal Go-Live — Gate de Produção, Cadeia ICP-Brasil e Teste Drive', () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    // Garante que .env.local/.env já foram lidos antes do snapshot, para nossos overrides não serem sobrescritos
    loadNFeDotenv();
    savedEnv = { ...process.env };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
  });

  it('gate de produção: NFE_ENV=production sem NFE_ALLOW_PRODUCTION=true lança erro em config e transmit', () => {
    delete process.env.NFE_ALLOW_PRODUCTION;
    process.env.NFE_ENV = 'production';

    expect(() => assertNFeEnvironmentAllowed('production', undefined)).toThrow(
      /NFE_ALLOW_PRODUCTION/i
    );
    expect(() => assertNFeEnvironmentAllowed('production', 'false')).toThrow(
      /NFE_ALLOW_PRODUCTION/i
    );
    expect(() => assertNFeEnvironmentAllowed('production', '1')).toThrow(
      /NFE_ALLOW_PRODUCTION/i
    );
    expect(() => loadNFeConfig({ skipCertificateFileCheck: true })).toThrow(
      /NFE_ALLOW_PRODUCTION/i
    );
    expect(() =>
      resolveSefazEndpoint('SP', 'production', 'autorizacao', undefined)
    ).toThrow(/BLOQUEADO/i);
  });

  it('gate de produção: NFE_ENV=production com NFE_ALLOW_PRODUCTION=true e sem icp-brasil-chain.pem lança erro claro', () => {
    const tmpPfxPath = path.join(
      os.tmpdir(),
      `TESTE-dummy-pfx-${Date.now()}-${Math.random().toString(16).slice(2)}.pfx`
    );
    fs.writeFileSync(tmpPfxPath, Buffer.from('dummy-pfx-for-gate-test'));

    try {
      delete process.env.NFE_PFX_BASE64;
      process.env.NFE_ENV = 'production';
      process.env.NFE_ALLOW_PRODUCTION = 'true';
      process.env.NFE_PFX_PATH = tmpPfxPath;
      process.env.NFE_PASSWORD = 'teste-password-nao-real';
      process.env.NFE_ICP_CA_PATH = path.join(
        os.tmpdir(),
        'caminho-inexistente-icp-brasil-chain.pem'
      );
      process.env.NFE_CNPJ = '69249479000109';
      process.env.NFE_RAZAO_SOCIAL = 'SAGAS MODA TESTE MEI';
      process.env.NFE_ENDERECO_LOGRADOURO = 'Rua Teste';
      process.env.NFE_ENDERECO_NUMERO = '100';
      process.env.NFE_ENDERECO_BAIRRO = 'Centro';
      process.env.NFE_ENDERECO_CIDADE = 'Sao Paulo';
      process.env.NFE_ENDERECO_UF = 'SP';
      process.env.NFE_ENDERECO_CEP = '01001000';

      expect(() => loadNFeConfig()).toThrow(
        /Cadeia de CAs ICP-Brasil obrigatória em produção não encontrada/i
      );
    } finally {
      if (fs.existsSync(tmpPfxPath)) {
        fs.unlinkSync(tmpPfxPath);
      }
    }
  });

  it('certs/icp-brasil-chain.pem existe e contém múltiplos certificados X509 ICP-Brasil válidos (v5, v10 e intermediárias)', () => {
    const chainPath = path.resolve(process.cwd(), 'certs', 'icp-brasil-chain.pem');
    expect(fs.existsSync(chainPath)).toBe(true);

    const rawPem = fs.readFileSync(chainPath, 'utf8');
    const blocks = rawPem.match(PEM_CERT_REGEX) ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(10);

    const now = Date.now();
    const parsedCerts = blocks.map((block) => new crypto.X509Certificate(block));

    for (const cert of parsedCerts) {
      expect(cert.subject).toBeTruthy();
      expect(Date.parse(cert.validTo)).toBeGreaterThan(now);
    }

    const rootV5 = parsedCerts.find(
      (c) =>
        c.subject === c.issuer &&
        c.subject.includes('Autoridade Certificadora Raiz Brasileira v5')
    );
    const rootV10 = parsedCerts.find(
      (c) =>
        c.subject === c.issuer &&
        c.subject.includes('Autoridade Certificadora Raiz Brasileira v10')
    );

    expect(rootV5).toBeDefined();
    expect(rootV10).toBeDefined();

    // Valida assinatura criptográfica de uma AC intermediária oficial contra a AC Raiz Brasileira v10
    const solutiSslG4 = parsedCerts.find((c) =>
      c.subject.includes('AC SOLUTI SSL EV G4')
    );
    expect(solutiSslG4).toBeDefined();
    expect(solutiSslG4!.verify(rootV10!.publicKey)).toBe(true);
  });

  it('drive:test informa claramente envs ausentes sem stack obscuro e executa upload + DELETE quando configurado', async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    delete process.env.DRIVE_FOLDER_ID;

    const missingResult = await runDriveBackupCheck();
    expect(missingResult.ok).toBe(false);
    expect(missingResult.skipped).toBe(true);
    expect(missingResult.missingEnvs).toEqual([
      'GOOGLE_SERVICE_ACCOUNT_JSON',
      'DRIVE_FOLDER_ID',
    ]);
    expect(missingResult.message).toContain('GOOGLE_SERVICE_ACCOUNT_JSON');
    expect(missingResult.message).toContain('DRIVE_FOLDER_ID');

    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: 'sagas-nfe@test-project.iam.gserviceaccount.com',
      private_key: privateKey,
    });
    process.env.DRIVE_FOLDER_ID = 'folder-teste-go-live';

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'mock-token-drive-test' }), {
          status: 200,
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'drive-file-check-999',
            name: 'TESTE-drive-check-2026.txt',
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    const liveResult = await runDriveBackupCheck();
    expect(liveResult.ok).toBe(true);
    expect(liveResult.fileId).toBe('drive-file-check-999');
    expect(liveResult.fileName).toMatch(/^TESTE-drive-check-/);
    expect(liveResult.deleted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2][0])).toContain(
      '/drive/v3/files/drive-file-check-999'
    );
    expect(fetchMock.mock.calls[2][1]?.method).toBe('DELETE');
  });
});
