import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const list = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const port = Number(argValue('port') ?? process.env.PORT ?? 3000);

export const config = {
  port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 3000,
  host: process.env.HOST || '0.0.0.0',
  /**
   * LAN mode: HTTPS with a self-signed certificate, so phones on the same Wi-Fi get a
   * secure page (the iPhone share sheet needs one). Hosting platforms (Render, Railway,
   * Fly...) provide real HTTPS, so leave this off there.
   */
  lan: process.argv.includes('--lan') || process.env.LAN === '1',
  certDir: path.join(ROOT, '.certs'),
  publicDir: path.join(ROOT, 'public'),
  /** Set to 1 behind a reverse proxy (Render, Railway, Fly) so per-IP limits use X-Forwarded-For. */
  trustProxy: process.env.TRUST_PROXY === '1',
  /** Extra origins allowed to use the signaling socket, e.g. https://photos.example.com */
  allowedOrigins: list(process.env.ALLOWED_ORIGINS),
  maxConnectionsPerIp: Number(process.env.MAX_CONNECTIONS_PER_IP) || 20,
  ice: {
    stunUrls: list(process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302'),
    /** A TURN relay for networks that block direct connections. Optional. */
    turnUrls: list(process.env.TURN_URLS),
    turnUsername: process.env.TURN_USERNAME ?? '',
    turnCredential: process.env.TURN_CREDENTIAL ?? '',
    /** Cloudflare Realtime TURN: short-lived credentials fetched on demand. Optional. */
    cloudflareKeyId: process.env.CLOUDFLARE_TURN_KEY_ID ?? '',
    cloudflareApiToken: process.env.CLOUDFLARE_TURN_API_TOKEN ?? '',
  },
};
