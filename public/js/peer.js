import { randomId } from './util.js';

/**
 * One WebRTC connection to the other device, rebuilt as needed.
 *
 * - The server picks an initiator. Only the initiator makes offers, so the two sides never collide.
 * - Every negotiation has a session id (sid). Messages from an older negotiation are ignored.
 * - If the connection drops while both devices are still around, the initiator starts a new one.
 *
 * Events: 'state' (detail: 'waiting' | 'connecting' | 'connected'), 'open' (detail: RTCDataChannel),
 *         'close', 'info' (detail: { route, code })
 */
export class PeerLink extends EventTarget {
  constructor(signaling, iceServers) {
    super();
    this.sig = signaling;
    this.iceServers = iceServers;
    this.pc = null;
    this.dc = null;
    this.sid = null;
    this.peerId = null;
    this.initiator = false;
    this.peerPresent = false;
    this.pendingCandidates = [];
    this.retryTimer = null;
    this.disconnectTimer = null;
    this.state = 'waiting';

    signaling.addEventListener('start', (e) => this.onStart(e.detail));
    signaling.addEventListener('signal', (e) => this.onSignal(e.detail.data).catch((err) => console.warn('[rtc] signal', err)));
    signaling.addEventListener('peer-left', () => {
      // The other side's signaling socket went away. Keep a working WebRTC link:
      // phones often drop the socket but the direct connection survives.
      this.peerPresent = false;
      if (!this.isOpen()) this.setState('waiting');
    });
  }

  isOpen() {
    return this.dc?.readyState === 'open';
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.dispatchEvent(new CustomEvent('state', { detail: state }));
  }

  onStart({ initiator, peerId }) {
    this.peerPresent = true;
    const samePeer = peerId === this.peerId && this.isOpen();
    this.initiator = initiator;
    this.peerId = peerId;
    if (samePeer) return; // only the signaling socket reconnected; the direct link is fine
    this.reset();
    this.setState('connecting');
    if (initiator) this.connect();
  }

  reset() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.disconnectTimer);
    const wasOpen = this.isOpen();
    if (this.dc) {
      this.dc.onopen = this.dc.onclose = null;
      try {
        this.dc.close();
      } catch {}
    }
    if (this.pc) {
      this.pc.onicecandidate = this.pc.onconnectionstatechange = this.pc.ondatachannel = null;
      try {
        this.pc.close();
      } catch {}
    }
    this.pc = null;
    this.dc = null;
    this.sid = null;
    this.pendingCandidates = [];
    if (wasOpen) this.dispatchEvent(new Event('close'));
  }

  /** Called on the initiator after a failure: try again if the other device is still there. */
  scheduleRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.isOpen()) return;
      this.reset();
      if (this.peerPresent && this.initiator) {
        this.setState('connecting');
        this.connect();
      } else {
        this.setState('waiting');
      }
    }, 1000);
  }

  createPc() {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.onicecandidate = (e) => {
      if (e.candidate) this.sig.signal({ sid: this.sid, candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        clearTimeout(this.disconnectTimer);
        this.reportInfo();
      } else if (s === 'disconnected') {
        // Often recovers by itself (Wi-Fi hiccup). Give it a few seconds.
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = setTimeout(() => {
          if (pc === this.pc && pc.connectionState !== 'connected') this.fail();
        }, 8000);
      } else if (s === 'failed') {
        this.fail();
      }
    };
    pc.ondatachannel = (e) => this.setupChannel(e.channel);
    this.pc = pc;
    return pc;
  }

  fail() {
    const wasOpen = this.isOpen();
    this.reset();
    if (!wasOpen) this.dispatchEvent(new Event('failed'));
    this.setState(this.peerPresent ? 'connecting' : 'waiting');
    if (this.initiator) this.scheduleRetry();
  }

  setupChannel(dc) {
    this.dc = dc;
    dc.binaryType = 'arraybuffer';
    let opened = false;
    // A channel from ondatachannel can already be open and still fire 'open' later: handle once.
    dc.onopen = () => {
      if (opened || dc !== this.dc) return;
      opened = true;
      this.setState('connected');
      this.dispatchEvent(new CustomEvent('open', { detail: dc }));
    };
    dc.onclose = () => {
      if (dc !== this.dc) return;
      this.dispatchEvent(new Event('close'));
      this.dc = null;
      this.setState(this.peerPresent ? 'connecting' : 'waiting');
      if (this.initiator) this.scheduleRetry();
    };
    if (dc.readyState === 'open') dc.onopen();
  }

  async connect() {
    this.sid = randomId(8);
    const sid = this.sid;
    const pc = this.createPc();
    this.setupChannel(pc.createDataChannel('files', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    if (this.sid !== sid) return;
    this.sig.signal({ sid, description: pc.localDescription.toJSON() });
  }

  async onSignal(data) {
    if (!data || typeof data !== 'object') return;
    const { sid, description, candidate } = data;

    if (description?.type === 'offer') {
      if (this.initiator) return; // only the initiator offers; ignore stray offers
      this.reset();
      this.sid = sid;
      this.setState('connecting');
      const pc = this.createPc();
      await pc.setRemoteDescription(description);
      await this.flushCandidates();
      await pc.setLocalDescription(await pc.createAnswer());
      if (this.sid !== sid) return;
      this.sig.signal({ sid, description: pc.localDescription.toJSON() });
      return;
    }

    if (sid !== this.sid || !this.pc) return; // from an older attempt

    if (description?.type === 'answer') {
      if (this.pc.signalingState !== 'have-local-offer') return;
      await this.pc.setRemoteDescription(description);
      await this.flushCandidates();
    } else if (candidate) {
      if (!this.pc.remoteDescription) this.pendingCandidates.push(candidate);
      else await this.pc.addIceCandidate(candidate).catch(() => {});
    }
  }

  async flushCandidates() {
    const list = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const c of list) await this.pc?.addIceCandidate(c).catch(() => {});
  }

  /** How the connection is routed, plus a code both screens should show. */
  async reportInfo() {
    const pc = this.pc;
    if (!pc) return;
    let route = 'direct';
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair) {
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
        });
      }
      const local = pair && stats.get(pair.localCandidateId);
      const remote = pair && stats.get(pair.remoteCandidateId);
      if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') route = 'relay';
      else if (local?.candidateType === 'host' && remote?.candidateType === 'host') route = 'local';
    } catch {
      // stats unavailable; keep the default
    }
    const code = await verificationCode(pc).catch(() => null);
    if (pc === this.pc) this.dispatchEvent(new CustomEvent('info', { detail: { route, code } }));
  }
}

/**
 * A 6-digit code from both sides' DTLS certificate fingerprints. If the two screens show
 * the same code, nobody (not even the signaling server) sits in the middle of the link.
 */
async function verificationCode(pc) {
  const fingerprint = (sdp) => sdp?.match(/a=fingerprint:\S+ ([0-9A-F:]+)/i)?.[1]?.toUpperCase();
  const a = fingerprint(pc.localDescription?.sdp);
  const b = fingerprint(pc.remoteDescription?.sdp);
  if (!a || !b) return null;
  const input = new TextEncoder().encode([a, b].sort().join('|'));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const n = ((hash[0] << 16) | (hash[1] << 8) | hash[2]) % 1_000_000;
  const s = String(n).padStart(6, '0');
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}
