/**
 * Backup fiscal de 5 anos no Google Drive (gratuito via Service Account).
 *
 * Regras:
 * - Lê credenciais de GOOGLE_SERVICE_ACCOUNT_JSON (JSON inline ou caminho para arquivo .json)
 *   e DRIVE_FOLDER_ID (ID da pasta no Google Drive compartilhada com o client_email da service account).
 * - Faz upload de `<chave44>.xml` e `<chave44>-danfe.pdf`.
 * - Persiste `driveFileId` (XML) e `driveDanfeFileId` (DANFE) no `Order` no banco Neon.
 * - Executa de forma assíncrona com fila de retry simples: NUNCA bloqueia ou derruba a emissão da NF-e.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { prisma } from '../../db';
import { loadNFeDotenv } from './config';

export interface GoogleServiceAccountCredentials {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface DriveBackupInput {
  orderId: string;
  chave44: string;
  xml: string;
  danfePdfBuffer: Buffer;
}

export interface DriveBackupResult {
  uploaded: boolean;
  skipped?: boolean;
  reason?: string;
  xmlFileId?: string;
  danfeFileId?: string;
}

interface RetryJob extends DriveBackupInput {
  attempt: number;
  maxAttempts: number;
}

const pendingRetryQueue: RetryJob[] = [];
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function loadGoogleDriveConfig(): {
  credentials: GoogleServiceAccountCredentials;
  folderId: string;
} | null {
  loadNFeDotenv();
  const rawJsonOrPath = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const folderId = process.env.DRIVE_FOLDER_ID?.trim();

  if (!rawJsonOrPath || !folderId) {
    return null;
  }

  let jsonText = rawJsonOrPath;
  if (!rawJsonOrPath.startsWith('{') && fs.existsSync(rawJsonOrPath)) {
    jsonText = fs.readFileSync(rawJsonOrPath, 'utf8');
  }

  const parsed = JSON.parse(jsonText) as Partial<GoogleServiceAccountCredentials>;
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error(
      'GOOGLE_SERVICE_ACCOUNT_JSON inválido: campos client_email e private_key são obrigatórios.'
    );
  }

  return {
    credentials: {
      client_email: parsed.client_email,
      private_key: parsed.private_key.replace(/\\n/g, '\n'),
      token_uri: parsed.token_uri || 'https://oauth2.googleapis.com/token',
    },
    folderId,
  };
}

export function createServiceAccountJwt(credentials: GoogleServiceAccountCredentials): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const tokenUri = credentials.token_uri || 'https://oauth2.googleapis.com/token';

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: credentials.client_email,
      scope: 'https://www.googleapis.com/auth/drive.file',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .sign(credentials.private_key);

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

async function fetchGoogleAccessToken(
  credentials: GoogleServiceAccountCredentials
): Promise<string> {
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
    throw new Error(`Google OAuth2 falhou (HTTP ${res.status}): ${errText.slice(0, 300)}`);
  }

  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error('Google OAuth2 não retornou access_token.');
  }
  return json.access_token;
}

async function uploadMultipartToDrive(params: {
  accessToken: string;
  folderId: string;
  fileName: string;
  mimeType: string;
  content: Buffer;
}): Promise<string> {
  const boundary = `sagas_nfe_${crypto.randomBytes(12).toString('hex')}`;
  const metadata = JSON.stringify({
    name: params.fileName,
    parents: [params.folderId],
  });

  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${metadata}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${params.mimeType}\r\n\r\n`,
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
      `Upload Google Drive falhou para ${params.fileName} (HTTP ${res.status}): ${errText.slice(0, 300)}`
    );
  }

  const json = (await res.json()) as { id?: string };
  if (!json.id) {
    throw new Error(`Google Drive não retornou fileId para ${params.fileName}.`);
  }
  return json.id;
}

/**
 * Executa upload direto do XML e do DANFE PDF (nomeados pela chave44) para a pasta do Google Drive
 * e atualiza `driveFileId` / `driveDanfeFileId` no pedido.
 */
export async function backupNFeToGoogleDrive(
  input: DriveBackupInput
): Promise<DriveBackupResult> {
  const driveCfg = loadGoogleDriveConfig();
  if (!driveCfg) {
    return {
      uploaded: false,
      skipped: true,
      reason: 'GOOGLE_SERVICE_ACCOUNT_JSON ou DRIVE_FOLDER_ID não configurados.',
    };
  }

  const accessToken = await fetchGoogleAccessToken(driveCfg.credentials);

  const xmlFileId = await uploadMultipartToDrive({
    accessToken,
    folderId: driveCfg.folderId,
    fileName: `${input.chave44}.xml`,
    mimeType: 'application/xml',
    content: Buffer.from(input.xml, 'utf8'),
  });

  const danfeFileId = await uploadMultipartToDrive({
    accessToken,
    folderId: driveCfg.folderId,
    fileName: `${input.chave44}-danfe.pdf`,
    mimeType: 'application/pdf',
    content: input.danfePdfBuffer,
  });

  if (input.orderId) {
    await prisma.order
      .update({
        where: { id: input.orderId },
        data: {
          driveFileId: xmlFileId,
          driveDanfeFileId: danfeFileId,
        },
      })
      .catch((dbErr: any) => {
        console.warn(
          `[backupDrive] Upload concluído (${xmlFileId}), mas falhou ao gravar driveFileId no Order ${input.orderId}:`,
          dbErr?.message || dbErr
        );
      });
  }

  return {
    uploaded: true,
    xmlFileId,
    danfeFileId,
  };
}

function scheduleRetryDrain(delayMs: number): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void drainRetryQueue();
  }, delayMs);
  if (typeof (retryTimer as any).unref === 'function') {
    (retryTimer as any).unref();
  }
}

async function drainRetryQueue(): Promise<void> {
  const job = pendingRetryQueue.shift();
  if (!job) return;

  try {
    const result = await backupNFeToGoogleDrive(job);
    if (result.uploaded) {
      console.log(
        `[backupDrive] Backup 5 anos concluído para NF-e ${job.chave44}: xml=${result.xmlFileId}, danfe=${result.danfeFileId}`
      );
    } else if (result.skipped) {
      console.log(`[backupDrive] Backup ignorado (${job.chave44}): ${result.reason}`);
    }
  } catch (err: any) {
    const nextAttempt = job.attempt + 1;
    console.warn(
      `[backupDrive] Falha tentativa ${job.attempt}/${job.maxAttempts} para ${job.chave44}: ${err?.message || err}`
    );
    if (nextAttempt <= job.maxAttempts) {
      pendingRetryQueue.push({ ...job, attempt: nextAttempt });
      const backoffMs = Math.min(60_000, 3_000 * Math.pow(2, job.attempt - 1));
      scheduleRetryDrain(backoffMs);
    }
  }

  if (pendingRetryQueue.length > 0 && !retryTimer) {
    scheduleRetryDrain(1000);
  }
}

/**
 * Enfileira backup assíncrono (fire-and-forget com até 3 retries).
 * Jamais lança erro síncrono ou bloqueia a emissão da NF-e.
 */
export function enqueueDriveBackup(input: DriveBackupInput): void {
  pendingRetryQueue.push({
    ...input,
    attempt: 1,
    maxAttempts: 3,
  });
  scheduleRetryDrain(50);
}

export function getDriveBackupQueueLength(): number {
  return pendingRetryQueue.length;
}
