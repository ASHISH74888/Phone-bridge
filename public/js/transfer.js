import { mimeFor, randomId } from './util.js';

/**
 * File transfer over one ordered, reliable RTCDataChannel. Works in both directions at once.
 *
 * Text frames (JSON):
 *   { t: 'file', id, name, size, type, lastModified }  a file starts; binary chunks follow
 *   { t: 'eof', id }                                    all chunks of that file were sent
 *   { t: 'ack', id, bytes }                             receiver progress (drives the sender's bar)
 *   { t: 'done', id }                                   receiver has the whole file
 *   { t: 'cancel', id }                                 either side gives up on a file
 * Binary frames: chunks of the file announced by the last 'file' frame.
 *
 * If the link drops, unfinished outgoing files go back in the queue and start again from
 * the beginning once a new link opens. Partial incoming files are discarded.
 *
 * Events (CustomEvent, detail = item): 'outgoing' (added or changed), 'incoming' (added or changed)
 * Outgoing status: queued | sending | waiting | sent | cancelled | failed
 * Incoming status: receiving | done | cancelled | interrupted | failed
 */

const READ_BLOCK = 1024 * 1024; // read the file 1 MB at a time
const HIGH_WATER = 1024 * 1024; // pause sending when this much is buffered
const LOW_WATER = 256 * 1024;
const FLUSH_BYTES = 16 * 1024 * 1024; // merge received chunks into a Blob every 16 MB
const ACK_EVERY = 512 * 1024;

class Interrupted extends Error {}

export class Transfer extends EventTarget {
  constructor() {
    super();
    this.dc = null;
    this.chunkSize = 16 * 1024;
    this.outgoing = [];
    this.sending = null;
    this.incoming = null; // file currently being received
  }

  /** Use a newly opened data channel. */
  attach(dc, maxMessageSize) {
    if (this.dc === dc) return;
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    // 64 KB chunks when both browsers allow it; 16 KB is the safe minimum everywhere.
    this.chunkSize = Number(maxMessageSize) >= 64 * 1024 ? 64 * 1024 : 16 * 1024;
    dc.addEventListener('message', (e) => this.onMessage(e.data));
    this.pump();
  }

  /** The data channel closed. */
  detach() {
    this.dc = null;
    for (const item of this.outgoing) {
      if (item.status === 'sending' || item.status === 'waiting') {
        item.status = 'queued';
        item.acked = 0;
        this.emit('outgoing', item);
      }
    }
    const inc = this.incoming;
    if (inc) {
      this.incoming = null;
      if (!inc.discard) {
        inc.status = 'interrupted';
        inc.parts = inc.chunks = [];
        this.emit('incoming', inc);
      }
    }
  }

  get busy() {
    return Boolean(this.sending || this.incoming || this.outgoing.some((i) => i.status === 'queued' && this.dc));
  }

  emit(type, item) {
    this.dispatchEvent(new CustomEvent(type, { detail: item }));
  }

  ctrl(msg) {
    if (this.dc?.readyState !== 'open') throw new Interrupted();
    this.dc.send(JSON.stringify(msg));
  }

  /** Queue files to send. They go out one after another as soon as a link is open. */
  send(files) {
    for (const file of files) {
      const item = {
        id: randomId(9),
        file,
        name: file.name || 'file',
        size: file.size,
        type: mimeFor(file.name || '', file.type),
        status: 'queued',
        acked: 0,
        startedAt: 0,
      };
      this.outgoing.push(item);
      this.emit('outgoing', item);
    }
    this.pump();
  }

  cancelOutgoing(id) {
    const item = this.outgoing.find((i) => i.id === id);
    if (!item) return;
    if (item.status === 'queued') {
      item.status = 'cancelled';
      this.emit('outgoing', item);
    } else if (item.status === 'sending') {
      item.cancelRequested = true; // the send loop stops and tells the other side
    }
  }

  removeOutgoing(id) {
    this.cancelOutgoing(id);
    this.outgoing = this.outgoing.filter((i) => i.id !== id || i.status === 'sending');
  }

  cancelIncoming(id) {
    const inc = this.incoming;
    if (!inc || inc.id !== id || inc.discard) return;
    inc.discard = true;
    inc.status = 'cancelled';
    inc.parts = inc.chunks = [];
    try {
      this.ctrl({ t: 'cancel', id });
    } catch {}
    this.emit('incoming', inc);
  }

  pump() {
    if (this.sending || this.dc?.readyState !== 'open') return;
    const next = this.outgoing.find((i) => i.status === 'queued');
    if (next) this.sendFile(next);
  }

