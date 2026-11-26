import http from 'node:http';
import https from 'node:https';
import express from 'express';
import QRCode from 'qrcode';
import { ensureCert } from './cert.js';
import { config } from './config.js';
import { iceServers, turnConfigured } from './ice.js';
import { lanAddresses } from './network.js';
import { attachSignaling } from './signaling.js';

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', true);

app.use((_req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "style-src 'self'",
      "script-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

/** ICE servers for the browser. TURN credentials (if any) are handed out here. */
app.get('/api/config', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ iceServers: await iceServers() });
});

/** QR code (SVG) for an invite link. Only the browser that already knows the link asks for it. */
app.get('/api/qr', async (req, res) => {
  const text = typeof req.query.text === 'string' ? req.query.text : '';
  if (!text || text.length > 512) {
    res.status(400).json({ error: 'text is required (max 512 chars)' });
    return;
  }
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.setHeader('Cache-Control', 'no-store');
  res.type('image/svg+xml').send(svg);
});

app.get('/healthz', (_req, res) => {
  res.json({ ok: true, ...signaling.stats() });
});

app.use(express.static(config.publicDir, { extensions: ['html'], maxAge: 0 }));

const server: http.Server = config.lan
  ? (https.createServer(await ensureCert(lanAddresses().map((a) => a.address)), app) as unknown as http.Server)
  : http.createServer(app);

const signaling = attachSignaling(server, {
  trustProxy: config.trustProxy,
  allowedOrigins: config.allowedOrigins,
  maxConnectionsPerIp: config.maxConnectionsPerIp,
});

server.listen(config.port, config.host, async () => {
  const scheme = config.lan ? 'https' : 'http';
  console.log(`\nP2P Bridge running on ${scheme}://localhost:${config.port}`);
  if (config.lan) {
    const [best] = lanAddresses();
    if (best) {
      const url = `${scheme}://${best.address}:${config.port}`;
      console.log(`On your phone (same Wi-Fi): ${url}`);
      console.log(await QRCode.toString(url, { type: 'terminal', small: true }));
      console.log('The first visit shows a certificate warning: tap Show Details > visit this website.');
    }
  }
  console.log(
    turnConfigured()
      ? 'TURN relay: configured (works on strict networks too)'
      : 'TURN relay: not configured (STUN only; a few strict networks will not connect, see README)',
  );
});

const shutdown = () => {
  signaling.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
