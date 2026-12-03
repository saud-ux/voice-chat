import { SfuConnection } from './sfu.js';
import { AudioEngine } from './audio.js';
import { openMic, aiNoiseSupported } from './mic.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(`majlis:${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`majlis:${key}`, JSON.stringify(value)); } catch {}
  },
};

const IS_PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

// Opus bitrates (bits/second) for each quality level.
const QUALITY = {
  max: { mic: 128000, screenAudio: 256000 },
  high: { mic: 64000, screenAudio: 128000 },
  saver: { mic: 32000, screenAudio: 64000 },
};

function loadSettings() {
  const saved = store.get('settings', {});
  const s = { mode: 'open', pttKey: 'KeyV', pttLabel: 'V', micId: '', quality: 'max', headset: false, ...saved };
  // Older versions stored noise as true/false.
  if (typeof s.noise !== 'string') s.noise = s.noise === false ? 'off' : null;
  if (!s.noise) s.noise = !IS_PHONE && aiNoiseSupported() ? 'ai' : 'browser';
  if (!QUALITY[s.quality]) s.quality = 'max';
  return s;
}

const S = {
  me: { id: store.get('id', null), name: store.get('name', '') },
  settings: loadSettings(),
  volumes: store.get('volumes', {}),
  localMutes: store.get('localMutes', {}),
  rooms: [],
  members: [],
  ws: null,
  online: false,
  replaced: false,
  room: null,
  joining: false,
  recovering: false,
  pub: null,
  sub: null,
  mic: null, // { track, stream, ai, stop }
  micStream: null,
  micTx: null,
  muted: store.get('muted', false),
  deaf: false,
  pttDown: false,
  screenStream: null,
  screenTx: null,
  screenTracks: null,
  watching: new Set(),
  pulled: new Map(), // key -> { mid, kind, uid }
  failed: new Map(), // key -> retry-after timestamp
  screenVideo: new Map(), // uid -> MediaStreamTrack
  chat: [],
  unread: 0,
  tab: 'call',
  speaking: new Set(),
  rtt: null,
};
if (!S.me.id) {
  S.me.id = (crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  store.set('id', S.me.id);
}

const audio = new AudioEngine();
const canShare = Boolean(navigator.mediaDevices?.getDisplayMedia) && !IS_PHONE;
const isTouch = matchMedia('(pointer: coarse)').matches;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const num = (n) => Number(n).toLocaleString('ar-SA');
const COLORS = ['#7c3aed', '#0e7490', '#c2410c', '#15803d', '#be185d', '#a16207', '#1d4ed8', '#b91c1c', '#4d7c0f', '#6d28d9', '#0f766e', '#9d174d'];
function colorFor(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}
const initial = (name) => esc(Array.from(String(name || '؟').trim())[0] || '؟');
const avatar = (m, size) => `<div class="avatar avatar-${size}" style="background:${colorFor(m.id)}" aria-hidden="true">${initial(m.name)}</div>`;
const roomById = (id) => S.rooms.find((r) => r.id === id);
const membersIn = (roomId) => S.members.filter((m) => m.room === roomId);
const volumeFor = (uid) => (S.localMutes[uid] ? 0 : S.volumes[uid] ?? 1);
function linkify(text) {
  return esc(text).replace(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
}
function timeOf(ts) {
  try { return new Date(ts).toLocaleTimeString('ar-SA', { hour: 'numeric', minute: '2-digit' }); } catch { return ''; }
}
function toast(text, { error = false, ms = 3500 } = {}) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' err' : ''}`;
  el.textContent = text;
  $('toasts').append(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}
const isTyping = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

// ---------------------------------------------------------------------------
// Server connection (presence + chat)
// ---------------------------------------------------------------------------
let wsRetry = 0;
let pingTimer = null;

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?id=${encodeURIComponent(S.me.id)}&name=${encodeURIComponent(S.me.name)}`);
  S.ws = ws;
  ws.onopen = () => {
    wsRetry = 0;
    S.online = true;
    renderNet();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
    // Back in after a network blip: tell the server where we are again.
    if (S.room && !S.joining) sendJoin();
  };
  ws.onmessage = (e) => {
    if (e.data === 'pong') return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onServer(m);
  };
  ws.onclose = (e) => {
    if (S.ws !== ws) return;
    S.online = false;
    clearInterval(pingTimer);
    renderNet();
    if (e.code === 4001) {
      S.replaced = true;
      leaveRoom({ silent: true });
      toast('فتحت المجلس من جهاز أو تبويب ثاني. حدّث الصفحة عشان ترجع هنا.', { error: true, ms: 0 });
      return;
    }
    const delay = Math.min(1000 * 2 ** wsRetry++, 10000);
    setTimeout(connect, delay);
  };
}

function send(msg) {
  if (S.ws?.readyState === 1) S.ws.send(JSON.stringify(msg));
}

function mediaInfo() {
  return {
    sessionId: S.pub?.sessionId || null,
    mic: S.micTx ? 'mic' : null,
    screen: S.screenTracks,
  };
}

