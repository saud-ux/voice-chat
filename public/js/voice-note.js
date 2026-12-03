// Voice messages: recording (with a small waveform) and the player shown in chat.

export const VOICE_MAX_SEC = 120;
const BARS = 40;

// AAC in MP4 plays everywhere (iPhone included); Opus is the fallback where AAC can't be recorded.
const TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
export const recordType = () => TYPES.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
export const canRecord = () => Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);

export const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
};

export class VoiceRecorder {
  /** ctx: an AudioContext for the level meter. onTick(seconds, level 0..1) runs 10 times a second. */
  constructor({ ctx, onTick, onLimit }) {
    this.ctx = ctx;
    this.onTick = onTick;
    this.onLimit = onLimit;
  }

  /** stream: the audio to record. ownStream: stop its tracks when done. */
  start(stream, ownStream) {
    this.stream = stream;
    this.ownStream = ownStream;
    this.type = recordType();
    this.rec = new MediaRecorder(stream, { ...(this.type ? { mimeType: this.type } : {}), audioBitsPerSecond: 64000 });
    this.chunks = [];
    this.rec.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.rec.start(250);
    this.started = performance.now();
    this.levels = [];
    if (this.ctx) {
      this.src = this.ctx.createMediaStreamSource(stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.src.connect(this.analyser);
      this.buf = new Float32Array(this.analyser.fftSize);
    }
    this.timer = setInterval(() => {
      let level = 0;
      if (this.analyser) {
        this.analyser.getFloatTimeDomainData(this.buf);
        let sum = 0;
        for (const v of this.buf) sum += v * v;
        level = Math.min(1, Math.sqrt(sum / this.buf.length) * 4);
      }
      this.levels.push(level);
      const sec = this.seconds();
      this.onTick?.(sec, level);
      if (sec >= VOICE_MAX_SEC) this.onLimit?.();
    }, 100);
  }

  seconds() { return (performance.now() - this.started) / 1000; }

  cleanup() {
    clearInterval(this.timer);
    try { this.src?.disconnect(); } catch {}
    if (this.ownStream) this.stream?.getTracks().forEach((t) => t.stop());
  }

  /** Resolves to { blob, dur, peaks } */
  stop() {
    const dur = Math.min(VOICE_MAX_SEC, this.seconds());
    return new Promise((resolve) => {
      this.rec.onstop = () => {
        this.cleanup();
        const type = (this.rec.mimeType || this.type || 'audio/webm').split(';')[0];
        resolve({ blob: new Blob(this.chunks, { type }), dur, peaks: peaksOf(this.levels) });
      };
      this.rec.stop();
    });
  }

  cancel() {
    this.rec.onstop = null;
    try { this.rec.stop(); } catch {}
    this.cleanup();
  }
}

/** Squeezes the recorded loudness into BARS bars of 1..9. */
function peaksOf(levels) {
  if (!levels.length) return [];
  const out = [];
  for (let i = 0; i < BARS; i++) {
    const a = Math.floor((i * levels.length) / BARS);
    const b = Math.max(a + 1, Math.floor(((i + 1) * levels.length) / BARS));
    out.push(Math.max(...levels.slice(a, b)));
  }
  const top = Math.max(...out) || 1;
  return out.map((v) => Math.max(1, Math.round((v / top) * 9)));
}

/** The player inside a chat message. */
export function voiceHtml(v, icon) {
  const peaks = v.peaks?.length ? v.peaks : Array(BARS).fill(3);
  return `<div class="voice" data-voice="${v.id}" data-dur="${v.dur}">
    <button type="button" class="voice-play" data-voice-play aria-label="شغّل الرسالة الصوتية">${icon('play')}</button>
    <div class="voice-wave" data-voice-seek aria-hidden="true">${peaks.map((p) => `<i style="height:${p * 10 + 10}%"></i>`).join('')}</div>
    <span class="voice-time" dir="ltr">${fmtDur(v.dur)}</span>
  </div>`;
}

// One voice message plays at a time.
let playing = null; // { el, audio, raf }

function paint(el, audio, dur) {
  const t = audio.currentTime || 0;
  const frac = dur ? Math.min(1, t / dur) : 0;
  const bars = el.querySelectorAll('.voice-wave i');
  const n = Math.round(frac * bars.length);
  bars.forEach((b, i) => b.classList.toggle('done', i < n));
  el.querySelector('.voice-time').textContent = fmtDur(audio.paused && !t ? dur : t);
}

function stopCurrent() {
  if (!playing) return;
  playing.audio.pause();
  cancelAnimationFrame(playing.raf);
  playing.el.classList.remove('playing');
  playing.el.querySelector('.voice-play').innerHTML = playing.icon('play');
  playing = null;
}

export function toggleVoice(el, icon, { seekFrac = null } = {}) {
  const id = el.dataset.voice;
  const dur = Number(el.dataset.dur) || 0;
  if (playing && playing.el === el && seekFrac == null) {
    if (playing.audio.paused) playing.audio.play().catch(() => {});
    else { playing.audio.pause(); el.querySelector('.voice-play').innerHTML = icon('play'); el.classList.remove('playing'); }
    if (!playing.audio.paused) { el.querySelector('.voice-play').innerHTML = icon('pause'); el.classList.add('playing'); }
    return;
  }
  if (!playing || playing.el !== el) {
    stopCurrent();
    const audio = new Audio(`/api/img/${id}`);
    audio.preload = 'auto';
    playing = { el, audio, icon, raf: 0 };
    // The chat may redraw the message while it plays: always use its current element.
    const cur = () => (playing?.audio === audio ? playing.el : el);
    const loop = () => {
      if (!playing || playing.audio !== audio) return;
      paint(cur(), audio, dur);
      playing.raf = requestAnimationFrame(loop);
    };
    audio.addEventListener('play', () => { cur().classList.add('playing'); cur().querySelector('.voice-play').innerHTML = icon('pause'); loop(); });
    audio.addEventListener('pause', () => { if (playing?.audio === audio) cancelAnimationFrame(playing.raf); paint(cur(), audio, dur); });
    audio.addEventListener('ended', () => {
      const e = cur();
      if (playing?.audio === audio) stopCurrent();
      e.querySelectorAll('.voice-wave i').forEach((b) => b.classList.remove('done'));
      e.querySelector('.voice-time').textContent = fmtDur(dur);
    });
    audio.addEventListener('error', () => {
      const e = cur();
      if (playing?.audio === audio) stopCurrent();
      e.classList.add('broken');
    });
  }
  const { audio } = playing;
  if (seekFrac != null && dur) {
    const go = () => { audio.currentTime = seekFrac * dur; };
    if (audio.readyState >= 1) go();
    else audio.addEventListener('loadedmetadata', go, { once: true });
  }
  audio.play().catch(() => {});
}

/** After the chat redraws: point the playing voice message at its new element (or stop if it's gone). */
export function rebindVoice(root) {
  if (!playing) return;
  const el = root.querySelector(`[data-voice="${playing.el.dataset.voice}"]`);
  if (!el) { stopCurrent(); return; }
  if (el === playing.el) return;
  playing.el = el;
  if (!playing.audio.paused) {
    el.classList.add('playing');
    el.querySelector('.voice-play').innerHTML = playing.icon('pause');
  }
  paint(el, playing.audio, Number(el.dataset.dur) || 0);
}

/** Stop playback, e.g. when the message disappears. */
export function stopVoice() { stopCurrent(); }
export const isPlayingVoice = (id) => Boolean(playing && playing.el.dataset.voice === id && !playing.audio.paused);
