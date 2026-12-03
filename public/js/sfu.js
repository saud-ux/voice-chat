// Thin client for Cloudflare Realtime SFU, called through our Worker (/api/sfu/*).
// One SfuConnection = one RTCPeerConnection = one SFU session.
// Every mutation on a session runs through a queue, as the SFU requires.

// The private-link token: voice is only for people with an account.
const token = () => { try { return JSON.parse(localStorage.getItem('majlis:token') || 'null') || ''; } catch { return ''; } };

async function api(path, method, body) {
  const res = await fetch(`/api/sfu/${path}`, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), 'x-majlis-token': token() },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || data?.errorCode) {
    const err = new Error(data?.errorDescription || data?.errorCode || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.errorCode;
    throw err;
  }
  return data;
}

function gatherCandidates(pc, timeout = 2000) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

// Rewrites the Opus settings of audio sections in an SDP.
// byMid: { [mid]: { bitrate, stereo } } — or `all` to apply the same settings to every audio section.
function setParams(existing, params) {
  const map = new Map(
    existing.split(';').map((kv) => kv.trim()).filter(Boolean).map((kv) => {
      const i = kv.indexOf('=');
      return i < 0 ? [kv, ''] : [kv.slice(0, i), kv.slice(i + 1)];
    }),
  );
  for (const [k, v] of Object.entries(params)) map.set(k, String(v));
  return [...map].map(([k, v]) => (v === '' ? k : `${k}=${v}`)).join(';');
}

export function tuneOpus(sdp, byMid, all) {
  return sdp
    .split(/(?=^m=)/m)
    .map((section) => {
      if (!section.startsWith('m=audio')) return section;
      const mid = (section.match(/^a=mid:([^\r\n]+)/m) || [])[1];
      const opts = byMid ? byMid[mid] : all;
      if (!opts) return section;
      const pt = (section.match(/^a=rtpmap:(\d+) opus\/48000/im) || [])[1];
      if (!pt) return section;
      const params = {
        useinbandfec: 1, // repairs lost packets
        usedtx: 0, // keep a steady stream, no "pumping" between words
        maxplaybackrate: 48000, // full band
        'sprop-maxcapturerate': 48000,
        ...(opts.bitrate ? { maxaveragebitrate: opts.bitrate } : {}),
        ...(opts.stereo ? { stereo: 1, 'sprop-stereo': 1 } : {}),
      };
      const fmtp = new RegExp(`^a=fmtp:${pt} ([^\\r\\n]*)`, 'm');
      if (fmtp.test(section)) return section.replace(fmtp, (_, p) => `a=fmtp:${pt} ${setParams(p, params)}`);
      return section.replace(new RegExp(`^(a=rtpmap:${pt} [^\\r\\n]*)`, 'm'), `$1\r\na=fmtp:${pt} ${setParams('', params)}`);
    })
    .join('');
}

export class SfuConnection {
  constructor(iceServers) {
    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    this.sessionId = null;
    this.closed = false;
    this.queue = Promise.resolve();
    this.trackHandlers = new Map(); // mid -> (track) => void
    this.pc.addEventListener('track', (e) => {
      const handler = this.trackHandlers.get(e.transceiver.mid);
      if (handler) handler(e.track);
    });
  }