function sendJoin() {
  send({ t: 'join', room: S.room, ...mediaInfo(), muted: S.muted || S.deaf, deaf: S.deaf });
}

function onServer(m) {
  switch (m.t) {
    case 'welcome':
      S.rooms = m.rooms;
      setMembers(m.members, true);
      break;
    case 'members':
      setMembers(m.members, false);
      break;
    case 'history':
      if (m.room === S.room) {
        S.chat = m.msgs || [];
        renderChat();
      }
      break;
    case 'chat':
      if (m.room === S.room) addChat(m.msg);
      break;
  }
}

function setMembers(members, initial) {
  const before = new Set(S.room ? membersIn(S.room).map((m) => m.id) : []);
  S.members = members;
  if (S.room && !initial) {
    const now = membersIn(S.room).map((m) => m.id);
    const joined = now.some((id) => id !== S.me.id && !before.has(id));
    const left = [...before].some((id) => id !== S.me.id && !now.includes(id));
    if (joined) audio.beep('join');
    else if (left) audio.beep('leave');
  }
  // Stop watching screens that ended.
  for (const uid of S.watching) {
    const m = S.members.find((x) => x.id === uid);
    if (!m || m.room !== S.room || !m.screen) S.watching.delete(uid);
  }
  render();
  reconcile();
}

// ---------------------------------------------------------------------------
// Joining / leaving rooms
// ---------------------------------------------------------------------------
async function getIce() {
  try {
    const res = await fetch('/api/ice');
    const data = await res.json();
    return data.iceServers;
  } catch {
    return [{ urls: 'stun:stun.cloudflare.com:3478' }];
  }
}

function getMic() {
  audio.ensure();
  return openMic(audio.ctx, {
    deviceId: S.settings.micId,
    noise: S.settings.noise,
    headset: S.settings.headset,
  });
}

const micSendOptions = () => {
  const bitrate = QUALITY[S.settings.quality].mic;
  return {
    encodings: [{ maxBitrate: bitrate, priority: 'high', networkPriority: 'high' }],
    opus: { bitrate },
  };
};

function watchConnection(conn) {
  conn.pc.addEventListener('connectionstatechange', () => {
    if (conn !== S.pub && conn !== S.sub) return;
    const st = conn.pc.connectionState;
    if (st === 'failed') recover();
    else if (st === 'disconnected') {
      setTimeout(() => {
        if ((conn === S.pub || conn === S.sub) && conn.pc.connectionState === 'disconnected') recover();
      }, 6000);
    }
  });
}

async function joinRoom(roomId) {
  if (S.replaced || S.joining || S.room === roomId) return;
  audio.ensure();
  S.joining = true;
  try {
    if (S.room) await leaveRoom({ silent: true });
    S.room = roomId;
    S.micTx = null;
    S.chat = [];
    S.unread = 0;
    setTab('call');
    render();
    renderChat();

    const ice = await getIce();
    S.pub = new SfuConnection(ice);
    S.sub = new SfuConnection(ice);
    watchConnection(S.pub);
    watchConnection(S.sub);

    try {
      S.mic = await getMic();
      S.micStream = S.mic.stream;
    } catch (err) {
      console.warn('mic', err);
      S.mic = null;
      S.micStream = null;
      toast('ما قدرنا نشغّل المايك. بتدخل وتسمع بس، وتقدر تسمح للمايك من إعدادات المتصفح.', { error: true, ms: 6000 });
    }
    if (S.mic) {
      const track = S.mic.track;
      applyMicGate(track);
      const [tx] = await S.pub.publish([{ track, name: 'mic', ...micSendOptions() }]);
      if (S.room !== roomId) return; // left while connecting
      S.micTx = tx;
      // Others can only receive the mic once our connection to the voice server is up.
      try {
        await S.pub.waitConnected();
      } catch (err) {
        err.network = true;
        throw err;
      }
      if (S.room !== roomId) return;
      audio.setLocal(S.micStream);
      refreshDevices();
    }
    if (S.room !== roomId) return; // left while connecting
    sendJoin();
    audio.beep('join');
    render();
    reconcile();
  } catch (err) {
    console.error('join failed', err);
    const msg = err.status === 503
      ? 'سيرفر الصوت مو مجهّز للحين.'
      : err.network
        ? 'ما قدرنا نوصل لسيرفر الصوت. ممكن الشبكة حاجبة المكالمات، جرّب شبكة ثانية.'
        : 'ما قدرنا نوصلك للغرفة. جرّب مرة ثانية.';
    toast(msg, { error: true, ms: 5000 });
    await leaveRoom({ silent: true });
  } finally {
    S.joining = false;
    render();
  }
}

async function leaveRoom({ silent = false } = {}) {
  if (!S.room) return;
  const wasIn = S.room;
  S.room = null;
  if (S.screenStream) stopShare({ notify: false });
  send({ t: 'leave' });
  S.pub?.close();
  S.sub?.close();
  S.pub = S.sub = null;
  S.mic?.stop();
  S.mic = null;
  S.micStream = null;
  S.micTx = null;
  S.pulled.clear();
  S.failed.clear();
  S.screenVideo.clear();
  S.watching.clear();
  S.speaking.clear();
  S.rtt = null;
  audio.removeAll();
  screenCards.forEach((c) => c.el.remove());
  screenCards.clear();
  S.chat = [];
  if (!silent && wasIn) audio.beep('leave');
  render();
  renderChat();
}

