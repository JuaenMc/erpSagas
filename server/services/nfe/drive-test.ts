/**
 * Script de validação real do backup fiscal no Google Drive (npm run drive:test).
 *
 * Fluxo:
 * 1. Carrega `.env.local` / `.env` e verifica `GOOGLE_SERVICE_ACCOUNT_JSON` + `DRIVE_FOLDER_ID`.
 *    - Se ausentes localmente, exibe orientação clara de quais variáveis faltam (sem stack obscuro).
 * 2. Autentica via Service Account JWT (RS256) reutilizando `backupDrive.ts`.
 * 3. Faz upload de 1 arquivo de teste `TESTE-drive-check-<timestamp>.txt` na pasta `DRIVE_FOLDER_ID`.
 * 4. Confirma o `fileId` retornado pela Google Drive API v3.
 * 5. Apaga imediatamente o arquivo de teste via `DELETE /drive/v3/files/:id`.
 *
 * Segurança: NUNCA loga `private_key`, conteúdo bruto de `GOOGLE_SERVICE_ACCOUNT_JSON` ou `access_token`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNFeDotenv } from './config';
import {
  createServiceAccountJwt,
  loadGoogleDriveConfig,
  type GoogleServiceAccountCredentials,
} from './backupDrive';

export interface DriveTestResult {
  ok: boolean;
  skipped?: boolean;
  missingEnvs?: string[];
  message: string;
  fileName?: string;
  fileId?: string;
  deleted?: boolean;
}

async function fetchAccessToken(credentials: GoogleServiceAccountCredentials): Promise<string> {
  const assertion = createServiceAccountJwt(credentials);
  const tokenUri = credentials.token_uri || 'https://oauth2.googleapis.com/token';

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google OAuth2 falhou (HTTP ${res.status}): ${errText.slice(0, 250)}`);
  }

  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error('Google OAuth2 não retornou access_token.');
  }
  return json.access_token;
}

async function uploadTestFile(params: {
  accessToken: string;
  folderId: string;
  fileName: string;
  content: Buffer;
}): Promise<{ id: string; name?: string }> {
  const boundary = `sagas_drive_test_${crypto.randomBytes(10).toString('hex')}`;
  const metadata = JSON.stringify({
    name: params.fileName,
    parents: [params.folderId],
  });

  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\n\r\n`,
    'utf8'
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipartBody = Buffer.concat([preamble, params.content, epilogue]);

  const res = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
        'Content-Length': String(multipartBody.length),
      },
      body: multipartBody,
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Upload de teste no Google Drive falhou (HTTP ${res.status}): ${errText.slice(0, 250)}`
    );
  }

  const json = (await res.json()) as { id?: string; name?: string };
  if (!json.id) {
    throw new Error('Google Drive API não retornou o ID do arquivo de teste.');
  }
  return { id: json.id, name: json.name };
}

async function deleteTestFile(accessToken: string, fileId: string): Promise<void> {
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Falha ao apagar arquivo de teste "${fileId}" no Google Drive (HTTP ${res.status}): ${errText.slice(0, 250)}`
    );
  }
}

export async function runDriveBackupCheck(): Promise<DriveTestResult> {
  loadNFeDotenv();

  const rawJsonOrPath = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const folderId = process.env.DRIVE_FOLDER_ID?.trim();
  const missingEnvs: string[] = [];

  if (!rawJsonOrPath) missingEnvs.push('GOOGLE_SERVICE_ACCOUNT_JSON');
  if (!folderId) missingEnvs.push('DRIVE_FOLDER_ID');

  if (missingEnvs.length > 0) {
    return {
      ok: false,
      skipped: true,
      missingEnvs,
      message:
        `Variáveis de ambiente ausentes para teste do Google Drive: ${missingEnvs.join(', ')}.\n` +
        `Configure-as em .env.local (nunca no Git) ou nas variáveis do servidor:\n` +
        `  - GOOGLE_SERVICE_ACCOUNT_JSON: conteúdo JSON da Service Account ou caminho local para o arquivo .json\n` +
        `  - DRIVE_FOLDER_ID: ID da pasta compartilhada como Editor com o client_email da Service Account\n` +
        `Consulte docs/NFE.md (seção 5.2) para o passo a passo completo.`,
    };
  }

  // Se foi passado um caminho de arquivo (não começa com '{') e não existe, retorna erro amigável
  if (rawJsonOrPath && !rawJsonOrPath.startsWith('{') && !fs.existsSync(rawJsonOrPath)) {
    return {
      ok: false,
      message:
        `Arquivo indicado em GOOGLE_SERVICE_ACCOUNT_JSON não encontrado no disco. ` +
        `Informe um caminho existente fora do repositório Git ou o JSON inline da Service Account.`,
    };
  }

  let driveCfg: ReturnType<typeof loadGoogleDriveConfig>;
  try {
    driveCfg = loadGoogleDriveConfig();
  } catch (err: any) {
    return {
      ok: false,
      message: `Configuração inválida de GOOGLE_SERVICE_ACCOUNT_JSON: ${err?.message || 'JSON malformado.'}`,
    };
  }

  if (!driveCfg) {
    return {
      ok: false,
      skipped: true,
      missingEnvs: ['GOOGLE_SERVICE_ACCOUNT_JSON', 'DRIVE_FOLDER_ID'],
      message: 'Configuração do Google Drive incompleta.',
    };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `TESTE-drive-check-${stamp}.txt`;
  const content = Buffer.from(
    `SAGAS ERP — Teste de conectividade do backup fiscal (5 anos)\n` +
      `Timestamp: ${new Date().toISOString()}\n` +
      `Arquivo temporário — removido automaticamente após confirmação.\n`,
    'utf8'
  );

  let accessToken: string;
  try {
    accessToken = await fetchAccessToken(driveCfg.credentials);
  } catch (err: any) {
    return {
      ok: false,
      message: `Falha na autenticação OAuth2 da Service Account (${driveCfg.credentials.client_email}): ${err?.message || err}`,
    };
  }

  let uploaded: { id: string; name?: string };
  try {
    uploaded = await uploadTestFile({
      accessToken,
      folderId: driveCfg.folderId,
      fileName,
      content,
    });
  } catch (err: any) {
    return {
      ok: false,
      fileName,
      message:
        `Falha ao enviar arquivo de teste para a pasta DRIVE_FOLDER_ID="${driveCfg.folderId}": ${err?.message || err}\n` +
        `Verifique se a pasta foi compartilhada como Editor com "${driveCfg.credentials.client_email}".`,
    };
  }

  try {
    await deleteTestFile(accessToken, uploaded.id);
  } catch (err: any) {
    return {
      ok: false,
      fileName,
      fileId: uploaded.id,
      deleted: false,
      message:
        `Upload confirmado (fileId=${uploaded.id}), mas falhou ao remover o arquivo de teste: ${err?.message || err}`,
    };
  }

  return {
    ok: true,
    fileName: uploaded.name || fileName,
    fileId: uploaded.id,
    deleted: true,
    message:
      `Backup Google Drive validado com sucesso!\n` +
      `  - Service Account: ${driveCfg.credentials.client_email}\n` +
      `  - Pasta (DRIVE_FOLDER_ID): ${driveCfg.folderId}\n` +
      `  - Arquivo teste enviado: ${uploaded.name || fileName}\n` +
      `  - ID confirmado pela Drive API: ${uploaded.id}\n` +
      `  - Limpeza (DELETE): concluída (arquivo removido da pasta).`,
  };
}

async function main(): Promise<void> {
  const result = await runDriveBackupCheck();

  if (result.skipped) {
    console.warn(`[drive:test] PENDENTE DE CONFIGURAÇÃO LOCAL\n${result.message}`);
    process.exitCode = 0;
    return;
  }

  if (!result.ok) {
    console.error(`[drive:test] ERRO\n${result.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[drive:test] OK\n${result.message}`);
  process.exitCode = 0;
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err: any) => {
    console.error(`[drive:test] Falha inesperada: ${err?.message || 'erro desconhecido'}`);
    process.exitCode = 1;
  });
}