  enqueue(fn) {
    const run = this.queue.then(() => {
      if (this.closed) throw new Error('connection closed');
      return fn();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async ensureSession() {
    if (this.sessionId) return;
    const data = await api('sessions/new', 'POST');
    this.sessionId = data.sessionId;
  }

  /** Publish local tracks. items: [{ track, name, encodings?, opus? }]. Resolves to transceivers. */
  publish(items) {
    return this.enqueue(async () => {
      await this.ensureSession();
      const transceivers = items.map((it) =>
        this.pc.addTransceiver(it.track, {
          direction: 'sendonly',
          ...(it.encodings ? { sendEncodings: it.encodings } : {}),
        }),
      );
      await this.pc.setLocalDescription(await this.pc.createOffer());
      await gatherCandidates(this.pc);
      const data = await api(`sessions/${this.sessionId}/tracks/new`, 'POST', {
        sessionDescription: { type: 'offer', sdp: this.pc.localDescription.sdp },
        tracks: transceivers.map((t, i) => ({ location: 'local', mid: t.mid, trackName: items[i].name })),
      });
      // The SFU's answer decides how our browser encodes: ask for high-quality Opus.
      const opusByMid = {};
      transceivers.forEach((t, i) => { if (items[i].opus) opusByMid[t.mid] = items[i].opus; });
      const answer = data.sessionDescription;
      if (answer?.sdp && Object.keys(opusByMid).length) answer.sdp = tuneOpus(answer.sdp, opusByMid);
      await this.pc.setRemoteDescription(answer);
      const failed = (data.tracks || []).find((t) => t.errorCode);
      if (failed) throw new Error(failed.errorDescription || failed.errorCode);
      return transceivers;
    });
  }

  /** Stop publishing the given transceivers. */
  unpublish(transceivers) {
    return this.closeTransceivers(transceivers);
  }

  /**
   * Pull remote tracks. wants: [{ sessionId, trackName, onTrack }].
   * Resolves to [{ ok, mid, error }] in the same order.
   */
  pull(wants) {
    return this.enqueue(async () => {
      await this.ensureSession();
      const data = await api(`sessions/${this.sessionId}/tracks/new`, 'POST', {
        tracks: wants.map((w) => ({
          location: 'remote',
          sessionId: w.sessionId,
          trackName: w.trackName,
          // Prefer the asked-for layer (full size unless told), and drop to smaller ones when this
          // viewer's bandwidth can't keep up or the sender stops a layer.
          ...(w.simulcast ? { simulcast: { preferredRid: w.rid || 'f', priorityOrdering: 'asciibetical', ridNotAvailable: 'asciibetical' } } : {}),
        })),
      });
      const returned = data.tracks || [];
      const results = wants.map((w, i) => {
        const r =
          returned.find((t) => t.sessionId === w.sessionId && t.trackName === w.trackName) || returned[i];
        if (!r || r.errorCode || !r.mid) return { ok: false, error: r?.errorDescription || r?.errorCode || 'no track' };
        this.trackHandlers.set(r.mid, w.onTrack);
        return { ok: true, mid: r.mid };
      });
      if (data.requiresImmediateRenegotiation && data.sessionDescription) {
        await this.pc.setRemoteDescription(data.sessionDescription);
        const answer = await this.pc.createAnswer();
        // Accept stereo and full-band Opus so screen-share audio and voices play at full quality.
        answer.sdp = tuneOpus(answer.sdp, null, { stereo: true, bitrate: 510000 });
        await this.pc.setLocalDescription(answer);
        await gatherCandidates(this.pc);
        await api(`sessions/${this.sessionId}/renegotiate`, 'PUT', {
          sessionDescription: { type: 'answer', sdp: this.pc.localDescription.sdp },
        });
      }
      return results;
    });
  }

  /** Stop receiving the tracks with these mids. */
  closeMids(mids) {
    const transceivers = this.pc.getTransceivers().filter((t) => mids.includes(t.mid));
    mids.forEach((mid) => this.trackHandlers.delete(mid));
    return this.closeTransceivers(transceivers);
  }

  closeTransceivers(transceivers) {
    return this.enqueue(async () => {
      const live = transceivers.filter((t) => t.mid && !t.stopped && t.currentDirection !== 'stopped');
      if (!live.length || !this.sessionId) return;
      const mids = live.map((t) => t.mid);
      live.forEach((t) => t.stop());
      try {
        await this.pc.setLocalDescription(await this.pc.createOffer());
        await gatherCandidates(this.pc);
        const data = await api(`sessions/${this.sessionId}/tracks/close`, 'PUT', {
          tracks: mids.map((mid) => ({ mid })),
          sessionDescription: { type: 'offer', sdp: this.pc.localDescription.sdp },
          force: false,
        });
        if (data.sessionDescription) await this.pc.setRemoteDescription(data.sessionDescription);
      } catch (err) {
        console.warn('negotiated close failed, forcing', err);
        if (this.pc.signalingState === 'have-local-offer') {
          try { await this.pc.setLocalDescription({ type: 'rollback' }); } catch {}
        }
        await api(`sessions/${this.sessionId}/tracks/close`, 'PUT', {
          tracks: mids.map((mid) => ({ mid })),
          force: true,
        }).catch(() => {});
      }
    });
  }

  /** Resolves once the connection to the SFU is up; rejects after `timeout` ms or on failure. */
  waitConnected(timeout = 15000) {
    const pc = this.pc;
    if (pc.connectionState === 'connected') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (err) => {
        clearTimeout(timer);
        pc.removeEventListener('connectionstatechange', check);
        err ? reject(err) : resolve();
      };
      const check = () => {
        if (pc.connectionState === 'connected') done();
        else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') done(new Error(`connection ${pc.connectionState}`));
      };
      const timer = setTimeout(() => done(new Error('connection timeout')), timeout);
      pc.addEventListener('connectionstatechange', check);
    });
  }

  /** Round-trip time in ms of the active network path, or null. */
  async rtt() {
    try {
      const stats = await this.pc.getStats();
      let rtt = null;
      stats.forEach((s) => {
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded' && s.currentRoundTripTime != null) {
          rtt = Math.round(s.currentRoundTripTime * 1000);
        }
      });
      return rtt;
    } catch {
      return null;
    }
  }

  close() {
    this.closed = true;
    this.trackHandlers.clear();
    try { this.pc.close(); } catch {}
  }
}