async function recover(message = 'انقطع الصوت، نرجّع الاتصال…') {
  if (S.recovering || !S.room || S.joining) return;
  S.recovering = true;
  const room = S.room;
  const t = toast(message, { ms: 0 });
  try {
    await leaveRoom({ silent: true });
    await joinRoom(room);
  } finally {
    t.remove();
    S.recovering = false;
  }
}

// ---------------------------------------------------------------------------
// Receiving other people's audio and screens
// ---------------------------------------------------------------------------
function wantedTracks() {
  const want = new Map();
  if (!S.room) return want;
  for (const m of membersIn(S.room)) {
    if (m.id === S.me.id || !m.sessionId) continue;
    if (m.mic) want.set(`${m.sessionId}/${m.mic}`, { kind: 'mic', uid: m.id, sessionId: m.sessionId, trackName: m.mic });
    if (m.screen && S.watching.has(m.id)) {
      want.set(`${m.sessionId}/${m.screen.video}`, { kind: 'screen', uid: m.id, sessionId: m.sessionId, trackName: m.screen.video });
      if (m.screen.audio) {
        want.set(`${m.sessionId}/${m.screen.audio}`, { kind: 'screenAudio', uid: m.id, sessionId: m.sessionId, trackName: m.screen.audio });
      }
    }
  }
  return want;
}

let reconciling = false;
let reconcileAgain = false;

async function reconcile() {
  if (reconciling) { reconcileAgain = true; return; }
  reconciling = true;
  try {
    do {
      reconcileAgain = false;
      await reconcileOnce();
    } while (reconcileAgain);
  } catch (err) {
    console.warn('reconcile', err);
  } finally {
    reconciling = false;
  }
}

async function reconcileOnce() {
  const sub = S.sub;
  if (!sub) return;
  const want = wantedTracks();

  const drop = [...S.pulled.keys()].filter((k) => !want.has(k));
  if (drop.length) {
    const mids = [];
    for (const k of drop) {
      const p = S.pulled.get(k);
      if (p.mid) mids.push(p.mid);
      detachTrack(k, p);
      S.pulled.delete(k);
    }
    if (mids.length) await sub.closeMids(mids).catch((e) => console.warn('close', e));
  }
  if (sub !== S.sub) return;

  const now = Date.now();
  const add = [...want].filter(([k]) => !S.pulled.has(k) && !((S.failed.get(k) || 0) > now));
  if (!add.length) return;
  // Reserve the keys so a parallel pass does not pull them twice.
  add.forEach(([k, w]) => S.pulled.set(k, { mid: null, ...w }));
  const results = await sub
    .pull(add.map(([k, w]) => ({ sessionId: w.sessionId, trackName: w.trackName, onTrack: (track) => attachTrack(k, w, track) })))
    .catch((err) => {
      console.warn('pull', err);
      return add.map(() => ({ ok: false }));
    });
  if (sub !== S.sub) return;
  results.forEach((r, i) => {
    const [k, w] = add[i];
    if (r.ok) {
      S.pulled.set(k, { mid: r.mid, ...w });
    } else {
      S.pulled.delete(k);
      S.failed.set(k, Date.now() + 2500);
      setTimeout(reconcile, 2600);
    }
  });
}

function attachTrack(key, w, track) {
  if (w.kind === 'screen') {
    S.screenVideo.set(w.uid, track);
    renderScreens();
  } else {
    audio.addRemote(key, track, volumeFor(w.uid));
  }
}

function detachTrack(key, p) {
  if (p.kind === 'screen') {
    S.screenVideo.delete(p.uid);
    renderScreens();
  } else {
    audio.removeRemote(key);
  }
}

function applyVolumes(uid) {
  for (const [k, p] of S.pulled) if (p.uid === uid && p.kind !== 'screen') audio.setVolume(k, volumeFor(uid));
}

// ---------------------------------------------------------------------------
// Mic, deafen, push-to-talk
// ---------------------------------------------------------------------------
const transmitting = () => Boolean(S.micStream) && !S.muted && !S.deaf && (S.settings.mode !== 'ptt' || S.pttDown);

function applyMicGate(track = S.mic?.track) {
  // Disabled tracks still send silence, which keeps the SFU publication alive.
  if (track) track.enabled = transmitting();
}

function toggleMute() {
  audio.ensure();
  if (S.deaf) { S.deaf = false; S.muted = false; audio.setDeaf(false); }
  else S.muted = !S.muted;
  store.set('muted', S.muted);
  audio.beep(S.muted ? 'mute' : 'unmute');
  applyMicGate();
  send({ t: 'state', muted: S.muted || S.deaf, deaf: S.deaf });
  render();
}

