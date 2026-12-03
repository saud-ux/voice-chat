// Plays remote voices through Web Audio so each person can have their own
// volume (0–200%, also on iPhone where <audio>.volume is ignored), measures
// who is speaking, and makes the small join/leave/mute sounds.

// The site's sounds (public/sounds/*.mp3). Older names map onto them.
const SOUNDS = ['join', 'leave', 'disconnect', 'mute', 'unmute', 'deafen', 'undeafen', 'notification'];
const ALIAS = { message: 'notification' };

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.remotes = new Map(); // key -> { el, src, gain, analyser, buf }
    this.local = null; // { src, analyser, buf }
    this.deaf = false;
  }

  /** Must be called from a user gesture (click) the first time. */
  ensure() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      // 48 kHz matches Opus and the noise filter, so nothing gets resampled.
      try { this.ctx = new Ctx({ latencyHint: 'interactive', sampleRate: 48000 }); }
      catch { this.ctx = new Ctx({ latencyHint: 'interactive' }); }
      this.master = this.ctx.createGain();
      // Gentle limiter: friends boosted to 200% stay loud without crackling.
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -3;
      this.limiter.knee.value = 0;
      this.limiter.ratio.value = 20;
      this.limiter.attack.value = 0.002;
      this.limiter.release.value = 0.1;
      this.master.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);
      this.loadSounds();
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  }

  addRemote(key, track, volume = 1) {
    this.ensure();
    this.removeRemote(key);
    const stream = new MediaStream([track]);
    // Chrome only feeds remote WebRTC audio into Web Audio if a media element is also attached.
    const el = new Audio();
    el.muted = true;
    el.srcObject = stream;
    el.play().catch(() => {});
    const src = this.ctx.createMediaStreamSource(stream);
    const gain = this.ctx.createGain();
    gain.gain.value = volume;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    src.connect(gain);
    gain.connect(this.master);
    this.remotes.set(key, { el, src, gain, analyser, buf: new Float32Array(analyser.fftSize) });
  }

  removeRemote(key) {
    const r = this.remotes.get(key);
    if (!r) return;
    try { r.src.disconnect(); r.gain.disconnect(); } catch {}
    r.el.srcObject = null;
    this.remotes.delete(key);
  }

  removeAll() {
    [...this.remotes.keys()].forEach((k) => this.removeRemote(k));
    this.setLocal(null);
  }

  setVolume(key, volume) {
    const r = this.remotes.get(key);
    if (r) r.gain.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.02);
  }

  setDeaf(deaf) {
    this.deaf = deaf;
    if (this.master) this.master.gain.setTargetAtTime(deaf ? 0 : 1, this.ctx.currentTime, 0.02);
  }

  setLocal(stream) {
    if (this.local) {
      try { this.local.src.disconnect(); } catch {}
      this.local = null;
    }
    if (!stream || !this.ctx) return;
    const src = this.ctx.createMediaStreamSource(stream);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    this.local = { src, analyser, buf: new Float32Array(analyser.fftSize) };
  }

  static rms(node) {
    node.analyser.getFloatTimeDomainData(node.buf);
    let sum = 0;
    for (let i = 0; i < node.buf.length; i++) sum += node.buf[i] * node.buf[i];
    return Math.sqrt(sum / node.buf.length);
  }

  level(key) {
    const r = this.remotes.get(key);
    return r ? AudioEngine.rms(r) : 0;
  }

  localLevel() {
    return this.local ? AudioEngine.rms(this.local) : 0;
  }

  /** Short UI sounds. kind: join | leave | mute | unmute | message */
  loadSounds() {
    this.sounds = new Map();
    for (const name of SOUNDS) {
      fetch(`/sounds/${name}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
        .then((b) => new Promise((ok, fail) => this.ctx.decodeAudioData(b, ok, fail)))
        .then((buf) => this.sounds.set(name, buf))
        .catch(() => {}); // the beeps below stand in
    }
  }

  beep(kind) {
    if (!this.ctx || this.deaf || this.quiet) return;
    const buf = this.sounds?.get(ALIAS[kind] || kind);
    if (buf) {
      const src = this.ctx.createBufferSource();
      const g = this.ctx.createGain();
      g.gain.value = 0.45;
      src.buffer = buf;
      src.connect(g);
      g.connect(this.ctx.destination);
      src.start();
      return;
    }
    const notes = {
      join: [[523, 0], [784, 0.09]],
      leave: [[659, 0], [440, 0.09]],
      mute: [[392, 0]],
      deafen: [[392, 0], [330, 0.09]],
      undeafen: [[440, 0], [587, 0.09]],
      disconnect: [[523, 0], [392, 0.09]],
      unmute: [[587, 0]],
      message: [[880, 0]],
    }[kind];
    if (!notes) return;
    const t0 = this.ctx.currentTime + 0.01;
    for (const [freq, at] of notes) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + at);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + at + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.16);
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.18);
    }
  }
}
