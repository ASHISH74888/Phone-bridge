import { PeerLink } from './peer.js';
import { Signaling } from './signaling.js';
import { Transfer } from './transfer.js';
import { $, formatRate, formatSize, h, isApple, isMobile, kindOf, randomId } from './util.js';

const DEFAULT_ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
const SLOW_CONNECT_MS = 20_000;

// The room id lives after the "#", which browsers never send to a server.
const roomFromHash = () => new URLSearchParams(location.hash.slice(1)).get('r');
const ROOM_RE = /^[A-Za-z0-9_-]{16,64}$/;

window.addEventListener('hashchange', () => location.reload());

const show = (id, visible = true) => ($(`#${id}`).hidden = !visible);

function newLink() {
  location.hash = `r=${randomId(16)}`; // reloads via hashchange
}

$('#startBtn').addEventListener('click', newLink);
$('#freshBtn').addEventListener('click', newLink);
$('#retryBtn').addEventListener('click', () => location.reload());

const room = roomFromHash();
if (!room) {
  show('home');
  setStatus('Not connected');
} else if (!ROOM_RE.test(room)) {
  problem('This link is not complete. Ask for the link again, or create a new one.');
} else {
  start(room);
}

function setStatus(text, on = false) {
  const pill = $('#status');
  pill.textContent = text;
  pill.classList.toggle('on', on);
}

function problem(text) {
  show('home', false);
  show('session', false);
  show('problem');
  $('#problemText').textContent = text;
  setStatus('Not connected');
}

async function loadIceServers() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    const body = await res.json();
    return Array.isArray(body.iceServers) && body.iceServers.length ? body.iceServers : DEFAULT_ICE;
  } catch {
    return DEFAULT_ICE;
  }
}