function toggleDeaf() {
  audio.ensure();
  S.deaf = !S.deaf;
  if (S.deaf) audio.beep('mute');
  audio.setDeaf(S.deaf);
  if (!S.deaf) audio.beep('unmute');
  applyMicGate();
  send({ t: 'state', muted: S.muted || S.deaf, deaf: S.deaf });
  render();
}

function setMode(mode) {
  S.settings.mode = mode;
  store.set('settings', S.settings);
  S.pttDown = false;
  applyMicGate();
  render();
}

function setPtt(down) {
  if (S.settings.mode !== 'ptt' || S.pttDown === down) return;
  S.pttDown = down;
  applyMicGate();
  $('pttHold').classList.toggle('down', down);
}

window.addEventListener('keydown', (e) => {
  if (S.settings.mode !== 'ptt' || capturingKey || e.repeat || isTyping(e.target)) return;
  if (e.code === S.settings.pttKey) { e.preventDefault(); setPtt(true); }
});
window.addEventListener('keyup', (e) => {
  if (e.code === S.settings.pttKey) setPtt(false);
});
window.addEventListener('blur', () => setPtt(false));

// ---------------------------------------------------------------------------
// Screen sharing
// ---------------------------------------------------------------------------
async function startShare() {
  if (!S.room || !S.pub || S.screenStream) return;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false, restrictOwnAudio: true },
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
  } catch (err) {
    if (err.name !== 'NotAllowedError') toast('ما قدرنا نشارك الشاشة.', { error: true });
    return;
  }
  const video = stream.getVideoTracks()[0];
  const sound = stream.getAudioTracks()[0];
  try { video.contentHint = 'motion'; } catch {}
  const tag = Date.now().toString(36);
  const items = [{ track: video, name: `screen-${tag}`, encodings: [{ maxBitrate: 2_500_000, maxFramerate: 30 }] }];
  if (sound) {
    const bitrate = QUALITY[S.settings.quality].screenAudio;
    try { sound.contentHint = 'music'; } catch {}
    items.push({
      track: sound,
      name: `screen-audio-${tag}`,
      encodings: [{ maxBitrate: bitrate, priority: 'high' }],
      opus: { bitrate, stereo: true },
    });
  }
  try {
    S.screenStream = stream;
    S.screenTx = await S.pub.publish(items);
    S.screenTracks = { video: items[0].name, audio: sound ? items[1].name : null };
    video.addEventListener('ended', () => stopShare());
    send({ t: 'media', ...mediaInfo() });
    render();
  } catch (err) {
    console.error('share', err);
    stream.getTracks().forEach((t) => t.stop());
    S.screenStream = null;
    S.screenTx = null;
    S.screenTracks = null;
    toast('ما قدرنا نشارك الشاشة.', { error: true });
    render();
  }
}

