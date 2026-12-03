// Watch YouTube together: everyone in the room sees the same video at the same moment.
// The server keeps { videoId, playing, pos, at } for the room; each browser works out
// where the video should be now and nudges its player there.

const PLAYING = 1;
const BUFFERING = 3;
const DRIFT = 1.5; // seconds out of step before we correct

/** Finds the video id (and start time) in any kind of YouTube link. */
export function parseYouTube(text) {
  const s = String(text || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return { videoId: s, start: 0 };
  let url;
  try { url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return null; }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1, 12);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.searchParams.get('v') || (url.pathname.match(/^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/) || [])[1];
  }
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const t = url.searchParams.get('t') || url.searchParams.get('start') || '';
  const m = String(t).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  const start = m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
  return { videoId: id, start };
}

let apiReady = null;
function loadApi() {
  if (window.YT?.Player) return Promise.resolve();
  if (!apiReady) {
    apiReady = new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev?.(); resolve(); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { apiReady = null; reject(new Error('youtube api failed to load')); };
      document.head.append(s);
    });
  }
  return apiReady;
}

const fmt = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};

export class WatchParty {
  /**
   * box: element to put the video card in.
   * send(op, extra): tells the server what this person did.
   * toast(text): shows a short message.
   */
  constructor({ box, send, toast, icon }) {
    this.box = box;
    this.sendOp = send;
    this.toast = toast;
    this.icon = icon;
    this.state = null;
    this.offset = 0; // server clock minus our clock
    this.player = null;
    this.ready = false;
    this.videoId = null;
    this.card = null;
    this.deaf = false;
    this.volume = Number(localStorage.getItem('majlis:watchVolume') || 70);
    this.dragging = false;
    this.timer = null;
  }

  /** Where the video should be right now, in seconds. */
  expected() {
    const st = this.state;
    if (!st) return 0;
    return st.pos + (st.playing ? (Date.now() + this.offset - st.at) / 1000 : 0);
  }

  current() {
    try { return this.player?.getCurrentTime?.() ?? this.expected(); } catch { return this.expected(); }
  }

  /** New state from the server (or null when the video was closed). */
  async set(state, serverNow) {
    if (serverNow) this.offset = serverNow - Date.now();
    this.state = state;
    if (!state) { this.close(); return; }
    this.render();
    if (!this.player) {
      try { await loadApi(); } catch { this.showError('ما قدرنا نفتح يوتيوب. تأكد إن النت شغال.'); return; }
      if (!this.state || this.player) { this.sync(); return; }
      this.createPlayer();
      return;
    }
    this.sync();
  }

