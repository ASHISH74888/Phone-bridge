import { config } from './config.js';

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const CLOUDFLARE_TTL = 24 * 3600; // seconds

let cached: { servers: IceServer[]; until: number } | null = null;

async function cloudflareServers(): Promise<IceServer[]> {
  if (cached && cached.until > Date.now()) return cached.servers;
  const { cloudflareKeyId, cloudflareApiToken } = config.ice;
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cloudflareKeyId)}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${cloudflareApiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: CLOUDFLARE_TTL }),
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!res.ok) throw new Error(`Cloudflare TURN responded ${res.status}`);
  const body = (await res.json()) as { iceServers?: IceServer | IceServer[] };
  const servers = ([] as IceServer[]).concat(body.iceServers ?? []);
  if (!servers.length) throw new Error('Cloudflare TURN returned no servers');
  // Reuse for half the lifetime so no visitor gets nearly expired credentials.
  cached = { servers, until: Date.now() + (CLOUDFLARE_TTL / 2) * 1000 };
  return servers;
}

/** ICE servers handed to every browser: STUN always, TURN only if configured. */
export async function iceServers(): Promise<IceServer[]> {
  const { stunUrls, turnUrls, turnUsername, turnCredential, cloudflareKeyId, cloudflareApiToken } = config.ice;
  const servers: IceServer[] = [];
  if (stunUrls.length) servers.push({ urls: stunUrls });
  if (turnUrls.length) servers.push({ urls: turnUrls, username: turnUsername, credential: turnCredential });
  if (cloudflareKeyId && cloudflareApiToken) {
    try {
      servers.push(...(await cloudflareServers()));
    } catch (err) {
      console.warn(`[ice] ${(err as Error).message}; continuing without Cloudflare TURN`);
    }
  }
  return servers;
}

export const turnConfigured = (): boolean =>
  config.ice.turnUrls.length > 0 || Boolean(config.ice.cloudflareKeyId && config.ice.cloudflareApiToken);
