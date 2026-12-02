import net from 'net';

export function validateSafeImageUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (net.isIP(host)) {
    if (host === '::1' || host.startsWith('127.') || host.startsWith('10.') ||
        host.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
        host.startsWith('169.254.') || host.startsWith('::ffff:127.') ||
        host.startsWith('fe80:')) return false;
  }
  return true;
}
