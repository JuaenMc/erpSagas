import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkRenderEnv,
  formatRenderEnvReport,
} from '../../../scripts/check-render-env';

const REPO_ROOT = process.cwd();

describe('Scripts & Infra Render — check-render-env, Dockerfile e render.yaml', () => {
  it('detecta variáveis faltantes e JWT_SECRET curto sem vazar segredos', () => {
    const shortJwt = 'SUPER_SECRET_SHORT_JWT_12345';
    const shortPii = 'SHORT_PII_SECRET_VALUE';

    const report = checkRenderEnv(
      {
        JWT_SECRET: shortJwt,
        PII_ENCRYPTION_KEY: shortPii,
      },
      { cwd: REPO_ROOT }
    );

    expect(report.readyForDeploy).toBe(false);
    expect(report.readyForNfeProd).toBe(false);
    expect(report.icpChainExists).toBe(true);

    const jwtItem = report.items.find((i) => i.key === 'JWT_SECRET');
    expect(jwtItem?.status).toBe('invalid');
    expect(jwtItem?.message).toMatch(/mínimo exigido=32/i);

    const piiItem = report.items.find((i) => i.key === 'PII_ENCRYPTION_KEY');
    expect(piiItem?.status).toBe('invalid');

    const dbItem = report.items.find((i) => i.key === 'DATABASE_URL');
    expect(dbItem?.status).toBe('missing');

    const driveItem = report.items.find((i) => i.key === 'GOOGLE_SERVICE_ACCOUNT_JSON');
    expect(driveItem?.status).toBe('missing');

    const rendered = formatRenderEnvReport(report);
    expect(rendered).not.toContain(shortJwt);
    expect(rendered).not.toContain(shortPii);
    expect(rendered).toContain('Pronto para Deploy Render (API + DB + Security): NAO');
  });

  it('aprova ambiente completo e garante ZERO vazamento de segredos no relatório', () => {
    const secrets = {
      DATABASE_URL: 'postgresql://sagas:ULTRA_SECRET_DB_PASS_01@ep-pool.neon.tech/neondb?sslmode=require',
      DATABASE_URL_UNPOOLED: 'postgresql://sagas:ULTRA_SECRET_DB_PASS_02@ep-direct.neon.tech/neondb?sslmode=require',
      JWT_SECRET: 'JWT_SECRET_ULTRA_CONFIDENTIAL_64_CHARS_1234567890abcdef1234567890',
      PII_ENCRYPTION_KEY: 'PII_KEY_ULTRA_CONFIDENTIAL_64_CHARS_abcdef1234567890abcdef123456',
      ERP_INTERNAL_API_KEY: 'ERP_INTERNAL_SECRET_KEY_998877665544',
      NFE_PFX_BASE64: Buffer.from('FAKE-PRIVATE-PFX-SECRET-BYTES-XYZ', 'utf8').toString('base64'),
      NFE_PASSWORD: 'SENHA_PRIVADA_DO_CERTIFICADO_A1_999',
      GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"sa@proj.iam.gserviceaccount.com","private_key":"SECRET_SA_PRIVATE_KEY"}',
      DRIVE_FOLDER_ID: 'SECRET_DRIVE_FOLDER_ID_XYZ123',
    };

    const report = checkRenderEnv(
      {
        ...secrets,
        CORS_ORIGINS: 'https://sagas.moda,https://erp.sagas.moda',
        NFE_ENV: 'homologation',
        NFE_ALLOW_PRODUCTION: 'false',
        NFE_CNPJ: '11222333000181',
        NFE_IE: '123456789012',
        NFE_RAZAO_SOCIAL: 'SAGAS MODA MEI',
        NFE_ENDERECO_LOGRADOURO: 'Rua das Flores',
        NFE_ENDERECO_NUMERO: '100',
        NFE_ENDERECO_BAIRRO: 'Centro',
        NFE_ENDERECO_CIDADE: 'Sao Paulo',
        NFE_ENDERECO_UF: 'SP',
        NFE_ENDERECO_CEP: '01001000',
        NFE_CRT: '4',
        NFE_ICP_CA_PATH: 'certs/icp-brasil-chain.pem',
        PIX_MODE: 'static',
      },
      { cwd: REPO_ROOT }
    );

    expect(report.readyForDeploy).toBe(true);
    expect(report.readyForNfeProd).toBe(true);
    expect(report.ok).toBe(true);
    expect(report.icpChainExists).toBe(true);

    const serialized = `${JSON.stringify(report)}\n${formatRenderEnvReport(report)}`;
    for (const secretValue of Object.values(secrets)) {
      expect(serialized).not.toContain(secretValue);
    }
    expect(serialized).not.toContain('ULTRA_SECRET_DB_PASS');
    expect(serialized).not.toContain('SECRET_SA_PRIVATE_KEY');
    expect(serialized).not.toContain('SENHA_PRIVADA_DO_CERTIFICADO');
  });

  it('Dockerfile copia /app/certs no estágio runner para incluir certs/icp-brasil-chain.pem', () => {
    const dockerfilePath = path.resolve(REPO_ROOT, 'Dockerfile');
    const content = fs.readFileSync(dockerfilePath, 'utf8');

    const runnerStageIdx = content.indexOf('AS runner');
    expect(runnerStageIdx).toBeGreaterThan(-1);

    const runnerStage = content.slice(runnerStageIdx);
    expect(runnerStage).toContain('COPY --from=builder --chown=node:node /app/certs ./certs');
  });

  it('render.yaml define healthCheckPath, travas de homologação e sync: false para segredos', () => {
    const renderYamlPath = path.resolve(REPO_ROOT, 'render.yaml');
    expect(fs.existsSync(renderYamlPath)).toBe(true);
    const content = fs.readFileSync(renderYamlPath, 'utf8');

    expect(content).toContain('healthCheckPath: /api/health');
    expect(content).toMatch(/key:\s*NFE_ENV\s*\r?\n\s*value:\s*homologation/);
    expect(content).toMatch(/key:\s*NFE_ALLOW_PRODUCTION\s*\r?\n\s*value:\s*"false"/);
    expect(content).toMatch(/key:\s*NFE_CRT\s*\r?\n\s*value:\s*"4"/);
    expect(content).toMatch(/key:\s*NFE_CSOSN\s*\r?\n\s*value:\s*"102"/);
    expect(content).toMatch(/key:\s*NFE_SERIE\s*\r?\n\s*value:\s*"1"/);
    expect(content).toMatch(/key:\s*NFE_ICP_CA_PATH\s*\r?\n\s*value:\s*certs\/icp-brasil-chain\.pem/);
    expect(content).toMatch(/key:\s*PIX_MODE\s*\r?\n\s*value:\s*static/);

    for (const secretKey of [
      'DATABASE_URL',
      'DATABASE_URL_UNPOOLED',
      'JWT_SECRET',
      'ERP_INTERNAL_API_KEY',
      'PII_ENCRYPTION_KEY',
      'NFE_PFX_BASE64',
      'NFE_PASSWORD',
      'GOOGLE_SERVICE_ACCOUNT_JSON',
      'DRIVE_FOLDER_ID',
    ]) {
      expect(content).toMatch(new RegExp(`key:\\s*${secretKey}\\s*\\r?\\n\\s*sync:\\s*false`));
    }
  });
});
