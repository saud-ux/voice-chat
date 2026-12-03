// A tiny in-browser stand-in for Cloudflare Realtime SFU, used only by tests.
// It answers the same HTTP API shape and relays tracks between peer connections.
window.fakeSfu = (() => {
  const sessions = {};
  const sources = {};
  let n = 0;
  const gather = (pc) => new Promise((res) => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, 2000);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
  const desc = (pc) => ({ type: pc.localDescription.type, sdp: pc.localDescription.sdp });
  // The real SFU accepts simulcast; this stand-in declines it, so the browser sends one layer.
  const noSimulcast = (d) => ({ type: d.type, sdp: d.sdp.replace(/^a=(simulcast|rid):[^\r\n]*\r?\n/gm, '') });
  const requests = [];
  async function handle(method, path, body) {
    requests.push({ method, path, body });
    if (path === 'sessions/new') {
      const id = `s${++n}`;
      sessions[id] = new RTCPeerConnection();
      return { sessionId: id };
    }
    const m = path.match(/^sessions\/([^/]+)\/(.+)$/);
    const pc = sessions[m[1]];
    if (!pc) return { errorCode: 'session_not_found' };
    const op = m[2];
    if (op === 'tracks/new' && body.sessionDescription) {
      await pc.setRemoteDescription(noSimulcast(body.sessionDescription));
      await pc.setLocalDescription(await pc.createAnswer());
      await gather(pc);
      for (const t of body.tracks) {
        const tr = pc.getTransceivers().find((x) => x.mid === t.mid);
        sources[`${m[1]}/${t.trackName}`] = tr.receiver.track;
        // Chrome only pulls remote audio through its pipeline when something plays it.
        if (tr.receiver.track.kind === 'audio') {
          const el = new Audio();
          el.srcObject = new MediaStream([tr.receiver.track]);
          el.play().catch(() => {});
          (window.__sinks ||= []).push(el);
        }
      }
      return { sessionDescription: desc(pc), tracks: body.tracks.map((t) => ({ mid: t.mid, trackName: t.trackName })) };
    }
    if (op === 'tracks/new') {
      const added = body.tracks.map((t) => {
        const src = sources[`${t.sessionId}/${t.trackName}`];
        if (!src) return { t, err: true };
        return { t, tr: pc.addTransceiver(src, { direction: 'sendonly' }) };
      });
      await pc.setLocalDescription(await pc.createOffer());
      await gather(pc);
      return {
        requiresImmediateRenegotiation: true,
        sessionDescription: desc(pc),
        tracks: added.map((a) => a.err
          ? { sessionId: a.t.sessionId, trackName: a.t.trackName, errorCode: 'not_found' }
          : { mid: a.tr.mid, sessionId: a.t.sessionId, trackName: a.t.trackName }),
      };
    }
    if (op === 'renegotiate') {
      await pc.setRemoteDescription(body.sessionDescription);
      return {};
    }
    if (op === 'tracks/close') {
      if (body.force) return { tracks: body.tracks };
      await pc.setRemoteDescription(noSimulcast(body.sessionDescription));
      await pc.setLocalDescription(await pc.createAnswer());
      await gather(pc);
      return { sessionDescription: desc(pc), tracks: body.tracks };
    }
    return { errorCode: 'bad_op' };
  }
  return { handle, sessions, sources, requests };
})();