async function start(roomId) {
  setStatus('Starting…');
  // Everything below runs synchronously after this, so the UI is fully wired before it shows.
  const iceServers = await loadIceServers();
  const transfer = new Transfer();
  show('session');

  // ----- invite link -----
  const link = `${location.origin}/#r=${roomId}`;
  $('#link').textContent = link;
  $('#qr').src = `/api/qr?text=${encodeURIComponent(link)}`;
  $('#copyBtn').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('#link'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      document.execCommand('copy');
    }
    flash($('#copyBtn'), 'Copied');
  });
  if (navigator.share && isMobile()) {
    show('shareBtn');
    $('#shareBtn').addEventListener('click', () =>
      navigator.share({ title: 'P2P Bridge', text: 'Open this to send photos and videos to each other:', url: link }).catch(() => {}),
    );
  }
  let inviteOpen = true;
  $('#toggleInvite').addEventListener('click', () => {
    inviteOpen = !inviteOpen;
    renderConnection();
  });
  $('#leaveBtn').addEventListener('click', () => {
    if (transfer.busy && !confirm('A transfer is running. Leave anyway?')) return;
    newLink();
  });

  // ----- connection -----
  const sig = new Signaling(roomId, randomId(12));
  const peer = new PeerLink(sig, iceServers);
  let info = null;
  let connectingSince = 0;
  let failures = 0;

  peer.addEventListener('open', (e) => {
    failures = 0;
    transfer.attach(e.detail, peer.pc?.sctp?.maxMessageSize);
  });
  peer.addEventListener('close', () => {
    info = null;
    transfer.detach();
  });
  peer.addEventListener('failed', () => failures++);
  peer.addEventListener('info', (e) => {
    info = e.detail;
    renderConnection();
  });
  peer.addEventListener('state', (e) => {
    if (e.detail === 'connecting') connectingSince = Date.now();
    if (e.detail === 'connected') inviteOpen = false;
    renderConnection();
  });
  sig.addEventListener('status', renderConnection);
  sig.addEventListener('peer-left', renderConnection);
  sig.addEventListener('error', (e) => {
    const { code, message } = e.detail;
    if (code === 'room-full') problem('Two devices are already connected with this link. Create a new link for another pair.');
    else if (code === 'bad-room') problem('This link is not valid. Create a new one.');
    else console.warn('[signaling]', code, message);
  });
  setInterval(renderConnection, 2000);

  function renderConnection() {
    const state = peer.state;
    const connected = state === 'connected';
    $('#connDot').className = `dot ${connected ? 'on' : state === 'connecting' ? 'busy' : ''}`;

    let text;
    let hint = '';
    if (connected) {
      text = 'Connected';
      setStatus('Connected', true);
    } else if (!sig.online) {
      text = 'Reaching the server…';
      hint = 'Check your internet connection.';
      setStatus('Offline');
    } else if (state === 'connecting') {
      text = 'Connecting to the other device…';
      setStatus('Connecting…');
      if (Date.now() - connectingSince > SLOW_CONNECT_MS || failures > 0) {
        hint =
          'This is taking long. One of the networks may block direct connections ' +
          '(some mobile carriers, office and college Wi-Fi). Try another network, e.g. home Wi-Fi, ' +
          'or set up a TURN relay on the server (see README).';
      }
    } else {
      text = 'Waiting for the other device';
      hint = 'Open the invite link on the other device.';
      setStatus('Waiting');
    }
    $('#connText').textContent = text;
    $('#connHint').textContent = hint;
    $('#connHint').hidden = !hint;

    show('connInfo', connected && Boolean(info));
    show('codeHint', connected && Boolean(info?.code));
    if (info) {
      $('#route').textContent =
        info.route === 'relay'
          ? 'Through a relay server (encrypted)'
          : info.route === 'local'
            ? 'Direct, same network'
            : 'Direct over the internet';
      $('#code').textContent = info.code ?? 'n/a (needs https)';
    }

    show('invite', !connected || inviteOpen);
    show('toggleInvite', connected);
    $('#toggleInvite').textContent = inviteOpen ? 'Hide invite link' : 'Show invite link';
    show('queueHint', !connected && transfer.outgoing.some((i) => i.status === 'queued'));
  }

  // ----- sending -----
  const queue = (files) => {
    if (files.length) transfer.send([...files]);
  };
  $('#pickMedia').addEventListener('change', (e) => {
    queue(e.target.files);
    e.target.value = '';
  });
  $('#pickAny').addEventListener('click', () => $('#pickAnyInput').click());
  $('#pickAnyInput').addEventListener('change', (e) => {
    queue(e.target.files);
    e.target.value = '';
  });
  const drop = $('#drop');
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) drop.classList.remove('over');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    queue(e.dataTransfer?.files ?? []);
  });
  $('#clearOut').addEventListener('click', () => {
    for (const item of [...transfer.outgoing]) {
      if (['sent', 'cancelled', 'failed'].includes(item.status)) removeOut(item);
    }
    syncOutControls();
  });

  const outRows = new Map();

  function removeOut(item) {
    transfer.removeOutgoing(item.id);
    outRows.get(item.id)?.remove();
    outRows.delete(item.id);
    if (item.url) URL.revokeObjectURL(item.url);
  }

  function syncOutControls() {
    show('clearOut', transfer.outgoing.some((i) => ['sent', 'cancelled', 'failed'].includes(i.status)));
  }

  transfer.addEventListener('outgoing', (e) => {
    const item = e.detail;
    let row = outRows.get(item.id);
    if (!row) {
      item.url = URL.createObjectURL(item.file);
      row = fileRow(item);
      outRows.set(item.id, row);
      $('#outList').append(row);
    }
    const pct = item.size ? Math.round((item.acked / item.size) * 100) : 100;
    const elapsed = (performance.now() - item.startedAt) / 1000;
    const status = {
      queued: peer.state === 'connected' ? 'Queued' : 'Waiting for the other device',
      sending: `Sending ${pct}%${elapsed > 1 ? ` · ${formatRate(item.acked / elapsed)}` : ''}`,
      waiting: `Sending ${pct}%`,
      sent: 'Sent ✓',
      cancelled: 'Cancelled',
      failed: `Failed: ${item.error ?? ''}`,
    }[item.status];
    updateRow(row, item, status, ['sending', 'waiting'].includes(item.status) ? pct : null, [
      ['queued', 'sending', 'waiting'].includes(item.status)
        ? h('button', { class: 'small', onclick: () => transfer.cancelOutgoing(item.id) }, 'Cancel')
        : h('button', { class: 'small', title: 'Remove from list', onclick: () => (removeOut(item), syncOutControls()) }, '✕'),
    ]);
    syncOutControls();
    renderConnection();
    activity();
  });

  // ----- receiving -----
  const inRows = new Map();
  const received = () => [...inRows.keys()].map((id) => receivedItems.get(id)).filter((i) => i?.status === 'done');
  const receivedItems = new Map();
  const useShareSheet = () => isMobile() && window.isSecureContext && typeof navigator.canShare === 'function';

  $('#saveHint').textContent = isApple()
    ? useShareSheet()
      ? 'Tap Save, then choose Save Image / Save Video to put it in Photos.'
      : 'Tap Download. The file goes to Files > Downloads. Open it there, then Share > Save Image / Save Video.'
    : isMobile()
      ? 'Saved files go to your Downloads or Gallery.'
      : 'Files are saved to your Downloads folder.';

  function syncInControls() {
    const done = received();
    show('inEmpty', inRows.size === 0);
    show('saveHint', inRows.size > 0);
    show('saveAll', done.length > 1);
    $('#saveAll').textContent = `Save all ${done.length}`;
  }

  $('#saveAll').addEventListener('click', (e) => save(received(), e.currentTarget));

  function removeIn(item) {
    inRows.get(item.id)?.remove();
    inRows.delete(item.id);
    receivedItems.delete(item.id);
    if (item.url) URL.revokeObjectURL(item.url);
    item.file = null;
    syncInControls();
  }

  transfer.addEventListener('incoming', (e) => {
    const item = e.detail;
    let row = inRows.get(item.id);
    if (!row) {
      row = fileRow(item);
      inRows.set(item.id, row);
      receivedItems.set(item.id, item);
      $('#inList').prepend(row);
    }
    if (item.status === 'done' && !item.url) item.url = URL.createObjectURL(item.file);
    const pct = item.size ? Math.round((item.received / item.size) * 100) : 100;
    const elapsed = (performance.now() - item.startedAt) / 1000;
    const status = {
      receiving: `Receiving ${pct}%${elapsed > 1 ? ` · ${formatRate(item.received / elapsed)}` : ''}`,
      done: item.saved ? 'Saved ✓' : 'Received ✓',
      cancelled: 'Cancelled',
      interrupted: 'Interrupted. The sender will retry when reconnected.',
      failed: `Failed: ${item.error ?? ''}`,
    }[item.status];
    const actions = [];
    if (item.status === 'receiving') {
      actions.push(h('button', { class: 'small', onclick: () => transfer.cancelIncoming(item.id) }, 'Cancel'));
    } else {
      if (item.status === 'done') {
        const label = useShareSheet() ? 'Save' : 'Download';
        actions.push(h('button', { class: 'small primary', onclick: (ev) => save([item], ev.currentTarget) }, label));
      }
      actions.push(h('button', { class: 'small', title: 'Remove from list', onclick: () => removeIn(item) }, '✕'));
    }
    updateRow(row, item, status, item.status === 'receiving' ? pct : null, actions);
    syncInControls();
    activity();
  });

  async function save(items, button) {
    if (!items.length) return;
    const files = items.map((i) => i.file);
    const markSaved = () => {
      for (const item of items) {
        item.saved = true;
        transfer.emit('incoming', item);
      }
    };
    if (useShareSheet() && navigator.canShare({ files })) {
      try {
        await navigator.share({ files });
        markSaved();
        return;
      } catch (err) {
        if (err.name === 'AbortError') return; // user closed the share sheet
        if (err.name === 'NotAllowedError' && items.length > 1) {
          flash(button, 'Too many at once. Save one by one');
          return;
        }
        // anything else: fall back to a normal download
      }
    }
    items.forEach((item, i) => {
      setTimeout(() => {
        const a = h('a', { href: item.url, download: item.name });
        document.body.append(a);
        a.click();
        a.remove();
      }, i * 400);
    });
    markSaved();
  }

  // ----- keep the phone awake and warn before leaving mid-transfer -----
  let wakeLock = null;
  async function activity() {
    const busy = transfer.busy;
    if (busy && !wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => (wakeLock = null));
      } catch {
        // not allowed (low battery mode etc.)
      }
    } else if (!busy && wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      sig.nudge();
      activity();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    const unsaved = received().some((i) => !i.saved);
    if (transfer.busy || unsaved) e.preventDefault();
  });

  sig.connect();
  renderConnection();
}