function stopShare({ notify = true } = {}) {
  if (!S.screenStream) return;
  const tx = S.screenTx;
  S.screenStream.getTracks().forEach((t) => t.stop());
  S.screenStream = null;
  S.screenTx = null;
  S.screenTracks = null;
  if (tx && S.pub) S.pub.unpublish(tx).catch(() => {});
  if (notify) send({ t: 'media', ...mediaInfo() });
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render() {
  renderMe();
  renderRooms();
  renderStage();
  renderScreens();
  renderBar();
  renderNet();
}

function memberStatusIcons(m) {
  const parts = [];
  if (m.screen) parts.push(icon('screen', 'live'));
  if (m.deaf) parts.push(icon('head-off', 'off'));
  else if (m.muted || !m.mic) parts.push(icon('mic-off', 'off'));
  return parts.join('');
}

function renderMe() {
  const me = { id: S.me.id, name: S.me.name };
  $('meAvatar').style.background = colorFor(me.id);
  $('meAvatar').textContent = Array.from(me.name.trim())[0] || '؟';
  $('meName').textContent = me.name;
  const st = $('meStatus');
  if (S.room) {
    st.textContent = `متصل · ${roomById(S.room)?.name ?? ''}`;
    st.className = 'me-status live';
  } else {
    st.textContent = S.online ? 'بالمجلس' : 'يتصل…';
    st.className = 'me-status';
  }
}

function renderRooms() {
  $('rooms').innerHTML = S.rooms
    .map((r) => {
      const ms = membersIn(r.id);
      const current = r.id === S.room;
      return `<button type="button" class="room${current ? ' current' : ''}" data-room="${r.id}" ${current ? 'aria-current="true"' : ''}>
        <div class="room-top">${icon(r.icon)}<span>${esc(r.name)}</span><span class="room-count">${num(ms.length)}</span></div>
        ${ms.length ? `<div class="room-members">${ms
          .map((m) => `<div class="mini${S.speaking.has(m.id) ? ' speaking' : ''}" data-speak="${esc(m.id)}">${avatar(m, 24)}<span>${esc(m.name)}</span>${memberStatusIcons(m)}</div>`)
          .join('')}</div>` : ''}
      </button>`;
    })
    .join('');
}

function renderStage() {
  const head = $('stageHead');
  const tiles = $('tiles');
  const lobby = $('lobby');
  if (!S.room) {
    head.innerHTML = `<h2>${icon('users')}<span>اختر غرفة</span></h2>`;
    tiles.innerHTML = '';
    lobby.innerHTML = `<p class="lobby-intro">اضغط على أي غرفة عشان تدخلها وتسولف مع اللي فيها.</p>` + S.rooms
      .map((r) => {
        const ms = membersIn(r.id);
        return `<button type="button" class="lobby-room" data-room="${r.id}">
          <div class="room-top">${icon(r.icon)}<span>${esc(r.name)}</span><span class="room-count">${num(ms.length)}</span></div>
          ${ms.length ? `<div class="faces">${ms.map((m) => avatar(m, 32)).join('')}</div>` : '<div class="empty">ما فيها أحد للحين</div>'}
          <span class="go">ادخل الغرفة</span>
        </button>`;
      })
      .join('');
    return;
  }
  lobby.innerHTML = '';
  const room = roomById(S.room);
  const ms = membersIn(S.room);
  let quality = '<span class="pill push">يتصل…</span>';
  if (S.joining) quality = '<span class="pill push">يتصل…</span>';
  else if (S.rtt != null) {
    const label = S.rtt < 120 ? 'الاتصال ممتاز' : S.rtt < 250 ? 'الاتصال جيد' : 'الاتصال ضعيف';
    quality = `<span class="pill push${S.rtt >= 250 ? ' warn' : ''}" title="${S.rtt}ms">${label}</span>`;
  }
  head.innerHTML = `<h2>${icon(room?.icon || 'pad')}<span>${esc(room?.name || '')}</span></h2>
    <span class="pill">${num(ms.length)} متصلين</span>${quality}`;

  // Me first, then everyone else.
  const ordered = [...ms].sort((a, b) => (a.id === S.me.id ? -1 : b.id === S.me.id ? 1 : 0));
  tiles.innerHTML = ordered
    .map((m) => {
      const self = m.id === S.me.id;
      const vol = volumeFor(m.id);
      const volNote = !self && vol !== 1 ? `<span class="tile-vol">${S.localMutes[m.id] ? 'مكتوم' : `${num(Math.round(vol * 100))}٪`}</span>` : '';
      return `<button type="button" class="tile${self ? ' self' : ''}${S.speaking.has(m.id) ? ' speaking' : ''}" data-uid="${esc(m.id)}" data-speak="${esc(m.id)}" ${self ? 'tabindex="-1"' : `aria-label="صوت ${esc(m.name)}"`}>
        <span class="tile-badges">${memberStatusIcons(m)}</span>${volNote}
        ${avatar(m, 64)}
        <span class="tile-name">${esc(m.name)}${self ? ' (أنت)' : ''}</span>
      </button>`;
    })
    .join('');
}

// Screen cards keep their <video> element between renders.
const screenCards = new Map(); // uid -> { el, sig }

function renderScreens() {
  const box = $('screens');
  const sharers = S.room ? membersIn(S.room).filter((m) => m.screen) : [];
  const ids = new Set(sharers.map((m) => m.id));
  for (const [uid, card] of screenCards) {
    if (!ids.has(uid)) { card.el.remove(); screenCards.delete(uid); }
  }
  for (const m of sharers) {
    const self = m.id === S.me.id;
    const watching = S.watching.has(m.id);
    const track = self ? S.screenStream?.getVideoTracks()[0] : S.screenVideo.get(m.id);
    const state = self ? (track ? 'self' : 'loading') : !watching ? 'cover' : track ? 'video' : 'loading';
    const sig = `${state}|${track?.id || ''}|${m.name}`;
    let card = screenCards.get(m.id);
    if (!card) {
      card = { el: document.createElement('div'), sig: '' };
      card.el.className = 'screen-card';
      card.el.dataset.uid = m.id;
      screenCards.set(m.id, card);
    }
    if (!card.el.isConnected) box.append(card.el);
    if (card.sig === sig) continue;
    card.sig = sig;
    const who = self ? 'أنت تشارك شاشتك' : `${esc(m.name)} يشارك شاشته`;
    if (state === 'cover' || state === 'loading') {
      card.el.innerHTML = `<div class="screen-cover">
        ${icon('screen')}
        <p>${who}</p>
        ${state === 'cover'
          ? `<button type="button" class="btn btn-accent" data-watch="${esc(m.id)}">${icon('eye')}<span>شاهد البث</span></button>`
          : '<p class="muted">يفتح البث…</p>'}
      </div>`;
    } else {
      card.el.innerHTML = `<video autoplay playsinline muted></video>
        <span class="live-chip">مباشر</span>
        <span class="label-chip">${icon('screen')}<span>${who}</span></span>
        <div class="screen-tools">
          <button type="button" class="icon-btn" data-fullscreen aria-label="ملء الشاشة">${icon('expand')}</button>
          ${self
            ? `<button type="button" class="icon-btn" data-stopshare aria-label="أوقف المشاركة">${icon('x')}</button>`
            : `<button type="button" class="icon-btn" data-unwatch="${esc(m.id)}" aria-label="أوقف المشاهدة">${icon('x')}</button>`}
        </div>`;
      const v = card.el.querySelector('video');
      v.srcObject = new MediaStream([track]);
      v.play().catch(() => {});
    }
  }
}

function renderBar() {
  const inRoom = Boolean(S.room);
  $('bar').hidden = !inRoom;
  const mic = $('micBtn');
  const hasMic = Boolean(S.micStream);
  const micOn = hasMic && !S.muted && !S.deaf;
  mic.className = `btn ${micOn ? 'on' : 'off'}`;
  mic.setAttribute('aria-pressed', String(micOn));
  mic.disabled = !hasMic && !S.joining;
  mic.querySelector('use').setAttribute('href', micOn ? '#i-mic' : '#i-mic-off');
  mic.querySelector('span').textContent = !hasMic && !S.joining ? 'بدون مايك' : micOn ? 'المايك' : 'المايك مقفول';

  const deaf = $('deafBtn');
  deaf.className = `btn${S.deaf ? ' off' : ''}`;
  deaf.setAttribute('aria-pressed', String(S.deaf));
  deaf.querySelector('use').setAttribute('href', S.deaf ? '#i-head-off' : '#i-head');
  deaf.querySelector('span').textContent = S.deaf ? 'السماعة مقفولة' : 'السماعة';

  const ptt = $('pttBtn');
  const pttOn = S.settings.mode === 'ptt';
  ptt.className = `btn${pttOn ? ' on' : ''}`;
  ptt.setAttribute('aria-pressed', String(pttOn));
  $('pttKeyLabel').textContent = S.settings.pttLabel;
  $('pttHold').hidden = !(inRoom && pttOn && hasMic);

  const share = $('shareBtn');
  share.hidden = !canShare;
  const sharing = Boolean(S.screenStream);
  share.className = `btn${sharing ? ' on' : ''}`;
  share.setAttribute('aria-pressed', String(sharing));
  share.querySelector('span').textContent = sharing ? 'أوقف المشاركة' : 'شارك شاشتك';
}

function renderNet() {
  const dot = $('netDot');
  dot.className = `net-dot ${S.online ? 'ok' : 'bad'}`;
  dot.title = S.online ? 'متصل بالمجلس' : 'يعيد الاتصال…';
}

// Chat -----------------------------------------------------------------------
function msgHtml(msg, prev) {
  const cont = prev && prev.uid === msg.uid && msg.ts - prev.ts < 3 * 60 * 1000;
  return `<div class="msg${cont ? ' cont' : ''}">
    ${avatar({ id: msg.uid, name: msg.name }, 36)}
    <div class="msg-body">
      <div class="msg-meta"><b>${esc(msg.name)}</b><time>${timeOf(msg.ts)}</time></div>
      <p>${linkify(msg.text)}</p>
    </div>
  </div>`;
}

function renderChat() {
  const box = $('msgs');
  const input = $('chatInput');
  $('chatTitle').textContent = S.room ? `دردشة ${roomById(S.room)?.name ?? 'الغرفة'}` : 'دردشة الغرفة';
  input.disabled = !S.room;
  input.placeholder = S.room ? 'اكتب رسالة…' : 'ادخل غرفة عشان تكتب';
  if (!S.room) {
    box.innerHTML = '<p class="chat-empty">ادخل غرفة عشان تشوف دردشتها وتكتب فيها.</p>';
  } else if (!S.chat.length) {
    box.innerHTML = '<p class="chat-empty">ما فيه رسائل للحين. ابدأ السالفة!</p>';
  } else {
    box.innerHTML = S.chat.map((m, i) => msgHtml(m, S.chat[i - 1])).join('');
    box.scrollTop = box.scrollHeight;
  }
  renderUnread();
}

function addChat(msg) {
  const box = $('msgs');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const prev = S.chat[S.chat.length - 1];
  S.chat.push(msg);
  if (S.chat.length === 1) box.innerHTML = '';
  box.insertAdjacentHTML('beforeend', msgHtml(msg, prev));
  if (nearBottom || msg.uid === S.me.id) box.scrollTop = box.scrollHeight;
  const chatHidden = matchMedia('(max-width: 900px)').matches && S.tab !== 'chat';
  if (msg.uid !== S.me.id && (chatHidden || document.hidden)) {
    if (chatHidden) S.unread++;
    audio.beep('message');
  }
  renderUnread();
}

function renderUnread() {
  const b = $('unread');
  b.hidden = S.unread === 0;
  b.textContent = num(S.unread);
}

function setTab(tab) {
  S.tab = tab;
  $('app').dataset.tab = tab;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-current', String(b.dataset.tab === tab)));
  if (tab === 'chat') {
    S.unread = 0;
    renderUnread();
    const box = $('msgs');
    box.scrollTop = box.scrollHeight;
  }
}

// ---------------------------------------------------------------------------
// Speaking indicator + connection quality loops
// ---------------------------------------------------------------------------
const lastLoud = new Map();
setInterval(() => {
  if (!S.room) return;
  const now = Date.now();
  const THRESHOLD = 0.02;
  for (const [k, p] of S.pulled) {
    if (p.kind === 'mic' && audio.level(k) > THRESHOLD) lastLoud.set(p.uid, now);
  }
  if (transmitting() && audio.localLevel() > THRESHOLD) lastLoud.set(S.me.id, now);
  const next = new Set();
  for (const [uid, t] of lastLoud) if (now - t < 300) next.add(uid);
  const changed = [...next].filter((u) => !S.speaking.has(u)).concat([...S.speaking].filter((u) => !next.has(u)));
  S.speaking = next;
  for (const uid of changed) {
    document.querySelectorAll(`[data-speak="${CSS.escape(uid)}"]`).forEach((el) => el.classList.toggle('speaking', next.has(uid)));
  }
}, 100);

setInterval(async () => {
  if (!S.room || S.joining) return;
  const conn = S.pub?.sessionId ? S.pub : S.sub;
  const rtt = conn ? await conn.rtt() : null;
  if (rtt !== S.rtt) {
    S.rtt = rtt;
    renderStage();
  }
}, 3000);

// ---------------------------------------------------------------------------
// Per-person volume popover
// ---------------------------------------------------------------------------
let popUid = null;
function openPopover(uid, anchor) {
  const m = S.members.find((x) => x.id === uid);
  if (!m) return;
  popUid = uid;
  const pop = $('popover');
  $('popAvatar').style.background = colorFor(uid);
  $('popAvatar').textContent = Array.from(m.name)[0] || '؟';
  $('popName').textContent = m.name;
  const vol = Math.round((S.volumes[uid] ?? 1) * 100);
  $('popVol').value = vol;
  $('popVolVal').textContent = `${num(vol)}٪`;
  $('popMute').textContent = S.localMutes[uid] ? 'رجّع صوته' : 'اكتمه عندي';
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  pop.style.top = `${r.bottom + 8 + h > innerHeight ? Math.max(8, r.top - h - 8) : r.bottom + 8}px`;
  $('popVol').focus();
}
function closePopover() {
  popUid = null;
  $('popover').hidden = true;
}
$('popVol').addEventListener('input', (e) => {
  if (!popUid) return;
  const v = Number(e.target.value);
  S.volumes[popUid] = v / 100;
  store.set('volumes', S.volumes);
  $('popVolVal').textContent = `${num(v)}٪`;
  applyVolumes(popUid);
  renderStage();
});
$('popMute').addEventListener('click', () => {
  if (!popUid) return;
  S.localMutes[popUid] = !S.localMutes[popUid];
  if (!S.localMutes[popUid]) delete S.localMutes[popUid];
  store.set('localMutes', S.localMutes);
  $('popMute').textContent = S.localMutes[popUid] ? 'رجّع صوته' : 'اكتمه عندي';
  applyVolumes(popUid);
  renderStage();
});
document.addEventListener('pointerdown', (e) => {
  if (popUid && !$('popover').contains(e.target) && !e.target.closest('.tile')) closePopover();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePopover(); });

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
let capturingKey = false;
let pendingKey = null;

async function refreshDevices() {
  const sel = $('setMic');
  let mics = [];
  try {
    mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  } catch {}
  sel.innerHTML = '<option value="">المايك الافتراضي</option>' + mics
    .filter((d) => d.deviceId && d.deviceId !== 'default')
    .map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `مايك ${num(i + 1)}`)}</option>`)
    .join('');
  sel.value = S.settings.micId;
  if (sel.value !== S.settings.micId) sel.value = '';
}

function openSettings() {
  $('setName').value = S.me.name;
  document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === S.settings.mode; });
  pendingKey = { code: S.settings.pttKey, label: S.settings.pttLabel };
  $('setKey').textContent = `الزر الحالي: ${pendingKey.label} (اضغط عشان تغيّره)`;
  document.querySelectorAll('input[name=noise]').forEach((r) => {
    r.checked = r.value === S.settings.noise;
    if (r.value === 'ai') r.disabled = !aiNoiseSupported();
  });
  document.querySelectorAll('input[name=quality]').forEach((r) => { r.checked = r.value === S.settings.quality; });
  $('setHeadset').checked = S.settings.headset;
  refreshDevices();
  $('settings').showModal();
}

$('setKey').addEventListener('click', () => {
  capturingKey = true;
  $('setKey').classList.add('listening');
  $('setKey').textContent = 'اضغط الزر اللي تبيه الحين…';
});
window.addEventListener('keydown', (e) => {
  if (!capturingKey) return;
  e.preventDefault();
  e.stopPropagation();
  capturingKey = false;
  $('setKey').classList.remove('listening');
  if (e.key !== 'Escape') {
    const label = e.key.length === 1 ? e.key.toUpperCase() : e.code.replace(/^Key|^Digit/, '');
    pendingKey = { code: e.code, label };
  }
  $('setKey').textContent = `الزر الحالي: ${pendingKey.label} (اضغط عشان تغيّره)`;
}, true);

$('settingsClose').addEventListener('click', () => $('settings').close());
$('settingsForm').addEventListener('submit', async (e) => {
  const name = $('setName').value.trim().slice(0, 24);
  if (!name) { e.preventDefault(); return; }
  const noise = document.querySelector('input[name=noise]:checked')?.value || S.settings.noise;
  const quality = document.querySelector('input[name=quality]:checked')?.value || S.settings.quality;
  const headset = $('setHeadset').checked;
  const micChanged = $('setMic').value !== S.settings.micId || noise !== S.settings.noise || headset !== S.settings.headset;
  const qualityChanged = quality !== S.settings.quality;
  if (name !== S.me.name) {
    S.me.name = name;
    store.set('name', name);
    send({ t: 'rename', name });
  }
  S.settings.micId = $('setMic').value;
  S.settings.noise = noise;
  S.settings.quality = quality;
  S.settings.headset = headset;
  S.settings.pttKey = pendingKey.code;
  S.settings.pttLabel = pendingKey.label;
  const mode = document.querySelector('input[name=mode]:checked')?.value || 'open';
  store.set('settings', S.settings);
  setMode(mode);
  if (qualityChanged && S.room) {
    // A new bitrate needs a fresh connection to the voice server; reconnect quietly.
    recover('نطبّق جودة الصوت الجديدة…');
  } else if (micChanged && S.room && S.micTx) {
    await swapMic();
  }
  render();
});

async function swapMic() {
  try {
    const mic = await getMic();
    applyMicGate(mic.track);
    await S.micTx.sender.replaceTrack(mic.track);
    S.mic?.stop();
    S.mic = mic;
    S.micStream = mic.stream;
    audio.setLocal(mic.stream);
    toast(mic.ai ? 'المايك جاهز مع تنقية الذكاء الاصطناعي' : 'غيّرنا إعدادات المايك');
  } catch (err) {
    console.warn('swap mic', err);
    toast('ما قدرنا نغيّر المايك.', { error: true });
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
document.addEventListener('click', (e) => {
  const roomBtn = e.target.closest('[data-room]');
  if (roomBtn) {
    if (roomBtn.dataset.room === S.room) setTab('call');
    else joinRoom(roomBtn.dataset.room);
    return;
  }
  const tile = e.target.closest('.tile');
  if (tile && !tile.classList.contains('self')) {
    if (popUid === tile.dataset.uid) closePopover();
    else openPopover(tile.dataset.uid, tile);
    return;
  }
  const watch = e.target.closest('[data-watch]');
  if (watch) {
    audio.ensure();
    S.watching.add(watch.dataset.watch);
    renderScreens();
    reconcile();
    return;
  }
  const unwatch = e.target.closest('[data-unwatch]');
  if (unwatch) {
    S.watching.delete(unwatch.dataset.unwatch);
    renderScreens();
    reconcile();
    return;
  }
  if (e.target.closest('[data-stopshare]')) { stopShare(); return; }
  const fs = e.target.closest('[data-fullscreen]');
  if (fs) {
    const card = fs.closest('.screen-card');
    const v = card.querySelector('video');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (card.requestFullscreen) card.requestFullscreen().catch(() => {});
    else if (v?.webkitEnterFullscreen) v.webkitEnterFullscreen();
    return;
  }
  const tab = e.target.closest('.tabs [data-tab]');
  if (tab) setTab(tab.dataset.tab);
});

$('micBtn').addEventListener('click', toggleMute);
$('deafBtn').addEventListener('click', toggleDeaf);
$('pttBtn').addEventListener('click', () => {
  setMode(S.settings.mode === 'ptt' ? 'open' : 'ptt');
  toast(S.settings.mode === 'ptt'
    ? `اضغط وتكلم شغّال: اضغط ${S.settings.pttLabel} مع الاستمرار وأنت تتكلم`
    : 'المايك صار مفتوح');
});
$('shareBtn').addEventListener('click', () => (S.screenStream ? stopShare() : startShare()));
$('leaveBtn').addEventListener('click', () => leaveRoom());
$('settingsBtn').addEventListener('click', openSettings);

const hold = $('pttHold');
hold.addEventListener('pointerdown', (e) => { e.preventDefault(); hold.setPointerCapture?.(e.pointerId); setPtt(true); });
['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => hold.addEventListener(ev, () => setPtt(false)));
hold.addEventListener('contextmenu', (e) => e.preventDefault());

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || !S.room) return;
  send({ t: 'chat', text });
  input.value = '';
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
});
document.addEventListener('pointerdown', () => {
  if (audio.ctx && audio.ctx.state !== 'running') audio.ctx.resume().catch(() => {});
}, { capture: true });

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
function start() {
  $('login').hidden = true;
  $('app').hidden = false;
  if (isTouch) document.body.classList.add('touch');
  setTab('call');
  render();
  renderChat();
  connect();
}

$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('loginName').value.trim().slice(0, 24);
  if (!name) return;
  S.me.name = name;
  store.set('name', name);
  audio.ensure();
  start();
});

if (S.me.name) start();
else {
  $('login').hidden = false;
  $('loginName').focus();
}

// Handy for debugging from the browser console.
window.__majlis = { S, audio };
