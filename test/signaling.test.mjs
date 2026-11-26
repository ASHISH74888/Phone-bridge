import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import WebSocket from 'ws';
import { startServer } from './helpers.mjs';

let server;
before(async () => (server = await startServer()));
after(() => server?.stop());

/** A test client that records every message it gets. */
function client(headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers });
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) (waiters.splice(waiters.indexOf(w), 1), w.resolve(msg));
  });
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    inbox,
    opened,
    send: (m) => ws.send(JSON.stringify(m)),
    next(type, timeout = 3000) {
      const hit = inbox.find((m) => m.type === type && !m._seen);
      if (hit) return ((hit._seen = true), Promise.resolve(hit));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no ${type}`)), timeout);
        waiters.push({ match: (m) => m.type === type, resolve: (m) => (clearTimeout(t), (m._seen = true), resolve(m)) });
      });
    },
    closed: () => new Promise((r) => (ws.readyState === WebSocket.CLOSED ? r() : ws.once('close', r))),
  };
}

const ROOM = 'testroom_abcdefghijk';

test('pairs two peers, picks one initiator and relays signals both ways', async () => {
  const a = client();
  const b = client();
  await Promise.all([a.opened, b.opened]);
  a.send({ type: 'join', room: ROOM, id: 'peer-aaaa' });
  assert.equal((await a.next('joined')).peers, 1);
  b.send({ type: 'join', room: ROOM, id: 'peer-bbbb' });
  assert.equal((await b.next('joined')).peers, 2);

  const [sa, sb] = await Promise.all([a.next('start'), b.next('start')]);
  assert.deepEqual([sa.initiator, sa.peerId], [true, 'peer-bbbb']);
  assert.deepEqual([sb.initiator, sb.peerId], [false, 'peer-aaaa']);

  a.send({ type: 'signal', data: { hello: 'from a' } });
  assert.deepEqual((await b.next('signal')).data, { hello: 'from a' });
  b.send({ type: 'signal', data: { hello: 'from b' } });
  assert.deepEqual((await a.next('signal')).data, { hello: 'from b' });

  // a third device is turned away
  const c = client();
  await c.opened;
  c.send({ type: 'join', room: ROOM, id: 'peer-cccc' });
  assert.equal((await c.next('error')).code, 'room-full');
  await c.closed();

  // b's page reconnects with the same id: takes its seat back instead of being "full"
  const b2 = client();
  await b2.opened;
  b2.send({ type: 'join', room: ROOM, id: 'peer-bbbb' });
  assert.equal((await b2.next('joined')).peers, 2);
  assert.equal((await b2.next('start')).peerId, 'peer-aaaa');
  await b.closed();

  // leaving notifies the other side
  b2.ws.close();
  await a.next('peer-left');
  a.ws.close();
});

test('rejects bad room ids and foreign origins', async () => {
  const a = client();
  await a.opened;
  a.send({ type: 'join', room: 'short', id: 'peer-aaaa' });
  assert.equal((await a.next('error')).code, 'bad-room');
  await a.closed();

  const evil = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { origin: 'https://evil.example' } });
  const outcome = await new Promise((resolve) => {
    evil.once('open', () => resolve('open'));
    evil.once('error', () => resolve('rejected'));
    evil.once('unexpected-response', (_req, res) => resolve(`rejected ${res.statusCode}`));
  });
  assert.match(outcome, /^rejected/);
});

test('signals are not relayed before joining, and ice config is served', async () => {
  const a = client();
  await a.opened;
  a.send({ type: 'signal', data: { x: 1 } });
  assert.equal((await a.next('error')).code, 'not-joined');
  a.ws.close();

  const res = await fetch(`${server.url}/api/config`);
  const body = await res.json();
  assert.ok(body.iceServers[0].urls.some((u) => u.startsWith('stun:')));
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);

  const qr = await fetch(`${server.url}/api/qr?text=${encodeURIComponent('https://x.example/#r=abc')}`);
  assert.equal(qr.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.match(await qr.text(), /<svg/);
});
