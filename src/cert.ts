import fs from 'node:fs';
import path from 'node:path';
import { generate } from 'selfsigned';
import { config } from './config.js';

interface CertMeta {
  hosts: string[];
  expires: number;
}

export interface TlsMaterial {
  key: string;
  cert: string;
}

/**
 * Self-signed certificate that is kept on disk, so the iPhone only shows the
 * "not private" warning once. It is regenerated when the PC's IP addresses
 * change or when it is close to expiring.
 */
export async function ensureCert(ips: string[]): Promise<TlsMaterial> {
  const hosts = [...new Set(['localhost', '127.0.0.1', ...ips])].sort();
  const keyFile = path.join(config.certDir, 'key.pem');
  const certFile = path.join(config.certDir, 'cert.pem');
  const metaFile = path.join(config.certDir, 'meta.json');

  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as CertMeta;
    const sameHosts = meta.hosts.length === hosts.length && meta.hosts.every((h, i) => h === hosts[i]);
    const notExpiring = meta.expires - Date.now() > 30 * 24 * 3600 * 1000;
    if (sameHosts && notExpiring) {
      return { key: fs.readFileSync(keyFile, 'utf8'), cert: fs.readFileSync(certFile, 'utf8') };
    }
  } catch {
    // no usable cert yet
  }

  const notBeforeDate = new Date(Date.now() - 24 * 3600 * 1000);
  const notAfterDate = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  const pems = await generate([{ name: 'commonName', value: 'P2P Bridge' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: hosts.map((h) =>
          /^\d+\.\d+\.\d+\.\d+$/.test(h) ? { type: 7 as const, ip: h } : { type: 2 as const, value: h },
        ),
      },
    ],
  });

  fs.mkdirSync(config.certDir, { recursive: true });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(metaFile, JSON.stringify({ hosts, expires: notAfterDate.getTime() } satisfies CertMeta));
  return { key: pems.private, cert: pems.cert };
}
