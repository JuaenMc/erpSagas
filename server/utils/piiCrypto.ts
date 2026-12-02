import crypto from 'crypto';

function key(): Buffer {
  const configured = process.env.PII_ENCRYPTION_KEY;
  if (configured) return crypto.createHash('sha256').update(configured).digest();
  if (process.env.NODE_ENV === 'production') throw new Error('PII_ENCRYPTION_KEY is required in production.');
  return crypto.createHash('sha256').update('test-or-dev-pii-key-not-for-production').digest();
}

export function encryptPii(value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}