  createPlayer() {
    const st = this.state;
    const holder = this.card.querySelector('.yt-frame');
    holder.innerHTML = '<div></div>';
    this.videoId = st.videoId;
    this.ready = false;
    this.player = new window.YT.Player(holder.firstElementChild, {
      videoId: st.videoId,
      width: '100%',
      height: '100%',
      playerVars: {
        autoplay: st.playing ? 1 : 0, controls: 0, disablekb: 1, fs: 0, rel: 0, playsinline: 1,
        modestbranding: 1, iv_load_policy: 3, start: Math.floor(this.expected()),
      },
      events: {
        onReady: () => {
          this.ready = true;
          this.applyVolume();
          this.sync(true);
          this.renderTitle();
        },
        onStateChange: () => { this.renderControls(); this.renderTitle(); },
        onError: () => this.showError('هذا الفيديو ما يشتغل داخل المواقع. جرّب فيديو ثاني.'),
      },
    });
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 500);
  }

  // Bring our player in line with the room.
  sync(force = false) {
    const p = this.player;
    const st = this.state;
    if (!p || !this.ready || !st) return;
    const want = this.expected();
    if (st.videoId !== this.videoId) {
      this.videoId = st.videoId;
      if (st.playing) p.loadVideoById({ videoId: st.videoId, startSeconds: want });
      else p.cueVideoById({ videoId: st.videoId, startSeconds: want });
      return;
    }
    const now = this.current();
    const state = p.getPlayerState?.();
    if (st.playing) {
      if (force || Math.abs(now - want) > DRIFT) p.seekTo(want, true);
      if (state !== PLAYING && state !== BUFFERING) p.playVideo();
      this.checkBlocked();
    } else {
      if (state === PLAYING || state === BUFFERING) p.pauseVideo();
      if (force || Math.abs(now - want) > 0.5) p.seekTo(want, true);
    }
    this.renderControls();
  }

  // Phones may refuse to start a video until the person taps it.
  checkBlocked() {
    clearTimeout(this.blockTimer);
    this.blockTimer = setTimeout(() => {
      const st = this.player?.getPlayerState?.();
      const blocked = this.state?.playing && st !== PLAYING && st !== BUFFERING;
      this.card?.classList.toggle('blocked', Boolean(blocked));
    }, 2500);
  }

  tick() {
    if (!this.player || !this.ready || !this.state) return;
    const st = this.player.getPlayerState?.();
    if (this.state.playing && st === PLAYING && Math.abs(this.current() - this.expected()) > DRIFT) {
      this.player.seekTo(this.expected(), true);
    }
    this.renderControls();
  }

  // --- what this person does ----------------------------------------------
  load(videoId, start = 0) {
    this.sendOp('load', { videoId, pos: start });
  }

  togglePlay() {
    if (!this.state) return;
    const pos = this.current();
    this.local({ playing: !this.state.playing, pos });
    this.sendOp(this.state.playing ? 'play' : 'pause', { pos });
  }

  seek(pos) {
    if (!this.state) return;
    pos = Math.max(0, pos);
    this.local({ pos });
    this.sendOp('seek', { pos });
  }

  stop() {
    this.sendOp('stop', {});
  }

  // Apply our own action straight away; the server echoes it back to everyone.
  local(change) {
    this.state = { ...this.state, ...change, at: Date.now() + this.offset };
    this.sync(true);
    if (this.player && this.state.playing) {
      try { this.player.playVideo(); } catch {}
    }
  }

  setDeaf(deaf) {
    this.deaf = deaf;
    this.applyVolume();
  }

  applyVolume() {
    const p = this.player;
    if (!p || !this.ready) return;
    try {
      p.setVolume(this.volume);
      if (this.deaf || this.volume === 0) p.mute();
      else p.unMute();
    } catch {}
  }

  // --- the card ---------------------------------------------------------------
  render() {
    if (this.card) {
      if (!this.card.isConnected) this.box.prepend(this.card);
      this.renderTitle();
      return;
    }
    const icon = this.icon;
    const card = document.createElement('div');
    card.className = 'watch-card';
    card.innerHTML = `
      <div class="yt-wrap">
        <div class="yt-frame"></div>
        <div class="yt-shield" aria-hidden="true"></div>
        <button type="button" class="btn btn-accent yt-unblock" data-yt="play">${icon('play')}<span>شغّل الفيديو عندي</span></button>
        <p class="yt-error" hidden></p>
      </div>
      <div class="yt-bar">
        <button type="button" class="icon-btn" data-yt="toggle" aria-label="تشغيل">${icon('play')}</button>
        <button type="button" class="icon-btn" data-yt="back" aria-label="رجوع ١٠ ثواني" title="رجوع ١٠ ثواني">${icon('back10')}</button>
        <button type="button" class="icon-btn" data-yt="fwd" aria-label="تقديم ١٠ ثواني" title="تقديم ١٠ ثواني">${icon('fwd10')}</button>
        <span class="yt-time" dir="ltr">0:00</span>
        <input type="range" class="yt-seek" min="0" max="100" step="1" value="0" aria-label="مكان الفيديو" dir="ltr">
        <span class="yt-dur" dir="ltr">0:00</span>
        <input type="range" class="yt-vol" min="0" max="100" step="5" aria-label="صوت الفيديو" title="صوت الفيديو عندك">
        <button type="button" class="icon-btn" data-yt="full" aria-label="ملء الشاشة">${icon('expand')}</button>
        <button type="button" class="icon-btn" data-yt="stop" aria-label="أوقف المشاهدة للكل" title="أوقف المشاهدة للكل">${icon('x')}</button>
      </div>
      <p class="yt-title"></p>`;
    card.querySelector('.yt-vol').value = this.volume;
    card.addEventListener('click', (e) => {
      const b = e.target.closest('[data-yt]');
      if (!b) return;
      const op = b.dataset.yt;
      if (op === 'toggle') this.togglePlay();
      else if (op === 'back') this.seek(this.current() - 10);
      else if (op === 'fwd') this.seek(this.current() + 10);
      else if (op === 'stop') this.stop();
      else if (op === 'play') {
        try { this.player.playVideo(); } catch {}
        card.classList.remove('blocked');
        // Still stuck? Let them tap the video itself.
        setTimeout(() => { if (this.player?.getPlayerState?.() !== PLAYING) card.classList.add('tap-video'); }, 1500);
      } else if (op === 'full') {
        if (document.fullscreenElement) document.exitFullscreen();
        else card.requestFullscreen?.().catch(() => {});
      }
    });
    const seek = card.querySelector('.yt-seek');
    seek.addEventListener('input', () => {
      this.dragging = true;
      card.querySelector('.yt-time').textContent = fmt(Number(seek.value));
    });
    seek.addEventListener('change', () => {
      this.dragging = false;
      this.seek(Number(seek.value));
    });
    card.querySelector('.yt-vol').addEventListener('input', (e) => {
      this.volume = Number(e.target.value);
      localStorage.setItem('majlis:watchVolume', String(this.volume));
      this.applyVolume();
    });
    this.card = card;
    this.box.prepend(card);
  }

  renderControls() {
    const card = this.card;
    if (!card || !this.state) return;
    const playing = this.state.playing;
    const toggle = card.querySelector('[data-yt="toggle"]');
    toggle.innerHTML = this.icon(playing ? 'pause' : 'play');
    toggle.setAttribute('aria-label', playing ? 'إيقاف مؤقت' : 'تشغيل');
    let dur = 0;
    try { dur = this.player?.getDuration?.() || 0; } catch {}
    const now = this.current();
    const seek = card.querySelector('.yt-seek');
    seek.max = String(Math.max(1, Math.floor(dur)));
    if (!this.dragging) {
      seek.value = String(Math.floor(now));
      card.querySelector('.yt-time').textContent = fmt(now);
    }
    card.querySelector('.yt-dur').textContent = fmt(dur);
    if (this.player?.getPlayerState?.() === PLAYING) card.classList.remove('blocked', 'tap-video');
  }

  renderTitle() {
    if (!this.card || !this.state) return;
    let title = '';
    try { title = this.player?.getVideoData?.().title || ''; } catch {}
    this.card.querySelector('.yt-title').textContent = `${title || 'فيديو يوتيوب'} · شغّله ${this.state.by}`;
  }

  showError(text) {
    const el = this.card?.querySelector('.yt-error');
    if (!el) { this.toast(text); return; }
    el.textContent = text;
    el.hidden = false;
  }

  close() {
    clearInterval(this.timer);
    clearTimeout(this.blockTimer);
    try { this.player?.destroy(); } catch {}
    this.player = null;
    this.ready = false;
    this.videoId = null;
    this.state = null;
    this.card?.remove();
    this.card = null;
  }
}
