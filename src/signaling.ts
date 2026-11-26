import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

/**
 * The signaling server only introduces two browsers to each other. It relays the
 * WebRTC offer/answer and network candidates (a few KB in total) and never sees
 * the files, which travel directly between the browsers, encrypted with DTLS.
 *
 * Protocol (JSON text frames):
 *   client -> server  { type: 'join', room, id }          id = random per page load
 *                     { type: 'signal', data }            forwarded to the other peer
 *   server -> client  { type: 'joined', peers }
 *                     { type: 'start', initiator, peerId }  both peers are present
 *                     { type: 'signal', data }
 *                     { type: 'peer-left' }
 *                     { type: 'error', code, message }
 */

const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_PEERS = 2;
const HEARTBEAT_MS = 25_000;
// Token bucket per socket. ICE gathering sends bursts of a few dozen messages.
const RATE_PER_SEC = 20;
const RATE_BURST = 200;

interface Peer {
  ws: WebSocket;
  id: string | null;
  room: string | null;
  alive: boolean;
  tokens: number;
  lastRefill: number;
}

export interface SignalingOptions {
  trustProxy: boolean;
  allowedOrigins: string[];
  maxConnectionsPerIp: number;
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function originAllowed(req: IncomingMessage, allowed: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (tests); browsers always send Origin
  if (allowed.includes(origin)) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function attachSignaling(server: Server, options: SignalingOptions) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const rooms = new Map<string, Peer[]>();
  const peers = new Map<WebSocket, Peer>();
  const perIp = new Map<string, number>();

  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== '/ws') return socket.destroy();
    if (!originAllowed(req, options.allowedOrigins)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const ip = clientIp(req, options.trustProxy);
    if ((perIp.get(ip) ?? 0) >= options.maxConnectionsPerIp) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, ip));
  });

  const send = (peer: Peer, msg: object) => {
    if (peer.ws.readyState === WebSocket.OPEN) peer.ws.send(JSON.stringify(msg));
  };

  const fail = (peer: Peer, code: string, message: string, close = false) => {
    send(peer, { type: 'error', code, message });
    if (close) peer.ws.close(4000, code);
  };

  function leave(peer: Peer) {
    const roomId = peer.room;
    if (!roomId) return;
    peer.room = null;
    const members = (rooms.get(roomId) ?? []).filter((p) => p !== peer);
    if (members.length) rooms.set(roomId, members);
    else rooms.delete(roomId);
    for (const other of members) send(other, { type: 'peer-left' });
  }

  function join(peer: Peer, roomId: unknown, id: unknown) {
    if (peer.room) return fail(peer, 'already-joined', 'This connection is already in a room.');
    if (typeof roomId !== 'string' || !ROOM_RE.test(roomId)) return fail(peer, 'bad-room', 'This link is not valid.', true);
    if (typeof id !== 'string' || !ID_RE.test(id)) return fail(peer, 'bad-id', 'Invalid client id.', true);

    const members = rooms.get(roomId) ?? [];
    // The same page reconnecting (phone woke up, network blip) before we noticed its old
    // socket died: give it the old seat instead of counting it twice.
    const stale = members.findIndex((p) => p.id === id);
    if (stale !== -1) {
      const old = members[stale];
      old.room = null;
      old.ws.terminate();
      members[stale] = peer;
    } else if (members.length >= MAX_PEERS) {
      return fail(peer, 'room-full', 'Two devices are already using this link.', true);
    } else {
      members.push(peer);
    }
    peer.id = id;
    peer.room = roomId;
    rooms.set(roomId, members);
    send(peer, { type: 'joined', peers: members.length });

    if (members.length === MAX_PEERS) {
      const [first, second] = members;
      // The device that was waiting first makes the offer.
      send(first, { type: 'start', initiator: true, peerId: second.id });
      send(second, { type: 'start', initiator: false, peerId: first.id });
    }
  }

  function relay(peer: Peer, data: unknown) {
    if (!peer.room) return fail(peer, 'not-joined', 'Join a room first.');
    if (!data || typeof data !== 'object') return;
    for (const other of rooms.get(peer.room) ?? []) {
      if (other !== peer) send(other, { type: 'signal', data });
    }
  }

  function takeToken(peer: Peer): boolean {
    const now = Date.now();
    peer.tokens = Math.min(RATE_BURST, peer.tokens + ((now - peer.lastRefill) / 1000) * RATE_PER_SEC);
    peer.lastRefill = now;
    if (peer.tokens < 1) return false;
    peer.tokens -= 1;
    return true;
  }

  function onConnection(ws: WebSocket, ip: string) {
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    const peer: Peer = { ws, id: null, room: null, alive: true, tokens: RATE_BURST, lastRefill: Date.now() };
    peers.set(ws, peer);

    ws.on('pong', () => (peer.alive = true));
    ws.on('message', (raw, isBinary) => {
      peer.alive = true;
      if (isBinary) return;
      if (!takeToken(peer)) return fail(peer, 'rate-limited', 'Too many messages.', true);
      let msg: { type?: unknown; room?: unknown; id?: unknown; data?: unknown };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === 'join') join(peer, msg.room, msg.id);
      else if (msg.type === 'signal') relay(peer, msg.data);
      else if (msg.type === 'ping') send(peer, { type: 'pong' });
    });
    ws.on('close', () => {
      peers.delete(ws);
      leave(peer);
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left > 0) perIp.set(ip, left);
      else perIp.delete(ip);
    });
    ws.on('error', () => ws.terminate());
  }

  // Drop sockets that silently died (phone went to sleep, Wi-Fi changed).
  const heartbeat = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) {
        peer.ws.terminate();
        continue;
      }
      peer.alive = false;
      peer.ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    stats: () => ({ rooms: rooms.size, peers: peers.size }),
    close: () => {
      clearInterval(heartbeat);
      for (const ws of peers.keys()) ws.terminate();
      wss.close();
    },
  };
}
