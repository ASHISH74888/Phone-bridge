/**
 * WebSocket connection to the signaling server. Reconnects on its own (phones drop
 * sockets when the screen locks) and re-joins the room every time.
 *
 * Events: 'status' ({ online }), 'joined', 'start', 'signal', 'peer-left', 'error'
 * (each CustomEvent's detail is the server message).
 */
export class Signaling extends EventTarget {
  constructor(room, clientId) {
    super();
    this.room = room;
    this.clientId = clientId;
    this.ws = null;
    this.closed = false;
    this.retry = 0;
    this.timer = null;
    this.online = false;
  }

  connect() {
    if (this.closed) return;
    clearTimeout(this.timer);
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ type: 'join', room: this.room, id: this.clientId }));
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.type === 'joined') this.setOnline(true);
      if (msg.type === 'error' && ['room-full', 'bad-room'].includes(msg.code)) this.closed = true; // retrying won't help
      this.dispatchEvent(new CustomEvent(msg.type, { detail: msg }));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.setOnline(false);
      if (this.closed) return;
      // 0.5s, 1s, 2s, 4s ... up to 10s
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }

  /** Reconnect right away (e.g. the page became visible again). */
  nudge() {
    if (this.closed) return;
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.retry = 0;
      this.connect();
    }
  }

  setOnline(online) {
    if (this.online === online) return;
    this.online = online;
    this.dispatchEvent(new CustomEvent('status', { detail: { online } }));
  }

  signal(data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'signal', data }));
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }
}