  async sendFile(item) {
    const dc = this.dc;
    this.sending = item;
    item.status = 'sending';
    item.acked = 0;
    item.cancelRequested = false;
    item.startedAt = performance.now();
    this.emit('outgoing', item);
    try {
      this.ctrl({ t: 'file', id: item.id, name: item.name, size: item.size, type: item.type, lastModified: item.file.lastModified });
      let offset = 0;
      while (offset < item.size && !item.cancelRequested) {
        const block = await item.file.slice(offset, offset + READ_BLOCK).arrayBuffer();
        for (let p = 0; p < block.byteLength; p += this.chunkSize) {
          if (this.dc !== dc || dc.readyState !== 'open') throw new Interrupted();
          if (dc.bufferedAmount > HIGH_WATER) await waitForDrain(dc);
          dc.send(block.slice(p, p + this.chunkSize));
        }
        offset += block.byteLength;
      }
      if (item.cancelRequested) {
        this.ctrl({ t: 'cancel', id: item.id });
        item.status = 'cancelled';
      } else {
        this.ctrl({ t: 'eof', id: item.id });
        if (item.status === 'sending') item.status = 'waiting'; // until the receiver confirms
      }
    } catch (err) {
      if (err instanceof Interrupted || this.dc !== dc) {
        if (item.status !== 'cancelled') item.status = 'queued';
      } else {
        item.status = 'failed';
        item.error = err?.message || 'Could not read the file';
      }
    } finally {
      this.sending = null;
      this.emit('outgoing', item);
      this.pump();
    }
  }

  onMessage(data) {
    if (typeof data !== 'string') return this.onChunk(data);
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const out = this.outgoing.find((i) => i.id === msg.id);
    switch (msg.t) {
      case 'file': {
        const size = Number(msg.size);
        if (!Number.isSafeInteger(size) || size < 0) return;
        const name = String(msg.name ?? 'file').slice(0, 255) || 'file';
        this.incoming = {
          id: String(msg.id),
          name,
          size,
          type: mimeFor(name, typeof msg.type === 'string' ? msg.type : ''),
          lastModified: Number(msg.lastModified) || Date.now(),
          received: 0,
          parts: [],
          chunks: [],
          chunkBytes: 0,
          lastAck: 0,
          status: 'receiving',
          startedAt: performance.now(),
          discard: false,
          file: null,
        };
        this.emit('incoming', this.incoming);
        break;
      }
      case 'eof':
        if (this.incoming?.id === msg.id) this.finishIncoming();
        break;
      case 'cancel':
        if (this.incoming?.id === msg.id) {
          const inc = this.incoming;
          this.incoming = null;
          if (!inc.discard) {
            inc.status = 'cancelled';
            inc.parts = inc.chunks = [];
            this.emit('incoming', inc);
          }
        } else if (out && ['sending', 'waiting'].includes(out.status)) {
          // The receiver declined this file.
          out.cancelRequested = true;
          if (out.status === 'waiting') {
            out.status = 'cancelled';
            this.emit('outgoing', out);
          }
        }
        break;
      case 'ack':
        if (out && ['sending', 'waiting'].includes(out.status)) {
          out.acked = Math.min(out.size, Number(msg.bytes) || 0);
          this.emit('outgoing', out);
        }
        break;
      case 'done':
        if (out && out.status !== 'cancelled') {
          out.acked = out.size;
          out.status = 'sent';
          out.finishedAt = performance.now();
          this.emit('outgoing', out);
        }
        break;
    }
  }

  onChunk(buffer) {
    const inc = this.incoming;
    if (!inc || inc.discard) return;
    inc.chunks.push(buffer);
    inc.received += buffer.byteLength;
    inc.chunkBytes += buffer.byteLength;
    // Merging into Blobs lets the browser move data out of JS memory (to disk on desktop).
    if (inc.chunkBytes >= FLUSH_BYTES) this.flush(inc);
    if (inc.received - inc.lastAck >= ACK_EVERY) {
      inc.lastAck = inc.received;
      try {
        this.ctrl({ t: 'ack', id: inc.id, bytes: inc.received });
      } catch {}
      this.emit('incoming', inc);
    }
  }

  flush(inc) {
    if (!inc.chunks.length) return;
    inc.parts.push(new Blob(inc.chunks));
    inc.chunks = [];
    inc.chunkBytes = 0;
  }

  finishIncoming() {
    const inc = this.incoming;
    this.incoming = null;
    if (inc.discard) return;
    this.flush(inc);
    if (inc.received !== inc.size) {
      inc.status = 'failed';
      inc.error = `Got ${inc.received} of ${inc.size} bytes`;
      inc.parts = [];
    } else {
      inc.file = new File(inc.parts, inc.name, { type: inc.type, lastModified: inc.lastModified });
      inc.parts = [];
      inc.status = 'done';
      inc.finishedAt = performance.now();
      try {
        this.ctrl({ t: 'done', id: inc.id });
      } catch {}
    }
    this.emit('incoming', inc);
  }
}

function waitForDrain(dc) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearInterval(poll);
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Interrupted());
    };
    // Safety net in case a browser misses the event.
    const poll = setInterval(() => {
      if (dc.readyState !== 'open') onClose();
      else if (dc.bufferedAmount <= LOW_WATER) onLow();
    }, 100);
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}