// ----- rows -----
const ICON = { image: '🖼️', video: '🎞️', other: '📄' };

function fileRow(item) {
  return h(
    'li',
    {},
    h('div', { class: 'thumb' }, ICON[kindOf(item.type)]),
    h(
      'div',
      { class: 'meta' },
      h('b', { title: item.name }, item.name),
      h('span', { class: 'sub' }),
      h('div', { class: 'bar', hidden: true }, h('i')),
    ),
    h('div', { class: 'row-actions' }),
  );
}

function setThumb(row, item) {
  const thumb = $('.thumb', row);
  const kind = kindOf(item.type);
  if (kind === 'image') {
    const img = h('img', { src: item.url, alt: '' });
    img.addEventListener('load', () => thumb.replaceChildren(img)); // HEIC on Windows won't load: keep the icon
  } else if (kind === 'video') {
    const video = h('video', { src: `${item.url}#t=0.1`, preload: 'metadata', muted: true, playsinline: true });
    video.addEventListener('loadeddata', () => thumb.replaceChildren(video));
  }
}

function updateRow(row, item, status, pct, actions) {
  if (!row.dataset.thumb && item.url) {
    row.dataset.thumb = '1';
    setThumb(row, item);
  }
  $('.sub', row).textContent = `${formatSize(item.size)} · ${status}`;
  const bar = $('.bar', row);
  bar.hidden = pct === null;
  if (pct !== null) $('i', bar).style.width = `${pct}%`;
  row.classList.toggle('failed', item.status === 'failed');
  $('.row-actions', row).replaceChildren(...actions);
}

function flash(button, text) {
  const idle = button.dataset.idle ?? button.textContent;
  button.dataset.idle = idle;
  button.textContent = text;
  setTimeout(() => (button.textContent = idle), 1800);
}
