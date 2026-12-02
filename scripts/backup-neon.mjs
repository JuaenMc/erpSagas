import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const databaseUrl = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is required.');
const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(process.cwd(), '.backups'));
const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS || 14);
fs.mkdirSync(backupDir, { recursive: true });
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const file = path.join(backupDir, `neon-${timestamp}.dump`);
const result = spawnSync('pg_dump', ['--format=custom', '--compress=9', '--dbname', databaseUrl, '--file', file], {
  stdio: 'inherit',
  env: process.env,
});
if (result.status !== 0) throw new Error(`pg_dump failed with exit code ${result.status}`);
if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error('Backup file is empty or missing.');
const checksum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
fs.writeFileSync(`${file}.sha256`, `${checksum}  ${path.basename(file)}\n`);

const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
for (const name of fs.readdirSync(backupDir)) {
  const full = path.join(backupDir, name);
  if (/^neon-.*\.(dump|sha256)$/.test(name) && fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
}
console.log(JSON.stringify({ backup: path.basename(file), sha256: checksum, bytes: fs.statSync(file).size }));
