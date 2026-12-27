import { SfuConnection } from './sfu.js';
import { AudioEngine } from './audio.js';
import { openMic, aiNoiseSupported } from './mic.js';
import { WatchParty, parseYouTube } from './watch.js';
import { cardHtml, faceHtml, imgUrl, NAME_FONTS, showReveal, CardEditor } from './cards.js';
import { playFx } from './card-fx.js';
import { animateTab, swipeTabs, placePill } from './tab-motion.js';
import { VoiceRecorder, canRecord, voiceHtml, toggleVoice, rebindVoice, fmtDur } from './voice-note.js';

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

// Opus bitrates (bits/second): always the highest quality.
const QUALITY = { mic: 128000, screenAudio: 256000 };

// Screen share: always 1080p at 60 fps, sent in three sizes (full, half, quarter) so viewers
// with weak internet automatically get a lighter copy instead of a frozen picture.
const SCREEN = { width: 1920, height: 1080, fps: 60, bitrate: 6_000_000, hint: 'motion', keep: 'maintain-framerate' };

const REACTIONS = ['👍', '😂', '❤️', '🔥', '😮', '😢'];
const IMG_MAX = 1_500_000;
const FILE_MAX = 10_000_000; // any file, in private messages only (when the site has no file bucket)
const BIG_FILE_MAX = 2_000_000_000; // with the bucket: up to 2 GB, sent in pieces

function loadSettings() {
  const saved = store.get('settings', {});
  const s = { mode: 'open', pttKey: 'KeyV', pttLabel: 'V', micId: '', notify: false, sounds: true, filter: false, ...saved };
  delete s.quality; // older versions let people pick a lower voice quality
  // The voice goes out as the mic hears it unless the filter is switched on in settings.
  // Filter on: AI on computers, the browser's own cleanup on phones (the AI model is too heavy
  // for some phones) and where AI isn't supported; echo removal comes with it.
  delete s.headset;
  s.noise = !s.filter ? 'off' : !IS_PHONE && aiNoiseSupported() ? 'ai' : 'browser';
  delete s.screen; // older versions let people pick a screen-share quality
  return s;
}

const S = {
  me: { id: store.get('id', null), name: store.get('name', ''), status: store.get('status', '') },
  token: null, // from the private link Saud sends; no token, no entry
  cards: new Map(), // person id -> their card (name, nick, photo, banner, …)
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
  pulled: new Map(), // key -> { mid, kind, uid, conn? } (voices have a connection of their own: conn)
  ice: null, // the ICE servers of the current call
  failed: new Map(), // key -> retry-after timestamp
  screenVideo: new Map(), // uid -> MediaStreamTrack
  camStream: null, // my camera
  camTx: null,
  camTrack: null, // the name others pull it by
  camVideo: new Map(), // uid -> their camera track
  conv: 'room', // which chat is open: the room's, or "dm:<person id>"
  chats: new Map(), // conversation -> messages (loaded ones)
  dms: new Map(), // person id -> { name, ts, unread }
  people: new Map(), // everyone who has used the site: id -> name
  roomUnread: 0,
  replyTo: null,
  editing: null, // my message being edited
  typing: new Map(), // "<conversation>|<uid>" -> { name, until, ch }
  admin: false,
  adminKey: store.get('adminKey', null),
  fmute: false,
  invite: new URLSearchParams(location.search).get('room'),
  inviteDm: new URLSearchParams(location.search).get('dm'),
  tab: 'call',
  speaking: new Set(),
  rtt: null,
};
// The messages of whichever conversation is open.
Object.defineProperty(S, 'chat', {
  get: () => S.chats.get(S.conv) || [],
  set: (v) => S.chats.set(S.conv, v),
});

// The owner's link (…/#admin=<key>) is remembered on this device and then hidden from the address bar.
{
  const key = new URLSearchParams(location.hash.slice(1)).get('admin');
  if (key) {
    S.adminKey = key;
    store.set('adminKey', key);
    history.replaceState(null, '', location.pathname + location.search);
  }
}
// A private link (…/دخول/<token>) is remembered on this device, then the address bar goes back to "/".
{
  let path = location.pathname;
  try { path = decodeURIComponent(path); } catch {}
  const m = path.match(/^\/(?:in|دخول)\/([a-z0-9]{5}-[a-z0-9]{5})\/?$/);
  const owner = path.match(/^\/(?:in|دخول)\/([a-z0-9]{5}(?:-[a-z0-9]{5}){3})\/?$/);
  // The group link (…/شلة/<code>): stays in the address bar until they pick their name.
  const group = path.match(/^\/(?:all|شلة)\/([a-z0-9]{5}(?:-[a-z0-9]{5}){2})\/?$/);
  if (m) store.set('token', m[1]);
  if (owner) S.ownerLink = owner[1];
  if (group) S.groupCode = group[1];
  if (m || owner) history.replaceState(null, '', `/${location.search}${location.hash}`);
  S.token = store.get('token', null);
}
if (!S.me.id) {
  S.me.id = (crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now()).replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  store.set('id', S.me.id);
}

const audio = new AudioEngine();
audio.quiet = S.settings.sounds === false;
// Watching YouTube together: lives at the top of the screens area.
const watch = new WatchParty({
  box: document.getElementById('screens'),
  send: (op, extra = {}) => send({ t: 'watch', op, ...extra }),
  toast: (text, opts) => toast(text, opts),
  icon: (name, cls) => icon(name, cls),
});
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
const avatar = (m, size) => faceHtml(S.cards.get(m.id) || { name: m.name }, `avatar avatar-${size}`, colorFor(m.id));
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
  const q = new URLSearchParams({ token: S.token || '', status: '' });
  const ws = new WebSocket(`${proto}://${location.host}/ws?${q}`);
  S.ws = ws;
  ws.onopen = () => {
    wsRetry = 0;
    S.online = true;
    renderNet();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
    if (S.adminKey) send({ t: 'auth', key: S.adminKey });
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
    if (e.code === 4003) {
      // The link was replaced or the account removed.
      S.token = null;
      store.set('token', null);
      leaveRoom({ silent: true });
      showLocked('الرابط هذا ما عاد يشتغل. اطلب رابط جديد.');
      return;
    }
    if (e.code === 4001) {
      S.replaced = true;
      leaveRoom({ silent: true });
      toast('فتحت الموقع من جهاز أو تبويب ثاني. حدّث الصفحة عشان ترجع هنا.', { error: true, ms: 0 });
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
    cam: S.camTrack,
  };
}

function sendJoin() {
  send({ t: 'join', room: S.room, ...mediaInfo(), muted: S.muted || S.deaf, deaf: S.deaf });
}

const roomName = (id) => roomById(id)?.name ?? '';
const personName = (id) => S.members.find((m) => m.id === id)?.name || S.people.get(id) || S.dms.get(id)?.name || '؟';
// Is this conversation on screen right now?
const convVisible = (ch) => S.conv === ch && !(matchMedia('(max-width: 900px)').matches && S.tab !== 'chat');

function onServer(m) {
  switch (m.t) {
    case 'welcome':
      S.me.id = m.me.id;
      S.me.name = m.me.name;
      store.set('id', S.me.id);
      store.set('name', S.me.name);
      S.cards = new Map((m.cards || []).map((c) => [c.id, c]));
      if (m.me.owner) S.admin = true;
      if (m.accounts) editor.setData(m);
      if (m.reveal && S.cards.get(S.me.id)) showReveal(S.cards.get(S.me.id), () => audio.ensure());
      S.rooms = m.rooms;
      S.people = new Map((m.people || []).map((p) => [p.id, p.name]));
      S.dms = new Map((m.dms || []).map((d) => [d.peer, { name: d.name, ts: d.ts, unread: d.unread }]));
      setMembers(m.members, true);
      syncPush();
      showInvite();
      if (S.inviteDm) { const peer = S.inviteDm; S.inviteDm = null; history.replaceState(null, '', location.pathname); openDm(peer); }
      renderConvs();
      renderUnread();
      break;
    case 'members':
      setMembers(m.members, false);
      break;
    case 'cards':
      S.cards = new Map((m.cards || []).map((c) => [c.id, c]));
      if (S.cards.get(S.me.id)) S.me.name = S.cards.get(S.me.id).name;
      for (const c of S.cards.values()) S.people.set(c.id, c.name);
      render();
      renderChat({ keepScroll: true });
      renderConvs();
      break;
    case 'accounts': editor.setData(m); break;
    case 'acct-saved': editor.onSaved(m); break;
    case 'acct-error': editor.onError(m); break;
    case 'rooms':
      S.rooms = m.rooms;
      if (S.room && !roomById(S.room)) leaveRoom({ silent: true });
      render();
      renderConvs();
      break;
    case 'history': {
      const ch = m.ch === 'room' ? 'room' : m.ch;
      if (ch === 'room' && m.room !== S.room) break;
      S.chats.set(ch, m.msgs || []);
      if (S.conv === ch) renderChat();
      break;
    }
    case 'chat':
      if (m.ch === 'room' && m.room !== S.room) break;
      S.typing.delete(`${m.ch}|${m.msg.uid}`);
      renderTyping();
      onChat(m.ch, m.msg);
      break;
    case 'chat-update':
      if (m.ch === 'room' && m.room !== S.room) break;
      updateChat(m.ch, m.msg);
      break;
    case 'chat-del':
      if (m.ch === 'room' && m.room !== S.room) break;
      removeChat(m.ch, m.id);
      break;
    case 'typing':
      if (m.ch === 'room' && m.room !== S.room) break;
      if (m.uid !== S.me.id) {
        S.typing.set(`${m.ch}|${m.uid}`, { name: m.name, until: Date.now() + 4000, ch: m.ch });
        renderTyping();
      }
      break;
    case 'mention': showMention(m); break;
    case 'kicked':
      if (S.room === m.room || S.joining) leaveRoom({ silent: true });
      toast(`${m.by} طلّعك من الروم`, { error: true, ms: 5000 });
      break;
    case 'move':
      toast(`${m.by} نقلك إلى ${roomName(m.room)}`);
      joinRoom(m.room, { moved: true });
      break;
    case 'move-ok':
      toast(`نقلت ${personName(m.uid)} إلى ${roomName(m.room)}`);
      break;
    case 'move-denied':
      toast({ owner: 'ما تقدر تنقل المشرف.', locked: 'الروم مقفول، ما تقدر تنقل أحد له.', kicked: 'هذا الشخص مطرود من هذا الروم دقيقتين.',
        not_in_room: 'تقدر تنقل بس اللي داخل مكالمة.', slow: 'شوي شوي، جرّب بعد ثانية.' }[m.reason] || 'ما قدرنا ننقله.', { error: true });
      break;
    case 'join-denied':
      if (S.room === m.room) leaveRoom({ silent: true });
      toast(m.reason === 'locked' ? 'الروم مقفول.' : m.reason === 'kicked' ? 'طلّعوك من هذا الروم. تقدر ترجع بعد دقيقتين.' : 'الروم انحذف.', { error: true });
      break;
    case 'room-created':
      joinRoom(m.room);
      break;
    case 'notice':
      if (m.code === 'too_many_rooms') toast('فيه رومات مؤقتة كثير. ادخلوا واحد منها أو انتظروا تنحذف.', { error: true });
      if (m.code === 'queue_full') toast('قائمة الفيديوهات مليانة (٢٥).', { error: true });
      break;
    case 'auth':
      if (m.ok && !S.admin) toast('هلا 👑 عندك صلاحيات المشرف.');
      if (!m.ok) { S.adminKey = null; store.set('adminKey', null); }
      S.admin = m.ok;
      render();
      break;
    case 'watch':
      if (m.room === S.room) watch.set(m.state, m.now);
      break;
  }
}

function setMembers(members, initial) {
  const before = new Set(S.room ? membersIn(S.room).map((m) => m.id) : []);
  S.members = members;
  for (const m of members) S.people.set(m.id, m.name);
  const fmute = Boolean(members.find((m) => m.id === S.me.id)?.fmute);
  if (fmute !== S.fmute) {
    S.fmute = fmute;
    applyMicGate();
    if (!initial) toast(fmute ? 'المشرف كتم مايكك.' : 'المشرف رجّع لك المايك.', { error: fmute });
  }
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
  });
}

const micSendOptions = () => {
  const bitrate = QUALITY.mic;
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

async function joinRoom(roomId, { moved = false } = {}) {
  if (S.replaced || S.joining || S.room === roomId) return;
  const room = roomById(roomId);
  if (!room) return;
  if (room.locked && !S.admin && !moved) {
    toast(`الروم مقفول${room.lockedBy ? ` (قفلها ${room.lockedBy})` : ''}.`, { error: true });
    return;
  }
  audio.ensure();
  S.joining = true;
  try {
    if (S.room) await leaveRoom({ silent: true });
    S.room = roomId;
    S.micTx = null;
    S.chats.set('room', []);
    S.roomUnread = 0;
    S.typing.clear();
    // Entering a room shows its chat; private conversations stay one tap away.
    if (S.conv !== 'room') hideMention();
    S.conv = 'room';
    clearReply();
    setTab('call');
    render();
    renderChat();
    renderConvs();

    const ice = await getIce();
    S.ice = ice;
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
        : 'ما قدرنا نوصلك للروم. جرّب مرة ثانية.';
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
  if (S.camStream) stopCam({ notify: false });
  S.camVideo.clear();
  send({ t: 'leave' });
  S.pub?.close();
  S.sub?.close();
  S.pub = S.sub = null;
  for (const p of S.pulled.values()) p.conn?.close();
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
  if (recorder && recCh === 'room') cancelRecording();
  S.chats.delete('room');
  S.roomUnread = 0;
  S.typing.clear();
  if (S.conv === 'room') clearReply();
  watch.close();
  if (!silent && wasIn) audio.beep('disconnect');
  render();
  renderChat();
  renderConvs();
  renderUnread();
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
    if (m.mic && !m.fmute) want.set(`${m.sessionId}/${m.mic}`, { kind: 'mic', uid: m.id, sessionId: m.sessionId, trackName: m.mic });
    // Cameras show in small tiles: the half-size copy is plenty, and light on everyone's internet.
    if (m.cam) want.set(`${m.sessionId}/${m.cam}`, { kind: 'cam', uid: m.id, sessionId: m.sessionId, trackName: m.cam, simulcast: true, rid: 'h' });
    if (m.screen && S.watching.has(m.id)) {
      want.set(`${m.sessionId}/${m.screen.video}`, { kind: 'screen', uid: m.id, sessionId: m.sessionId, trackName: m.screen.video, simulcast: Boolean(m.screen.sim) });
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

// Each person's voice comes on a connection of its own. Adding or dropping a track means
// renegotiating the connection it rides on, and with the real voice server that briefly cut every
// voice on it; this way someone coming in or going out never touches the voices already playing.
// Cameras and screens share one connection (S.sub).
async function reconcileOnce() {
  let sub = S.sub;
  if (!sub) return;
  const want = wantedTracks();

  const drop = [...S.pulled.keys()].filter((k) => !want.has(k));
  if (drop.length) {
    const mids = [];
    for (const k of drop) {
      const p = S.pulled.get(k);
      if (p.conn) p.conn.close(); // a voice: its own connection just closes, nothing else is touched
      else if (p.mid) mids.push(p.mid);
      detachTrack(k, p);
      S.pulled.delete(k);
    }
    if (mids.length && ![...S.pulled.values()].some((p) => !p.conn)) {
      // Nothing left to receive on the shared connection. Browsers refuse to renegotiate a connection
      // with every track closed, which would break receiving the next camera or screen; start a fresh one.
      const fresh = new SfuConnection(sub.pc.getConfiguration().iceServers);
      watchConnection(fresh);
      S.sub = fresh;
      sub.close();
      sub = fresh;
    } else if (mids.length) {
      await sub.closeMids(mids).catch((e) => console.warn('close', e));
    }
  }
  if (sub !== S.sub) return;

  const now = Date.now();
  const add = [...want].filter(([k]) => !S.pulled.has(k) && !((S.failed.get(k) || 0) > now));
  if (!add.length) return;
  // Reserve the keys so a parallel pass does not pull them twice.
  add.forEach(([k, w]) => S.pulled.set(k, { mid: null, ...w }));
  const failed = (k) => {
    S.pulled.delete(k);
    S.failed.set(k, Date.now() + 2500);
    setTimeout(reconcile, 2600);
  };

  const voices = add.filter(([, w]) => w.kind === 'mic');
  const others = add.filter(([, w]) => w.kind !== 'mic');
  await Promise.all([
    ...voices.map(([k, w]) => pullVoice(k, w, sub)),
    (async () => {
      if (!others.length) return;
      const results = await sub
        .pull(others.map(([k, w]) => ({ sessionId: w.sessionId, trackName: w.trackName, simulcast: w.simulcast, rid: w.rid, onTrack: (track) => attachTrack(k, w, track) })))
        .catch((err) => {
          console.warn('pull', err);
          return others.map(() => ({ ok: false }));
        });
      if (sub !== S.sub) return;
      results.forEach((r, i) => {
        const [k, w] = others[i];
        if (r.ok) S.pulled.set(k, { mid: r.mid, ...w });
        else failed(k);
      });
    })(),
  ]);

  async function pullVoice(k, w, forSub) {
    const conn = new SfuConnection(S.ice || forSub.pc.getConfiguration().iceServers);
    watchVoice(k, conn);
    S.pulled.set(k, { mid: null, ...w, conn });
    const [r] = await conn
      .pull([{ sessionId: w.sessionId, trackName: w.trackName, onTrack: (track) => attachTrack(k, w, track) }])
      .catch((err) => {
        console.warn('pull voice', err);
        return [{ ok: false }];
      });
    // Left the room, or this voice was dropped while it connected.
    if (forSub !== S.sub || S.pulled.get(k)?.conn !== conn) { conn.close(); return; }
    if (r.ok) S.pulled.set(k, { mid: r.mid, ...w, conn });
    else { conn.close(); failed(k); }
  }
}

// A voice's own connection broke: drop just that voice and pull it again.
function watchVoice(key, conn) {
  const redo = () => {
    const p = S.pulled.get(key);
    if (p?.conn !== conn) return;
    detachTrack(key, p);
    S.pulled.delete(key);
    conn.close();
    reconcile();
  };
  conn.pc.addEventListener('connectionstatechange', () => {
    const st = conn.pc.connectionState;
    if (st === 'failed') redo();
    else if (st === 'disconnected') setTimeout(() => { if (conn.pc.connectionState === 'disconnected') redo(); }, 6000);
  });
}

function attachTrack(key, w, track) {
  if (w.kind === 'screen') {
    S.screenVideo.set(w.uid, track);
    renderScreens();
  } else if (w.kind === 'cam') {
    S.camVideo.set(w.uid, track);
    renderStage();
  } else {
    audio.addRemote(key, track, volumeFor(w.uid));
  }
}

function detachTrack(key, p) {
  if (p.kind === 'screen') {
    S.screenVideo.delete(p.uid);
    renderScreens();
  } else if (p.kind === 'cam') {
    S.camVideo.delete(p.uid);
    renderStage();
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
const transmitting = () => Boolean(S.micStream) && !S.fmute && !S.muted && !S.deaf && (S.settings.mode !== 'ptt' || S.pttDown);

function applyMicGate(track = S.mic?.track) {
  // Disabled tracks still send silence, which keeps the SFU publication alive.
  if (track) track.enabled = transmitting();
}

function toggleMute() {
  audio.ensure();
  if (S.fmute) { toast('المشرف كاتم مايكك.', { error: true }); return; }
  if (S.deaf) { S.deaf = false; S.muted = false; audio.setDeaf(false); }
  else S.muted = !S.muted;
  store.set('muted', S.muted);
  audio.beep(S.muted ? 'mute' : 'unmute');
  applyMicGate();
  send({ t: 'state', muted: S.muted || S.deaf, deaf: S.deaf });
  render();
  // Animated directly, so a redraw of the button can't cut it short.
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $('micBtn').animate(S.muted
      ? [{ transform: 'none' }, { transform: 'translateX(-5px) rotate(-6deg)' }, { transform: 'translateX(5px) rotate(6deg)' }, { transform: 'translateX(-4px) rotate(-4deg)' }, { transform: 'translateX(3px) rotate(3deg)' }, { transform: 'none' }]
      : [{ transform: 'none' }, { transform: 'scale(1.15)', offset: .4 }, { transform: 'none' }],
    { duration: 400, easing: S.muted ? 'ease' : 'cubic-bezier(.2,1.8,.4,1)' });
  }
}

function toggleDeaf() {
  audio.ensure();
  S.deaf = !S.deaf;
  if (S.deaf) audio.beep('deafen');
  audio.setDeaf(S.deaf);
  watch.setDeaf(S.deaf);
  if (!S.deaf) audio.beep('undeafen');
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
// Toggle Mute: one press mutes, the next unmutes (works while the site's tab is the one in front).
window.addEventListener('keydown', (e) => {
  if (!S.settings.muteKey || capturingKey || e.repeat || isTyping(e.target) || e.code !== S.settings.muteKey) return;
  if (S.settings.mode === 'ptt' && e.code === S.settings.pttKey) return;
  e.preventDefault();
  toggleMute();
});

// ---------------------------------------------------------------------------
// Screen sharing
// ---------------------------------------------------------------------------
async function startShare() {
  if (!S.room || !S.pub || S.screenStream) return;
  const preset = SCREEN;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: preset.fps, max: preset.fps }, width: { max: preset.width }, height: { max: preset.height } },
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
  try { video.contentHint = preset.hint; } catch {}
  const tag = Date.now().toString(36);
  // Simulcast: full size, half size and quarter size. The voice server sends each viewer
  // the best one their connection can take, and switches by itself when it changes.
  const encodings = [
    { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: preset.bitrate, maxFramerate: preset.fps, priority: 'high' },
    { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: Math.round(preset.bitrate * 0.3), maxFramerate: Math.min(preset.fps, 30) },
    { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: Math.round(preset.bitrate * 0.1), maxFramerate: 15 },
  ];
  const items = [{ track: video, name: `screen-${tag}`, encodings }];
  if (sound) {
    const bitrate = QUALITY.screenAudio;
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
    S.screenTracks = { video: items[0].name, audio: sound ? items[1].name : null, sim: true };
    try {
      // Games: keep it smooth when the network struggles. Text: keep it sharp.
      const sender = S.screenTx[0].sender;
      const params = sender.getParameters();
      params.degradationPreference = preset.keep;
      await sender.setParameters(params);
    } catch {}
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
  unpublishTx(tx);
  if (notify) send({ t: 'media', ...mediaInfo() });
  render();
}

// Stop sending some tracks. If nothing else would be left, start a fresh connection instead:
// browsers refuse to renegotiate a connection with every track closed.
function unpublishTx(tx) {
  const pub = S.pub;
  if (!tx || !pub) return;
  const others = pub.pc.getTransceivers().filter((t) => t.mid && !tx.includes(t) && t.direction !== 'stopped' && t.currentDirection !== 'stopped');
  if (!others.length) {
    const fresh = new SfuConnection(pub.pc.getConfiguration().iceServers);
    watchConnection(fresh);
    S.pub = fresh;
    pub.close();
    return;
  }
  pub.unpublish(tx).catch(() => {});
}

// Camera ---------------------------------------------------------------------
async function startCam() {
  if (!S.room || !S.pub || S.camStream || camStarting) return;
  camStarting = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 }, facingMode: 'user' },
    });
  } catch (err) {
    camStarting = false;
    toast(err.name === 'NotAllowedError'
      ? 'ما سمحت للكاميرا. تقدر تسمح لها من إعدادات المتصفح.'
      : 'ما قدرنا نشغّل الكاميرا.', { error: true });
    return;
  }
  const track = stream.getVideoTracks()[0];
  try { track.contentHint = 'motion'; } catch {}
  const name = `cam-${Date.now().toString(36)}`;
  // Three sizes, like screen share: each viewer gets the one their connection can take.
  const encodings = [
    { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 1_500_000, maxFramerate: 30 },
    { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 500_000, maxFramerate: 30 },
    { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 150_000, maxFramerate: 15 },
  ];
  try {
    if (!S.room || !S.pub) throw new Error('left');
    S.camStream = stream;
    S.camTx = await S.pub.publish([{ track, name, encodings }]);
    S.camTrack = name;
    track.addEventListener('ended', () => stopCam());
    send({ t: 'media', ...mediaInfo() });
  } catch (err) {
    console.warn('camera', err);
    stream.getTracks().forEach((t) => t.stop());
    S.camStream = null;
    S.camTx = null;
    S.camTrack = null;
    if (S.room) toast('ما قدرنا نشغّل الكاميرا.', { error: true });
  } finally {
    camStarting = false;
    render();
  }
}
let camStarting = false;

function stopCam({ notify = true } = {}) {
  if (!S.camStream) return;
  const tx = S.camTx;
  S.camStream.getTracks().forEach((t) => t.stop());
  S.camStream = null;
  S.camTx = null;
  S.camTrack = null;
  unpublishTx(tx);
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
  else if (m.fmute || m.muted || !m.mic) parts.push(icon('mic-off', 'off'));
  return parts.join('');
}

function renderMe() {
  const me = { id: S.me.id, name: S.me.name };
  $('meAvatar').outerHTML = faceHtml(S.cards.get(me.id) || me, 'avatar avatar-40', colorFor(me.id)).replace('<span ', '<span id="meAvatar" ');
  $('adminBtn').hidden = !S.admin;
  $('meName').textContent = me.name;
}

// Restart a one-shot CSS animation on an element.
const replay = (el, cls) => { if (!el) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };
// Who just arrived somewhere (joined a room, left one, came online): they pop in once.
const lastPlace = new Map();
let fresh = new Set();
function noteArrivals() {
  const first = !lastPlace.size;
  fresh = new Set();
  const now = new Map(S.members.map((m) => [m.id, m.room || '']));
  if (!first) for (const [id, place] of now) if (lastPlace.get(id) !== place) fresh.add(id);
  lastPlace.clear();
  for (const [id, place] of now) lastPlace.set(id, place);
}

const crown = (m) => (m.admin ? `<span class="crown" title="المشرف">${icon('crown')}</span>` : '');
// Drag someone onto a room to move them there. The owner can move anyone online; everyone else
// can move people who are in a call, but not the owner.
const canDrag = (id) => {
  if (id === S.me.id) return false;
  const m = S.members.find((x) => x.id === id);
  return Boolean(m) && (S.admin || (Boolean(m.room) && !S.members.some((x) => x.id === id && x.admin)));
};
const dragAttr = (id) => (canDrag(id) ? ' draggable="true"' : '');
const miniHtml = (m) => `<div class="mini${fresh.has(m.id) ? ' pin' : ''}${S.speaking.has(m.id) ? ' speaking' : ''}${m.id === S.me.id ? ' self' : ''}" data-speak="${esc(m.id)}" data-person="${esc(m.id)}" title="${esc(m.name)}"${dragAttr(m.id)}>${avatar(m, 24)}
  <span class="who"><span class="who-name">${esc(m.name)}${crown(m)}</span></span>${memberStatusIcons(m)}</div>`;

// Everyone, the way Discord lists members: who's online (and where), then everyone else, including people who haven't opened their link yet.
function peopleHtml() {
  const on = [...S.members].sort((a, b) => Number(Boolean(b.admin)) - Number(Boolean(a.admin)) || a.name.localeCompare(b.name, 'ar'));
  const onIds = new Set(on.map((m) => m.id));
  const off = [...S.cards.values()].filter((c) => !onIds.has(c.id)).sort((a, b) => Number(b.owner) - Number(a.owner) || a.name.localeCompare(b.name, 'ar'));
  const row = (id, name, sub, online, extra = '') => `<div class="pp${online ? ' on' : ''}${id === S.me.id ? ' self' : ''}${S.speaking.has(id) ? ' speaking' : ''}" data-speak="${esc(id)}" data-person="${esc(id)}" title="${esc(name)}"${online ? dragAttr(id) : ''}>
    <span class="pp-av">${avatar({ id, name }, 32)}<i class="pp-dot"></i></span>
    <span class="pp-t"><span class="pp-n">${esc(name)}${extra}</span>${sub ? `<small>${sub}</small>` : ''}</span></div>`;
  const onRows = on.map((m) => row(m.id, m.name, m.room ? `في ${esc(roomName(m.room))}` : esc(S.cards.get(m.id)?.nick || ''), true, crown(m))).join('');
  const offRows = off.map((c) => row(c.id, c.name, c.joined || c.owner ? esc(c.nick || '') : 'غير متصل', false, c.owner ? crown({ admin: true }) : '')).join('');
  return `<div class="people"><div class="section-label">متصلين — ${num(on.length)}</div>${onRows}
    ${off.length ? `<div class="section-label">غير متصلين — ${num(off.length)}</div>${offRows}` : ''}</div>`;
}

let roomsStale = false;
function renderRooms() {
  // Redrawing the list mid-drag would pull the dragged name out from under the mouse.
  if (document.body.classList.contains('dragging-person')) { roomsStale = true; return; }
  noteArrivals();
  $('rooms').innerHTML = S.rooms
    .map((r) => {
      const ms = membersIn(r.id);
      const current = r.id === S.room;
      return `<button type="button" class="room${current ? ' current' : ''}" data-room="${r.id}" ${current ? 'aria-current="true"' : ''}>
        <div class="room-top">${icon(r.icon || 'hash')}<span class="room-name">${esc(r.name)}</span>${r.locked ? icon('lock', 'room-lock') : ''}<span class="room-count">${num(ms.length)}</span></div>
        ${ms.length ? `<div class="room-members">${ms.map(miniHtml).join('')}</div>` : ''}
      </button>`;
    })
    .join('') + peopleHtml();
}

const canManage = (room) => Boolean(room) && (S.admin || (room.temp && room.owner === S.me.id));

let stageRoom;
function renderStage() {
  const head = $('stageHead');
  const tiles = $('tiles');
  const lobby = $('lobby');
  const moved = stageRoom !== undefined && stageRoom !== S.room;
  stageRoom = S.room;
  if (moved) replay(S.room ? head : lobby, 'm-slide');
  if (!S.room) {
    head.innerHTML = '';
    tiles.innerHTML = '';
    tileEls.clear();
    camEls.forEach((c) => { c.video.srcObject = null; });
    camEls.clear();
    const stack = (list, size, max) => `<span class="stack">${list.slice(0, max).map((m) => avatar(m, size)).join('')}${list.length > max ? `<span class="avatar avatar-${size} more">+${num(list.length - max)}</span>` : ''}</span>`;
    // On phones the list reads like Discord's channel list: each room, then who's in it (see .lr-people in app.css).
    const people = (ms) => (ms.length ? `<span class="lr-people">${ms.map((m) => `<span class="lr-p${S.speaking.has(m.id) ? ' speaking' : ''}" data-speak="${esc(m.id)}">${avatar(m, 24)}<span class="lr-pn">${esc(m.name)}</span>${crown(m)}${memberStatusIcons(m)}</span>`).join('')}</span>` : '');
    lobby.innerHTML = `<div class="lobby-list"><p class="lr-sec">الرومات</p>${S.rooms
        .map((r) => {
          const ms = membersIn(r.id);
          const who = ms.length
            ? ms.length <= 2 ? ms.map((m) => esc(m.name)).join(' و') : `${esc(ms[0].name)}، ${esc(ms[1].name)} و${num(ms.length - 2)} غيرهم`
            : 'فاضي';
          return `<button type="button" class="lobby-room${ms.length ? ' busy' : ''}${r.locked ? ' locked' : ''}" data-room="${r.id}">
            <span class="lr-icon">${icon(r.icon || 'hash')}</span>
            <span class="lr-main">
              <b>${esc(r.name)}${r.locked ? icon('lock', 'lr-lock') : ''}</b>
              <small>${ms.length ? '<i class="live-dot"></i>' : ''}${who}</small>
            </span>
            ${ms.length ? stack(ms, 28, 3) : ''}
            ${ms.length ? `<span class="lr-n">${num(ms.length)}</span>` : ''}
            <span class="lr-go">${r.locked ? 'مقفول' : 'ادخل'}</span>
            ${S.admin ? `<span class="lr-del" role="button" tabindex="0" data-del-room="${r.id}" title="احذف الروم" aria-label="احذف ${esc(r.name)}">${icon('trash')}</span>` : ''}
            ${people(ms)}
          </button>`;
        })
        .join('')}
        <button type="button" class="lobby-new" data-new-room>${icon('plus')}<span>روم جديد</span></button>
      </div>`;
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
    <span class="pill">${num(ms.length)} متصلين</span>${room?.locked ? `<span class="pill warn">${icon('lock')}مقفول</span>` : ''}${quality}
    ${canManage(room) ? `<button type="button" class="icon-btn" data-lock="${room.locked ? 'off' : 'on'}" title="${room.locked ? 'افتح الروم' : 'اقفل الروم: محد يدخل غير اللي فيها'}" aria-label="${room.locked ? 'افتح الروم' : 'اقفل الروم'}">${icon(room.locked ? 'unlock' : 'lock')}</button>` : ''}
    ${S.admin && room ? `<button type="button" class="icon-btn danger" data-del-room="${room.id}" title="احذف الروم" aria-label="احذف الروم">${icon('trash')}</button>` : ''}`;

  // Me first, then everyone else.
  const ordered = [...ms].sort((a, b) => (a.id === S.me.id ? -1 : b.id === S.me.id ? 1 : 0));
  // Tiles are kept between renders so camera videos keep playing without a flicker.
  const ids = new Set(ordered.map((m) => m.id));
  for (const [uid, t] of tileEls) {
    if (ids.has(uid)) continue;
    tileEls.delete(uid);
    t.el.dataset.leaving = '1';
    t.el.classList.remove('pin');
    t.el.classList.add('pout');
    setTimeout(() => t.el.remove(), 300);
  }
  for (const [uid, c] of camEls) if (!ids.has(uid)) { c.video.srcObject = null; camEls.delete(uid); }
  [...tiles.children].forEach((el) => { if (!el.dataset.leaving && ![...tileEls.values()].some((t) => t.el === el)) el.remove(); });
  ordered.forEach((m, i) => {
    const self = m.id === S.me.id;
    const video = camVideoFor(m);
    const vol = volumeFor(m.id);
    const volNote = !self && vol !== 1 ? `<span class="tile-vol">${S.localMutes[m.id] ? 'مكتوم' : `${num(Math.round(vol * 100))}٪`}</span>` : '';
    const body = `<span class="tile-badges">${memberStatusIcons(m)}</span>${volNote}
        ${avatar(m, 64)}
        <span class="tile-name">${esc(m.name)}${crown(m)}${self ? ' (أنت)' : ''}</span>
`;
    let t = tileEls.get(m.id);
    if (!t) {
      const el = document.createElement('button');
      el.type = 'button';
      el.dataset.uid = m.id;
      el.dataset.speak = m.id;
      el.innerHTML = '<div class="tile-cam"></div><div class="tile-body"></div>';
      t = { el, body: null, born: Date.now() };
      // Walking into a room: everyone pops in one after another.
      if (moved) el.style.animationDelay = `${Math.min(i, 8) * 60}ms`;
      tileEls.set(m.id, t);
    }
    const { el } = t;
    el.className = `tile${Date.now() - t.born < 900 ? ' pin' : ''}${self ? ' self' : ''}${S.speaking.has(m.id) ? ' speaking' : ''}${video ? ' has-cam' : ''}`;
    el.draggable = canDrag(m.id);
    if (self) { el.tabIndex = -1; el.removeAttribute('aria-label'); } else { el.removeAttribute('tabindex'); el.setAttribute('aria-label', `صوت ${m.name}`); }
    if (t.body !== body) { t.body = body; el.lastElementChild.innerHTML = body; }
    const slot = el.firstElementChild;
    if (video && video.parentNode !== slot) { slot.replaceChildren(video); video.play().catch(() => {}); }
    if (!video && slot.firstChild) slot.replaceChildren();
    const live = [...tiles.children].filter((c) => !c.dataset.leaving);
    if (live[i] !== el) {
      tiles.insertBefore(el, live[i] || null);
      video?.play().catch(() => {});
    }
  });
}

const tileEls = new Map(); // uid -> { el, body }
const camEls = new Map(); // uid -> { video, track }
function camVideoFor(m) {
  const self = m.id === S.me.id;
  const track = self ? S.camStream?.getVideoTracks()[0] : m.cam ? S.camVideo.get(m.id) : null;
  let c = camEls.get(m.id);
  if (!track) {
    if (c) { c.video.srcObject = null; camEls.delete(m.id); }
    return null;
  }
  if (!c || c.track !== track) {
    const video = c?.video || document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    video.classList.toggle('mirror', self);
    video.srcObject = new MediaStream([track]);
    video.play().catch(() => {});
    c = { video, track };
    camEls.set(m.id, c);
  }
  return c.video;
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
  const micOn = hasMic && !S.fmute && !S.muted && !S.deaf;
  mic.className = `btn ${micOn ? 'on' : 'off'}`;
  mic.setAttribute('aria-pressed', String(micOn));
  mic.disabled = !hasMic && !S.joining;
  mic.querySelector('use').setAttribute('href', micOn ? '#i-mic' : '#i-mic-off');
  mic.querySelector('span').textContent = !hasMic && !S.joining ? 'بدون مايك' : S.fmute ? 'مكتوم من المشرف' : micOn ? 'المايك' : 'المايك مسكّر';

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

  $('watchBtn').hidden = !inRoom;

  const cam = $('camBtn');
  const camOn = Boolean(S.camStream);
  cam.hidden = !navigator.mediaDevices?.getUserMedia;
  cam.className = `btn${camOn ? ' on' : ''}`;
  cam.setAttribute('aria-pressed', String(camOn));
  cam.querySelector('use').setAttribute('href', camOn ? '#i-cam' : '#i-cam-off');
  cam.querySelector('span').textContent = 'الكاميرا';
  cam.title = camOn ? 'أوقف الكاميرا' : 'شغّل الكاميرا';
}

function renderNet() {
  const dot = $('netDot');
  dot.className = `net-dot ${S.online ? 'ok' : 'bad'}`;
  dot.title = S.online ? 'متصل' : 'يعيد الاتصال…';
}

// Chat -----------------------------------------------------------------------
const nearBottom = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
const snippet = (m) => [m.text, m.img ? '📷 صورة' : '', m.voice ? '🎤 رسالة صوتية' : '', m.file ? `📎 ${m.file.name}` : ''].filter(Boolean).join(' · ');
// 1234567 → "1.2 MB"
const fileSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);
// Big files (in the file bucket) carry "until": after that the bucket has deleted them.
const fileLeft = (f) => {
  if (!f.until) return '';
  const days = Math.ceil((f.until - Date.now()) / 86400_000);
  return days > 1 ? ` · ينحذف بعد ${num(days)} أيام` : ' · ينحذف اليوم';
};
const fileHtml = (f) => (f.until && Date.now() > f.until
  ? `<span class="msg-file gone"><span class="msg-file-ic">${icon('file')}</span>
  <span class="msg-file-txt"><b dir="auto">${esc(f.name)}</b><small>انحذف الملف (يبقى ٧ أيام بس)</small></span></span>`
  : `<a class="msg-file" href="/api/img/${esc(f.id)}" download="${esc(f.name)}" title="نزّل ${esc(f.name)}">
  <span class="msg-file-ic">${icon('file')}</span>
  <span class="msg-file-txt"><b dir="auto">${esc(f.name)}</b><small><span dir="ltr">${fileSize(Number(f.size) || 0)}</span>${fileLeft(f)}</span></small></span>
  <span class="msg-file-dl">${icon('download')}</span></a>`);

// "@name" becomes a highlighted chip; the server already decided who was mentioned.
function withMentions(html, msg) {
  if (!msg.mentions?.length) return html;
  const names = [...new Set(msg.mentions.map((id) => personName(id)).filter((n) => n && n !== '؟'))].sort((a, b) => b.length - a.length);
  for (const name of names) {
    const at = `@${esc(name)}`;
    html = html.split(at).join(`<span class="at${name === S.me.name ? ' me' : ''}">${at}</span>`);
  }
  return html;
}

function msgHtml(msg, prev) {
  const mine = msg.uid === S.me.id;
  const canDel = mine || (S.admin && S.conv === 'room');
  const mentioned = !mine && msg.mentions?.includes(S.me.id);
  const cont = prev && prev.uid === msg.uid && msg.ts - prev.ts < 3 * 60 * 1000 && !msg.reply;
  const reply = msg.reply
    ? `<button type="button" class="quote" data-jump="${esc(msg.reply.id)}"><b>${esc(msg.reply.name)}</b><span>${esc(snippet(msg.reply))}</span></button>`
    : '';
  const img = msg.img
    ? `<button type="button" class="msg-img" data-img="${esc(msg.img.id)}" aria-label="كبّر الصورة"><img src="/api/img/${esc(msg.img.id)}" alt="صورة من ${esc(msg.name)}" loading="lazy"${msg.img.w && msg.img.h ? ` width="${msg.img.w}" height="${msg.img.h}"` : ''}></button>`
    : '';
  const reacts = msg.reactions
    ? `<div class="reacts">${Object.entries(msg.reactions)
      .map(([e, who]) => `<button type="button" class="react${who.some((w) => w.id === S.me.id) ? ' mine' : ''}" data-react="${e}" title="${esc(who.map((w) => w.name).join('، '))}">${e}<span>${num(who.length)}</span></button>`)
      .join('')}</div>`
    : '';
  const actions = `<div class="msg-actions">
    <button type="button" data-emojis aria-label="تفاعل" title="تفاعل">😀</button>
    <span class="emoji-row">${REACTIONS.map((e) => `<button type="button" data-react="${e}" aria-label="تفاعل ${e}">${e}</button>`).join('')}</span>
    <button type="button" data-reply aria-label="رد" title="رد">${icon('reply')}</button>
    ${mine && !msg.voice ? `<button type="button" data-edit aria-label="عدّل" title="عدّل">${icon('edit')}</button>` : ''}
    ${canDel ? `<button type="button" data-del aria-label="احذف" title="${mine ? 'احذف' : 'احذفها (مشرف)'}">${icon('trash')}</button>` : ''}</div>`;
  return `<div class="msg${cont ? ' cont' : ''}${mine ? ' mine' : ''}${mentioned ? ' mentioned' : ''}" data-mid="${esc(msg.id)}">
    ${avatar({ id: msg.uid, name: msg.name }, 36)}
    <div class="msg-body">
      <div class="msg-meta"><b>${esc(msg.name)}</b><time>${timeOf(msg.ts)}</time>${msg.edited ? '<span class="edited">(معدّلة)</span>' : ''}</div>
      ${reply}${msg.text ? `<p>${withMentions(linkify(msg.text), msg)}</p>` : ''}${img}${msg.voice ? voiceHtml(msg.voice, icon) : ''}${msg.file ? fileHtml(msg.file) : ''}${reacts}
    </div>
    ${actions}
  </div>`;
}

const dmPeer = (ch) => (ch.startsWith('dm:') ? ch.slice(3) : null);
// Can I write in the open conversation?
const canWrite = () => (S.conv === 'room' ? Boolean(S.room) : S.chats.has(S.conv));

function renderChat({ keepScroll = false } = {}) {
  const box = $('msgs');
  const input = $('chatInput');
  const stick = !keepScroll || nearBottom(box);
  const top = box.scrollTop;
  const peer = dmPeer(S.conv);
  $('chatTitle').textContent = peer
    ? `خاص مع ${personName(peer)}`
    : S.room ? roomById(S.room)?.name ?? 'سوالف' : 'سوالف';
  const ok = canWrite();
  input.disabled = !ok;
  $('imgInput').disabled = !ok;
  $('attachBtn').classList.toggle('disabled', !ok);
  // Private messages take any file; room chats take pictures only.
  const attachLabel = peer ? 'أرسل ملف أو صورة' : 'أرسل صورة';
  $('imgInput').accept = peer ? '' : 'image/*';
  $('attachBtn').title = attachLabel;
  $('attachLabel').textContent = attachLabel;
  $('attachIcon').setAttribute('href', peer ? '#i-clip' : '#i-image');
  $('dropHint').textContent = peer ? 'افلت الملف هنا عشان ترسله' : 'افلت الصورة هنا عشان ترسلها';
  $('voiceBtn').disabled = !ok;
  input.placeholder = peer ? `اكتب لـ ${personName(peer)}…` : S.room ? 'اكتب رسالة… (@ عشان تمنشن أحد)' : 'ادخل روم عشان تكتب';
  if (!peer && !S.room) {
    box.innerHTML = '<p class="chat-empty">ادخل روم عشان تشوف سوالفه وتسولف معهم.</p>';
  } else if (peer && !S.chats.has(S.conv)) {
    box.innerHTML = '<p class="chat-empty">يحمّل المحادثة…</p>';
  } else if (!S.chat.length) {
    box.innerHTML = peer
      ? `<p class="chat-empty">ابدأ السالفة مع ${esc(personName(peer))}. الرسائل هنا تشوفونها أنتم الاثنين بس.</p>`
      : '<p class="chat-empty">ما فيه رسائل للحين. ابدأ السالفة!</p>';
  } else {
    box.innerHTML = S.chat.map((m, i) => msgHtml(m, S.chat[i - 1])).join('');
    box.scrollTop = stick ? box.scrollHeight : top;
  }
  rebindVoice(box);
  renderTyping();
  renderUnread();
}

// A new message in any conversation.
function onChat(ch, msg) {
  const mine = msg.uid === S.me.id;
  const peer = dmPeer(ch);
  let dm = null;
  if (peer) {
    dm = S.dms.get(peer) || { name: personName(peer), ts: 0, unread: 0 };
    dm.ts = msg.ts;
    if (!mine) dm.name = msg.name;
    S.dms.set(peer, dm);
  }
  const list = S.chats.get(ch);
  if (list) {
    if (S.conv === ch) {
      const box = $('msgs');
      const stick = nearBottom(box);
      const prev = list[list.length - 1];
      list.push(msg);
      if (list.length === 1) box.innerHTML = '';
      box.insertAdjacentHTML('beforeend', msgHtml(msg, prev));
      const added = box.lastElementChild;
      added?.classList.add(added.classList.contains('mentioned') ? 'shine' : 'newm');
      if (stick || mine) box.scrollTop = box.scrollHeight;
      // Pictures change height once loaded; keep the newest message in view.
      box.lastElementChild?.querySelector('img')?.addEventListener('load', () => {
        if (stick || mine) box.scrollTop = box.scrollHeight;
      }, { once: true });
    } else {
      list.push(msg);
    }
  }
  if (!mine) {
    const seen = convVisible(ch);
    if (!seen) {
      if (dm) dm.unread++;
      else S.roomUnread++;
    } else if (peer) {
      send({ t: 'dm-read', peer });
    }
    if (!seen || document.hidden) audio.beep('message');
    if (dm && !seen && S.conv !== ch) dmToast(peer, msg);
  }
  renderConvs();
  renderUnread();
}

function dmToast(peer, msg) {
  const el = toast('', { ms: 7000 });
  el.classList.add('action');
  el.innerHTML = `<span><b>${esc(msg.name)}</b> (خاص): ${esc(snippet(msg).slice(0, 80))}</span>
    <button type="button" class="btn btn-accent">افتح</button>`;
  el.querySelector('button').addEventListener('click', () => { el.remove(); openDm(peer); });
}

function updateChat(ch, msg) {
  const list = S.chats.get(ch);
  const i = list ? list.findIndex((m) => m.id === msg.id) : -1;
  if (i < 0) return;
  list[i] = msg;
  if (S.conv !== ch) return;
  const el = $('msgs').querySelector(`[data-mid="${CSS.escape(msg.id)}"]`);
  if (!el) return;
  const box = $('msgs');
  const stick = nearBottom(box);
  el.outerHTML = msgHtml(msg, list[i - 1]);
  rebindVoice(box);
  if (S.editing?.id === msg.id) S.editing = msg;
  if (stick) box.scrollTop = box.scrollHeight;
}

function removeChat(ch, id) {
  const list = S.chats.get(ch);
  if (!list || !list.some((m) => m.id === id)) return;
  S.chats.set(ch, list.filter((m) => m.id !== id));
  if (S.conv !== ch) return;
  if (S.replyTo?.id === id || S.editing?.id === id) clearReply();
  renderChat({ keepScroll: true });
}

function renderTyping() {
  const now = Date.now();
  for (const [k, t] of S.typing) if (t.until < now) S.typing.delete(k);
  const names = [...S.typing.values()].filter((t) => t.ch === S.conv).map((t) => t.name);
  const el = $('typing');
  const text = !names.length ? ''
    : names.length === 1 ? `${names[0]} يكتب…`
      : names.length === 2 ? `${names[0]} و${names[1]} يكتبون…`
        : 'كم واحد يكتبون…';
  // Only touch it when it changes, so the dots keep bouncing smoothly.
  if (el.dataset.text === text) return;
  el.dataset.text = text;
  el.innerHTML = text ? `<span class="tdots" aria-hidden="true"><i></i><i></i><i></i></span>${esc(text)}` : '';
}
setInterval(() => { if (S.typing.size) renderTyping(); }, 1000);

let lastTypingSent = 0;
function noteTyping() {
  const now = Date.now();
  if (!canWrite() || now - lastTypingSent < 2500) return;
  lastTypingSent = now;
  send({ t: 'typing', ch: S.conv });
}

// Conversations: the room's chat plus private ones --------------------------
function renderConvs() {
  const dms = [...S.dms].sort((a, b) => b[1].ts - a[1].ts);
  const badge = (n) => (n ? `<i class="badge">${num(n)}</i>` : '');
  $('convs').innerHTML = [
    `<button type="button" class="conv${S.conv === 'room' ? ' on' : ''}" data-conv="room">${icon('hash')}<span>${S.room ? esc(roomName(S.room)) : 'الروم'}</span>${badge(S.roomUnread)}</button>`,
    ...dms.map(([peer, d]) => `<button type="button" class="conv${S.conv === `dm:${peer}` ? ' on' : ''}" data-conv="dm:${esc(peer)}" title="خاص مع ${esc(d.name)}">${avatar({ id: peer, name: d.name }, 20)}<span>${esc(d.name)}</span>${badge(d.unread)}</button>`),
    `<button type="button" class="conv conv-new" data-dm-new title="ابدأ رسالة خاصة">${icon('plus')}<span>خاص</span></button>`,
  ].join('');
  $('convs').querySelector('.conv.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function setConv(ch) {
  if (S.conv !== ch) { clearReply(); hideMention(); }
  S.conv = ch;
  const peer = dmPeer(ch);
  if (!peer) S.roomUnread = 0;
  else {
    if (!S.dms.has(peer)) S.dms.set(peer, { name: personName(peer), ts: 0, unread: 0 });
    const d = S.dms.get(peer);
    if (!S.chats.has(ch)) send({ t: 'open', ch });
    else if (d.unread) send({ t: 'dm-read', peer });
    d.unread = 0;
  }
  renderChat();
  renderConvs();
}

function openDm(peer) {
  if (!peer || peer === S.me.id) return;
  if (!S.people.has(peer) && !S.dms.has(peer)) { toast('ما لقينا هالشخص.', { error: true }); return; }
  setConv(`dm:${peer}`);
  if (matchMedia('(max-width: 900px)').matches) setTab('chat');
  if (!isTouch) $('chatInput').focus();
}

function renderDmPeople() {
  const online = new Set(S.members.map((m) => m.id));
  const people = [...S.people].filter(([id]) => id !== S.me.id)
    .sort((a, b) => (online.has(b[0]) - online.has(a[0])) || a[1].localeCompare(b[1], 'ar'));
  $('dmPeople').innerHTML = people.length
    ? people.map(([id, name]) => {
      const m = S.members.find((x) => x.id === id);
      const where = m ? (m.room ? `في ${esc(roomName(m.room))}` : 'متصل') : 'مو موجود الحين';
      return `<button type="button" class="person" data-dm-peer="${esc(id)}">${avatar({ id, name }, 32)}<span class="who"><b>${esc(name)}</b><small class="${m ? 'on' : ''}">${where}</small></span></button>`;
    }).join('')
    : '<p class="hint">ما فيه أحد ثاني دخل للحين.</p>';
}

// Someone mentioned me in a room I'm not in.
function showMention(m) {
  audio.beep('message');
  const el = toast('', { ms: 10000 });
  el.classList.add('action');
  el.innerHTML = `<span><b>${esc(m.msg.name)}</b> منشنك في ${esc(m.roomName || roomName(m.room))}: ${esc(snippet(m.msg).slice(0, 80))}</span>
    <button type="button" class="btn btn-accent">روح للروم</button>`;
  el.querySelector('button').addEventListener('click', () => { el.remove(); joinRoom(m.room); });
}

// @mention suggestions while typing ----------------------------------------
const mention = { items: [], i: 0, from: 0, to: 0 };
function mentionCandidates(q) {
  const seen = new Set();
  const out = [];
  const add = (id, name) => {
    if (!name || id === S.me.id || seen.has(name)) return;
    seen.add(name);
    out.push({ id, name });
  };
  if (S.room) membersIn(S.room).forEach((m) => add(m.id, m.name));
  S.members.forEach((m) => add(m.id, m.name));
  S.people.forEach((name, id) => add(id, name));
  const ql = q.toLowerCase();
  return out
    .filter((p) => p.name.toLowerCase().includes(ql))
    .sort((a, b) => (b.name.toLowerCase().startsWith(ql) - a.name.toLowerCase().startsWith(ql)))
    .slice(0, 6);
}
function updateMention() {
  const input = $('chatInput');
  if (S.conv !== 'room' || !S.room) return hideMention();
  const pos = input.selectionStart ?? input.value.length;
  const m = input.value.slice(0, pos).match(/(^|\s)@([^\s@]{0,24})$/);
  if (!m) return hideMention();
  mention.items = mentionCandidates(m[2]);
  if (!mention.items.length) return hideMention();
  mention.i = Math.min(mention.i, mention.items.length - 1);
  mention.from = pos - m[2].length - 1;
  mention.to = pos;
  renderMention();
}
function renderMention() {
  const box = $('mentionBox');
  box.innerHTML = mention.items
    .map((p, i) => `<button type="button" role="option" class="mention-opt${i === mention.i ? ' on' : ''}" aria-selected="${i === mention.i}" data-pick="${i}">${avatar(p, 24)}<span>${esc(p.name)}</span></button>`)
    .join('');
  box.hidden = false;
}
function hideMention() {
  mention.items = [];
  mention.i = 0;
  $('mentionBox').hidden = true;
}
function pickMention(i) {
  const p = mention.items[i];
  if (!p) return;
  const input = $('chatInput');
  const v = input.value;
  input.value = `${v.slice(0, mention.from)}@${p.name} ${v.slice(mention.to)}`;
  const caret = mention.from + p.name.length + 2;
  input.setSelectionRange(caret, caret);
  hideMention();
  input.focus();
}
$('mentionBox').addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
$('mentionBox').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]');
  if (b) pickMention(Number(b.dataset.pick));
});

function closeMsgActions() {
  document.querySelectorAll('#msgs .msg.act').forEach((el) => el.classList.remove('act'));
  document.querySelectorAll('#msgs .msg-actions.open').forEach((el) => el.classList.remove('open'));
}
$('msgs').addEventListener('mouseleave', (e) => {
  if (!e.relatedTarget?.closest?.('#msgs')) closeMsgActions();
});

function startReply(id) {
  const msg = S.chat.find((m) => m.id === id);
  if (!msg) return;
  if (S.editing) clearReply();
  S.replyTo = msg;
  $('replyIcon').setAttribute('href', '#i-reply');
  $('replyName').textContent = `رد على ${msg.name}`;
  $('replySnippet').textContent = snippet(msg);
  $('replyBar').hidden = false;
  if (matchMedia('(max-width: 900px)').matches) setTab('chat');
  $('chatInput').focus();
}

function clearReply() {
  S.replyTo = null;
  if (S.editing) {
    S.editing = null;
    $('chatInput').value = '';
  }
  $('replyBar').hidden = true;
}

// Editing my own message: its words go into the box, Enter saves.
function startEdit(id) {
  const msg = S.chat.find((m) => m.id === id && m.uid === S.me.id);
  if (!msg || msg.voice) return;
  clearReply();
  S.editing = msg;
  $('replyIcon').setAttribute('href', '#i-edit');
  $('replyName').textContent = 'تعديل رسالتك';
  $('replySnippet').textContent = snippet(msg);
  $('replyBar').hidden = false;
  const input = $('chatInput');
  input.value = msg.text || '';
  if (matchMedia('(max-width: 900px)').matches) setTab('chat');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function saveEdit() {
  const msg = S.editing;
  const text = $('chatInput').value.trim();
  if (msg && text !== (msg.text || '') && (text || msg.img || msg.file)) send({ t: 'chat-edit', ch: S.conv, id: msg.id, text });
  clearReply();
}

function jumpTo(id) {
  const el = $('msgs').querySelector(`[data-mid="${CSS.escape(id)}"]`);
  if (!el) { toast('الرسالة الأصلية انحذفت أو صارت قديمة'); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

// Pictures: shrink big photos before sending (max 1600px, WebP), keep GIFs as they are.
const canvasBlob = (canvas, type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));

async function prepareImage(file) {
  const bmp = await createImageBitmap(file);
  const { width, height } = bmp;
  if (file.type === 'image/gif' && file.size <= IMG_MAX) {
    bmp.close?.();
    return { blob: file, w: width, h: height };
  }
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  let blob = await canvasBlob(canvas, 'image/webp', 0.86);
  // Older Safari can't make WebP and silently returns PNG.
  if (!blob || blob.type !== 'image/webp') blob = await canvasBlob(canvas, 'image/jpeg', 0.86);
  if (blob && blob.size > IMG_MAX) blob = await canvasBlob(canvas, 'image/jpeg', 0.7);
  return { blob, w, h };
}

async function uploadFile(blob, ch, kind, name) {
  const q = new URLSearchParams({ ch, ...(kind ? { kind } : {}), ...(name ? { name } : {}) });
  const res = await fetch(`/api/img?${q}`, {
    method: 'POST',
    headers: { 'content-type': blob.type || 'application/octet-stream', 'x-majlis-token': S.token || '' },
    body: blob,
  });
  if (!res.ok) throw new Error(`upload ${res.status}`);
  return (await res.json()).id;
}

let uploading = false;
async function sendImage(file) {
  if (!canWrite() || !file || uploading) return;
  if (!file.type.startsWith('image/')) { toast('تقدر ترسل صور بس.', { error: true }); return; }
  uploading = true;
  const t = toast('يرفع الصورة…', { ms: 0 });
  try {
    const { blob, w, h } = await prepareImage(file);
    if (!blob || blob.size > IMG_MAX) { toast('الصورة كبيرة مرة.', { error: true }); return; }
    const ch = S.conv;
    if (S.editing) clearReply();
    const id = await uploadFile(blob, ch);
    const input = $('chatInput');
    send({ t: 'chat', ch, text: input.value.trim(), img: { id, w, h }, replyTo: S.replyTo?.id });
    input.value = '';
    clearReply();
  } catch (err) {
    console.warn('image', err);
    toast('ما قدرنا نرسل الصورة. جرّب مرة ثانية.', { error: true });
  } finally {
    t.remove();
    uploading = false;
  }
}

// Any file, in a private conversation: sent as it is (pictures still go as pictures).
// Big files go up in pieces straight to the file bucket, with a progress bar and a cancel button.
async function sendFile(file) {
  if (!canWrite() || !file || uploading || !dmPeer(S.conv)) return;
  if (!file.size) { toast('الملف فاضي.', { error: true }); return; }
  if (file.size > BIG_FILE_MAX) { toast(`الملف كبير مرة. الحد ${fileSize(BIG_FILE_MAX)}.`, { error: true }); return; }
  uploading = true;
  const ch = S.conv;
  const text = $('chatInput').value.trim();
  const replyTo = S.replyTo?.id;
  if (S.editing) clearReply();
  const ui = uploadToast(file.name, file.size);
  const ctl = { cancelled: false, xhrs: new Set() };
  ui.cancel.addEventListener('click', () => {
    ctl.cancelled = true;
    ctl.xhrs.forEach((x) => x.abort());
  });
  try {
    let id;
    const start = await fetch(`/api/file/start?${new URLSearchParams({ ch, name: file.name, size: String(file.size) })}`, {
      method: 'POST', headers: { 'x-majlis-token': S.token || '' },
    });
    if (start.status === 503 && file.size <= FILE_MAX) {
      // No file bucket on this site: small files still go the old way.
      id = await uploadFile(file, ch, 'file', file.name);
    } else if (!start.ok) {
      throw Object.assign(new Error(`start ${start.status}`), { status: start.status });
    } else {
      const job = await start.json();
      id = job.id;
      try {
        const parts = await uploadParts(file, job, ctl, (done) => ui.progress(done));
        if (ctl.cancelled) throw new Error('cancelled');
        ui.progress(file.size, 'يجهّز الملف…');
        const done = await fetch(`/api/file/${id}/done`, {
          method: 'POST',
          headers: { 'x-majlis-token': S.token || '', 'content-type': 'application/json' },
          body: JSON.stringify({ parts }),
        });
        if (!done.ok) throw new Error(`done ${done.status}`);
      } catch (err) {
        fetch(`/api/file/${id}/abort`, { method: 'POST', headers: { 'x-majlis-token': S.token || '' } }).catch(() => {});
        throw err;
      }
    }
    send({ t: 'chat', ch, text, file: { id }, replyTo });
    if (S.conv === ch) { $('chatInput').value = ''; clearReply(); }
  } catch (err) {
    console.warn('file', err);
    if (ctl.cancelled) toast('ألغيت إرسال الملف.');
    else toast(err.status === 413 ? `الملف كبير مرة. الحد ${fileSize(BIG_FILE_MAX)}.` : 'ما قدرنا نرسل الملف. جرّب مرة ثانية.', { error: true });
  } finally {
    ui.el.remove();
    uploading = false;
  }
}

// Sends the file's pieces, three at a time, each tried up to 4 times. Resolves to the pieces' receipts.
async function uploadParts(file, job, ctl, onProgress) {
  const sent = new Array(job.parts).fill(0);
  const receipts = [];
  let next = 0;
  const report = () => onProgress(sent.reduce((a, b) => a + b, 0));
  const one = (n) => new Promise((resolve, reject) => {
    const blob = file.slice((n - 1) * job.partSize, Math.min(file.size, n * job.partSize));
    const xhr = new XMLHttpRequest();
    ctl.xhrs.add(xhr);
    xhr.open('PUT', `/api/file/${job.id}/part/${n}`);
    xhr.setRequestHeader('x-majlis-token', S.token || '');
    xhr.upload.onprogress = (e) => { sent[n - 1] = e.loaded; report(); };
    xhr.onload = () => {
      ctl.xhrs.delete(xhr);
      if (xhr.status === 200) { sent[n - 1] = blob.size; report(); resolve(JSON.parse(xhr.responseText)); }
      else reject(Object.assign(new Error(`part ${n}: ${xhr.status}`), { status: xhr.status }));
    };
    xhr.onerror = xhr.onabort = () => { ctl.xhrs.delete(xhr); reject(new Error(`part ${n} failed`)); };
    xhr.send(blob);
  });
  const worker = async () => {
    while (next < job.parts && !ctl.cancelled) {
      const n = ++next;
      for (let attempt = 1; ; attempt++) {
        try { receipts.push(await one(n)); break; } catch (err) {
          sent[n - 1] = 0;
          if (ctl.cancelled || attempt >= 4 || err.status === 403 || err.status === 400) throw err;
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return receipts;
}

// A toast with the file's name, a progress bar, a counter (sent / total, speed, time left) and a cancel button.
const mb = (n) => (n / 1e6 >= 100 ? Math.round(n / 1e6) : (n / 1e6).toFixed(1));
function upLeft(sec) {
  if (!Number.isFinite(sec)) return '';
  if (sec < 60) return `باقي ${num(Math.max(1, Math.round(sec)))} ث`;
  if (sec < 3600) return `باقي ${num(Math.round(sec / 60))} د`;
  return `باقي ${num(Math.floor(sec / 3600))} س ${num(Math.round((sec % 3600) / 60))} د`;
}
function uploadToast(name, total) {
  const el = toast('', { ms: 0 });
  el.classList.add('action', 'upload');
  el.innerHTML = `<div class="up-main"><span class="up-name"></span><span class="up-bar"><i></i></span><small class="up-pct" dir="ltr">0%</small>
    <small class="up-count"><span class="up-bytes" dir="ltr"></span><span class="up-speed"></span><span class="up-left"></span></small></div>
    <button type="button" class="btn">إلغاء</button>`;
  el.querySelector('.up-name').textContent = `يرسل ${name}`;
  const bar = el.querySelector('.up-bar i');
  const pct = el.querySelector('.up-pct');
  const bytes = el.querySelector('.up-bytes');
  const speedEl = el.querySelector('.up-speed');
  const leftEl = el.querySelector('.up-left');
  const t0 = performance.now();
  // Speed over the last few seconds, so it follows the connection rather than the whole history.
  const samples = [[t0, 0]];
  let shown = 0;
  const totalTxt = total >= 1e9 ? `${(total / 1e9).toFixed(2)} GB` : `${mb(total)} MB`;
  bytes.textContent = `0 / ${totalTxt}`;
  return {
    el,
    cancel: el.querySelector('button'),
    progress(done, label) {
      const now = performance.now();
      const f = total ? Math.min(1, done / total) : 1;
      bar.style.width = `${(f * 100).toFixed(1)}%`;
      pct.textContent = label || `${Math.floor(f * 100)}%`;
      bytes.textContent = `${done >= 1e9 ? (done / 1e9).toFixed(2) : mb(done)} / ${totalTxt}`;
      if (label) { speedEl.textContent = ''; leftEl.textContent = ''; return; }
      samples.push([now, done]);
      while (samples.length > 2 && now - samples[0][0] > 5000) samples.shift();
      if (now - shown < 500) return; // calm numbers: at most twice a second
      shown = now;
      const [ta, da] = samples[0];
      const rate = now - ta > 300 ? ((done - da) / (now - ta)) * 1000 : 0; // bytes a second
      if (rate > 0) {
        speedEl.textContent = `${mb(rate)} MB/s`;
        leftEl.textContent = upLeft((total - done) / rate);
      }
    },
  };
}
// Closing the page mid-upload would lose it: the browser asks first.
addEventListener('beforeunload', (e) => { if (uploading) e.preventDefault(); });

// A picked, pasted or dropped file: pictures go as pictures; anything else only in private.
function sendAny(file) {
  if (!file) return;
  if (file.type.startsWith('image/') && file.size <= 20_000_000) sendImage(file);
  else if (dmPeer(S.conv)) sendFile(file);
  else toast('في الروم تقدر ترسل صور بس. الملفات بالخاص.', { error: true });
}

// Voice messages ---------------------------------------------------------------
let recorder = null;
let recCh = null;
async function startRecording() {
  if (recorder || !canWrite()) return;
  if (!canRecord()) { toast('متصفحك ما يقدر يسجّل صوت.', { error: true }); return; }
  audio.ensure();
  let stream;
  const live = S.mic?.track?.readyState === 'live' ? S.mic.track : null;
  if (live) {
    // In a call: record the same cleaned-up mic everyone hears, even if it's muted for the call.
    const t = live.clone();
    t.enabled = true;
    stream = new MediaStream([t]);
  } else {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch {
      toast('ما قدرنا نشغّل المايك عشان التسجيل. اسمح للمايك من إعدادات المتصفح.', { error: true });
      return;
    }
  }
  if (S.editing) clearReply();
  const wave = $('recWave');
  wave.innerHTML = '';
  $('recTime').textContent = '0:00';
  recCh = S.conv;
  recorder = new VoiceRecorder({
    ctx: audio.ctx,
    onTick: (sec, level) => {
      $('recTime').textContent = fmtDur(sec);
      wave.insertAdjacentHTML('beforeend', `<i style="height:${Math.round(12 + level * 88)}%"></i>`);
      while (wave.childElementCount > 70) wave.firstElementChild.remove();
    },
    onLimit: () => sendRecording(),
  });
  try {
    recorder.start(stream, true);
  } catch (err) {
    console.warn('record', err);
    stream.getTracks().forEach((t) => t.stop());
    recorder = null;
    toast('ما قدرنا نبدأ التسجيل.', { error: true });
    return;
  }
  $('chatForm').classList.add('recording');
  $('recBar').hidden = false;
}

function endRecordingUi() {
  $('chatForm').classList.remove('recording');
  $('recBar').hidden = true;
}

function cancelRecording() {
  recorder?.cancel();
  recorder = null;
  endRecordingUi();
}

async function sendRecording() {
  const r = recorder;
  if (!r) return;
  recorder = null;
  endRecordingUi();
  const ch = recCh;
  const { blob, dur, peaks } = await r.stop();
  if (dur < 0.8 || !blob.size) { toast('التسجيل قصير مرة.'); return; }
  if (blob.size > IMG_MAX) { toast('التسجيل كبير مرة.', { error: true }); return; }
  const t = toast('يرسل الرسالة الصوتية…', { ms: 0 });
  try {
    const id = await uploadFile(blob, ch, 'voice');
    send({ t: 'chat', ch, voice: { id, dur, peaks }, replyTo: S.conv === ch ? S.replyTo?.id : undefined });
    if (S.conv === ch) clearReply();
  } catch (err) {
    console.warn('voice', err);
    toast('ما قدرنا نرسل الرسالة الصوتية. جرّب مرة ثانية.', { error: true });
  } finally {
    t.remove();
  }
}
$('voiceBtn').hidden = !canRecord();
$('voiceBtn').addEventListener('click', startRecording);
$('recCancel').addEventListener('click', cancelRecording);

function openLightbox(id) {
  const img = $('lightboxImg');
  img.src = `/api/img/${id}`;
  $('lightbox').showModal();
}

function renderUnread() {
  let total = S.roomUnread;
  for (const d of S.dms.values()) total += d.unread || 0;
  const b = $('unread');
  b.hidden = total === 0;
  b.textContent = num(total);
}

function setTab(tab) {
  const from = S.tab;
  S.tab = tab;
  $('app').dataset.tab = tab;
  animateTab($('app'), from, tab);
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-current', String(b.dataset.tab === tab)));
  if (tab === 'chat') {
    const peer = dmPeer(S.conv);
    if (!peer) S.roomUnread = 0;
    else if (S.dms.get(peer)?.unread) { S.dms.get(peer).unread = 0; send({ t: 'dm-read', peer }); }
    renderConvs();
    renderUnread();
    const box = $('msgs');
    box.scrollTop = box.scrollHeight;
  }
}

swipeTabs($('app'), () => S.tab, setTab);
placePill($('app'), S.tab);

// ---------------------------------------------------------------------------
// Speaking indicator + connection quality loops
// ---------------------------------------------------------------------------
const lastLoud = new Map();
setInterval(() => {
  if (!S.room) return;
  const now = Date.now();
  const THRESHOLD = 0.02;
  const levels = new Map();
  for (const [k, p] of S.pulled) {
    if (p.kind !== 'mic') continue;
    const lvl = audio.level(k);
    if (lvl > THRESHOLD) lastLoud.set(p.uid, now);
    levels.set(p.uid, Math.max(levels.get(p.uid) || 0, lvl));
  }
  if (transmitting()) {
    const lvl = audio.localLevel();
    if (lvl > THRESHOLD) lastLoud.set(S.me.id, now);
    levels.set(S.me.id, lvl);
  }
  const next = new Set();
  for (const [uid, t] of lastLoud) if (now - t < 300) next.add(uid);
  const changed = [...next].filter((u) => !S.speaking.has(u)).concat([...S.speaking].filter((u) => !next.has(u)));
  S.speaking = next;
  for (const uid of changed) {
    document.querySelectorAll(`[data-speak="${CSS.escape(uid)}"]`).forEach((el) => el.classList.toggle('speaking', next.has(uid)));
  }
  // How loud: the ring around their picture grows with it.
  for (const uid of next) {
    const v = Math.min(1, (levels.get(uid) || 0) * 6).toFixed(2);
    document.querySelectorAll(`[data-speak="${CSS.escape(uid)}"]`).forEach((el) => el.style.setProperty('--lvl', v));
  }
}, 100);

setInterval(async () => {
  if (!S.room || S.joining) return;
  const conn = S.pub?.sessionId ? S.pub : S.sub?.sessionId ? S.sub : [...S.pulled.values()].find((p) => p.conn?.sessionId)?.conn;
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
  if (uid === S.me.id) return;
  const m = S.members.find((x) => x.id === uid);
  const name = m?.name || personName(uid);
  popUid = uid;
  const pop = $('popover');
  const card = S.cards.get(uid);
  // Someone with a card: their full card, big in the middle of the screen. Without one: the small box by their name.
  $('popCard').innerHTML = card ? cardHtml(card, 'lg') : '';
  pop.classList.toggle('has-card', Boolean(card));
  pop.classList.toggle('center', Boolean(card));
  $('popShade').hidden = !card;
  if (card) $('popShade').style.setProperty('--c', card.color || '#5865f2');
  // the owner's controls stay open from one card to the next once opened
  $('popAdminBtn').setAttribute('aria-expanded', String(pop.classList.contains('adm-open')));
  $('popAvatar').outerHTML = faceHtml(card || { name }, 'avatar avatar-32', colorFor(uid)).replace('<span ', '<span id="popAvatar" ');
  $('popName').textContent = name;
  $('popStatus').textContent = [m ? (m.room ? `في ${roomName(m.room)}` : 'متصل بدون روم') : 'مو موجود الحين'].filter(Boolean).join(' · ');
  const sameRoom = Boolean(m && S.room && m.room === S.room);
  $('popVolBox').hidden = !sameRoom;
  const vol = Math.round((S.volumes[uid] ?? 1) * 100);
  $('popVol').value = vol;
  $('popVolVal').textContent = `${num(vol)}٪`;
  $('popMute').textContent = S.localMutes[uid] ? 'رجّع صوته' : 'اكتمه عندي';
  const admin = S.admin && Boolean(m);
  $('popAdmin').hidden = !admin;
  $('popAdminBtn').hidden = !admin;
  if (admin) {
    $('popFmute').textContent = m.fmute ? 'رجّع له المايك' : 'اكتم مايكه عند الكل';
    $('popKick').hidden = !m.room;
    $('popMove').innerHTML = '<option value="">اختر روم…</option>'
      + S.rooms.filter((r) => r.id !== m.room).map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join('');
  }
  pop.hidden = false;
  replay(pop, 'm-flip');
  if (card?.effect) setTimeout(() => { if (popUid === uid) playFx($('popCard'), card.effect); }, 250);
  if (card) { pop.style.left = pop.style.top = ''; (sameRoom ? $('popVol') : $('popDm')).focus(); return; }
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))}px`;
  const top = r.bottom + 8 + h > innerHeight ? r.top - h - 8 : r.bottom + 8;
  // Taller than the space above and below (the card makes it tall): keep it on screen.
  pop.style.top = `${Math.max(8, Math.min(top, innerHeight - h - 8))}px`;
  (sameRoom ? $('popVol') : $('popDm')).focus();
}
// The crown under a big card shows or hides the owner's controls.
$('popAdminBtn').addEventListener('click', () => {
  const open = $('popover').classList.toggle('adm-open');
  $('popAdminBtn').setAttribute('aria-expanded', String(open));
});
// The big card's box is see-through: a click on its empty edge counts as outside.
$('popover').addEventListener('click', (e) => { if (e.target === $('popover') && $('popover').classList.contains('center')) closePopover(); });
function closePopover() {
  popUid = null;
  $('popover').hidden = true;
  $('popShade').hidden = true;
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
$('popDm').addEventListener('click', () => {
  const uid = popUid;
  closePopover();
  openDm(uid);
});
$('popFmute').addEventListener('click', () => {
  const m = S.members.find((x) => x.id === popUid);
  if (!m) return;
  send({ t: 'admin', op: 'mute', uid: m.id, on: !m.fmute });
  toast(m.fmute ? `رجّعت المايك لـ ${m.name}` : `كتمت مايك ${m.name} عند الكل`);
  closePopover();
});
$('popKick').addEventListener('click', () => {
  const m = S.members.find((x) => x.id === popUid);
  if (!m || !confirm(`تطلّع ${m.name} من الروم؟ ما يقدر يرجع له دقيقتين.`)) return;
  send({ t: 'admin', op: 'kick', uid: m.id });
  closePopover();
});
$('popMove').addEventListener('change', (e) => {
  const room = e.target.value;
  const m = S.members.find((x) => x.id === popUid);
  if (!room || !m) return;
  send({ t: 'admin', op: 'move', uid: m.id, room });
  toast(`نقلت ${m.name} إلى ${roomName(room)}`);
  closePopover();
});
// Drag a person (their name in the room list or people list, or their tile) onto a room.
{
  let dragUid = null;
  const target = (e) => (dragUid ? e.target.closest?.('.room[data-room], .lobby-room[data-room]') : null);
  const clear = () => document.querySelectorAll('.drop-target').forEach((el) => el.classList.remove('drop-target'));
  document.addEventListener('dragstart', (e) => {
    const el = e.target.closest?.('[data-person], .tile[data-uid]');
    const uid = el && (el.dataset.person || el.dataset.uid);
    if (!uid || !canDrag(uid)) return;
    dragUid = uid;
    closePopover();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', personName(uid));
    document.body.classList.add('dragging-person');
  });
  document.addEventListener('dragover', (e) => {
    const room = target(e);
    if (!room) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (!room.classList.contains('drop-target')) { clear(); room.classList.add('drop-target'); }
  });
  document.addEventListener('dragleave', (e) => {
    const room = target(e);
    if (room && !room.contains(e.relatedTarget)) room.classList.remove('drop-target');
  });
  document.addEventListener('drop', (e) => {
    const room = target(e);
    if (!room) return;
    e.preventDefault();
    const uid = dragUid;
    const m = S.members.find((x) => x.id === uid);
    const to = room.dataset.room;
    if (!m) return;
    if (m.room === to) { toast(`${m.name} أصلاً في ${roomName(to)}`); return; }
    if (!S.admin && roomById(to)?.locked) { toast(`${roomName(to)} مقفول، ما تقدر تنقل أحد له.`, { error: true }); end(); return; }
    send({ t: 'move', uid, room: to });
    // The owner's moves always go through; others hear back from the server (move-ok / move-denied).
    if (S.admin) toast(`نقلت ${m.name} إلى ${roomName(to)}`);
    end();
  });
  const end = () => {
    dragUid = null;
    clear();
    document.body.classList.remove('dragging-person');
    if (roomsStale) { roomsStale = false; renderRooms(); }
  };
  document.addEventListener('dragend', end);
}

document.addEventListener('pointerdown', (e) => {
  if (popUid && !$('popover').contains(e.target) && !e.target.closest('.tile, [data-person]')) closePopover();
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
  document.querySelectorAll('input[name=mode]').forEach((r) => { r.checked = r.value === S.settings.mode; });
  pendingKey = { code: S.settings.pttKey, label: S.settings.pttLabel };
  pendingMute = { code: S.settings.muteKey || '', label: S.settings.muteLabel || '' };
  $('setKey').textContent = `الزر الحالي: ${pendingKey.label} (اضغط عشان تغيّره)`;
  showMuteKey();
  $('setSounds').checked = S.settings.sounds !== false;
  $('setFilter').checked = Boolean(S.settings.filter);
  refreshDevices();
  $('settings').showModal();
}

let pendingMute = { code: '', label: '' };
const showMuteKey = () => {
  $('setMuteKey').textContent = pendingMute.code ? `الزر الحالي: ${pendingMute.label} (اضغط عشان تغيّره)` : 'ما فيه زر (اضغط عشان تختار)';
  $('setMuteKeyDel').hidden = !pendingMute.code;
};
// capturingKey says which button is waiting for a key: 'ptt' or 'mute'.
for (const [id, which] of [['setKey', 'ptt'], ['setMuteKey', 'mute']]) {
  $(id).addEventListener('click', () => {
    capturingKey = which;
    $(id).classList.add('listening');
    $(id).textContent = 'اضغط الزر اللي تبيه الحين…';
  });
}
$('setMuteKeyDel').addEventListener('click', () => { pendingMute = { code: '', label: '' }; showMuteKey(); });
window.addEventListener('keydown', (e) => {
  if (!capturingKey) return;
  e.preventDefault();
  e.stopPropagation();
  const which = capturingKey;
  capturingKey = false;
  $('setKey').classList.remove('listening');
  $('setMuteKey').classList.remove('listening');
  if (e.key !== 'Escape') {
    const label = e.key.length === 1 ? e.key.toUpperCase() : e.code.replace(/^Key|^Digit/, '');
    const other = which === 'ptt' ? pendingMute.code : pendingKey.code;
    if (e.code === other) toast('هذا الزر مستخدم للثاني. اختر زر غيره.', { error: true });
    else if (which === 'ptt') pendingKey = { code: e.code, label };
    else pendingMute = { code: e.code, label };
  }
  $('setKey').textContent = `الزر الحالي: ${pendingKey.label} (اضغط عشان تغيّره)`;
  showMuteKey();
}, true);

$('settingsClose').addEventListener('click', () => $('settings').close());
// Site sounds on or off: takes effect straight away, no need to press save.
$('setSounds').addEventListener('change', (e) => {
  S.settings.sounds = e.target.checked;
  audio.quiet = !e.target.checked;
  store.set('settings', S.settings);
  if (e.target.checked) { audio.ensure(); audio.beep('unmute'); }
});
$('settingsForm').addEventListener('submit', async (e) => {
  const micChanged = $('setMic').value !== S.settings.micId || $('setFilter').checked !== Boolean(S.settings.filter);
  S.settings.micId = $('setMic').value;
  S.settings.filter = $('setFilter').checked;
  S.settings.noise = !S.settings.filter ? 'off' : !IS_PHONE && aiNoiseSupported() ? 'ai' : 'browser';
  S.settings.pttKey = pendingKey.code;
  S.settings.pttLabel = pendingKey.label;
  S.settings.muteKey = pendingMute.code;
  S.settings.muteLabel = pendingMute.label;
  const mode = document.querySelector('input[name=mode]:checked')?.value || 'open';
  store.set('settings', S.settings);
  setMode(mode);
  if (micChanged && S.room && S.micTx) {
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
    toast(mic.ai ? 'المايك جاهز مع تنقية الذكاء الاصطناعي' : S.settings.filter ? 'غيّرنا إعدادات المايك' : 'صوتك يوصل الحين مثل ما هو، بدون فلتر');
  } catch (err) {
    console.warn('swap mic', err);
    toast('ما قدرنا نغيّر المايك.', { error: true });
  }
}

// ---------------------------------------------------------------------------
// Notifications when someone joins (Web Push)
// ---------------------------------------------------------------------------
// The switch for these is gone from settings: a device that had them on turns them off.
async function syncPush() {
  if (!S.settings.notify) return;
  S.settings.notify = false;
  store.set('settings', S.settings);
  send({ t: 'push', on: false });
  try { (await (await navigator.serviceWorker?.ready)?.pushManager.getSubscription())?.unsubscribe(); } catch {}
}

// Tapping a notification opens the site with ?room=…; offer to go straight in.
function showInvite(roomId = S.invite) {
  S.invite = null;
  if (new URLSearchParams(location.search).has('room')) history.replaceState(null, '', location.pathname);
  const room = roomById(roomId);
  if (!room || S.room === roomId) return;
  const el = toast('', { ms: 12000 });
  el.classList.add('action');
  const who = membersIn(roomId).map((m) => m.name);
  el.innerHTML = `<span>${who.length ? `${esc(who.join('، '))} في ${esc(room.name)}` : esc(room.name)}</span>
    <button type="button" class="btn btn-accent">ادخل الحين</button>`;
  el.querySelector('button').addEventListener('click', () => { el.remove(); joinRoom(roomId); });
}
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.t !== 'open' && e.data?.t !== 'open-room') return;
  if (e.data.dm) openDm(e.data.dm);
  else if (e.data.room) showInvite(e.data.room);
});


// Your name or picture opens your own card.
function openMyCard() {
  const card = S.cards.get(S.me.id);
  if (!card) return;
  $('meCard').innerHTML = cardHtml(card, 'lg');
  $('meCardDlg').showModal();
  requestAnimationFrame(() => playFx($('meCard'), card.effect));
}
$('meName').addEventListener('click', openMyCard);
document.querySelector('.me').addEventListener('click', (e) => { if (e.target.closest('#meAvatar')) openMyCard(); });
$('meCardClose').addEventListener('click', () => $('meCardDlg').close());
$('meCardDlg').addEventListener('click', (e) => { if (e.target === $('meCardDlg')) $('meCardDlg').close(); });

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
// Deleting a room (owner only). Capture phase, so the room row under it doesn't also join.
function deleteRoomAsk(el, e) {
  e.preventDefault();
  e.stopPropagation();
  const r = roomById(el.dataset.delRoom);
  if (r && confirm(`تحذف روم «${r.name}»؟ تنحذف سوالفه، واللي فيه يطلعون.`)) send({ t: 'room-del', room: r.id });
}
document.addEventListener('click', (e) => { const el = e.target.closest('[data-del-room]'); if (el) deleteRoomAsk(el, e); }, true);
document.addEventListener('keydown', (e) => { const el = e.target.closest?.('[data-del-room]'); if (el && (e.key === 'Enter' || e.key === ' ')) deleteRoomAsk(el, e); }, true);

document.addEventListener('click', (e) => {
  const closer = e.target.closest('dialog [data-close]');
  if (closer) { closer.closest('dialog').close(); return; }
  const person = e.target.closest('[data-person]');
  if (person && person.dataset.person !== S.me.id) {
    e.preventDefault();
    if (popUid === person.dataset.person) closePopover();
    else openPopover(person.dataset.person, person);
    return;
  }
  const lock = e.target.closest('[data-lock]');
  if (lock) { send({ t: 'lock', room: S.room, on: lock.dataset.lock === 'on' }); return; }
  const conv = e.target.closest('[data-conv]');
  if (conv) { setConv(conv.dataset.conv); return; }
  if (e.target.closest('[data-new-room]')) { $('newRoomBtn').click(); return; }
  if (e.target.closest('[data-dm-new]')) { renderDmPeople(); $('dmDlg').showModal(); return; }
  const dmPick = e.target.closest('[data-dm-peer]');
  if (dmPick) { $('dmDlg').close(); openDm(dmPick.dataset.dmPeer); return; }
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
  const watchBtn = e.target.closest('[data-watch]');
  if (watchBtn) {
    audio.ensure();
    S.watching.add(watchBtn.dataset.watch);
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
  if (tab) { setTab(tab.dataset.tab); return; }

  // Chat message actions
  const msgEl = e.target.closest('#msgs .msg');
  if (!msgEl) {
    closeMsgActions();
    return;
  }
  const mid = msgEl.dataset.mid;
  const emojis = e.target.closest('[data-emojis]');
  if (emojis) {
    msgEl.classList.add('act');
    emojis.parentElement.classList.add('open');
    return;
  }
  const react = e.target.closest('[data-react]');
  if (react) { send({ t: 'react', ch: S.conv, id: mid, emoji: react.dataset.react }); closeMsgActions(); return; }
  if (e.target.closest('[data-reply]')) { msgEl.classList.remove('act'); startReply(mid); return; }
  if (e.target.closest('[data-edit]')) { msgEl.classList.remove('act'); startEdit(mid); return; }
  const vplay = e.target.closest('[data-voice-play]');
  if (vplay) { toggleVoice(vplay.closest('.voice'), icon); return; }
  const vseek = e.target.closest('[data-voice-seek]');
  if (vseek) {
    const r = vseek.getBoundingClientRect();
    toggleVoice(vseek.closest('.voice'), icon, { seekFrac: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) });
    return;
  }
  if (e.target.closest('[data-del]')) {
    msgEl.classList.remove('act');
    if (confirm('تحذف الرسالة؟')) send({ t: 'chat-del', ch: S.conv, id: mid });
    return;
  }
  const jump = e.target.closest('[data-jump]');
  if (jump) { jumpTo(jump.dataset.jump); return; }
  const img = e.target.closest('[data-img]');
  if (img) { openLightbox(img.dataset.img); return; }
  if (e.target.closest('a')) return;
  // Tap a message to show its actions (phones have no hover).
  const wasOpen = msgEl.classList.contains('act');
  closeMsgActions();
  if (!wasOpen) msgEl.classList.add('act');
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
$('camBtn').addEventListener('click', () => (S.camStream ? stopCam() : startCam()));
$('leaveBtn').addEventListener('click', () => leaveRoom());
$('settingsBtn').addEventListener('click', openSettings);

const hold = $('pttHold');
hold.addEventListener('pointerdown', (e) => { e.preventDefault(); hold.setPointerCapture?.(e.pointerId); setPtt(true); });
['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => hold.addEventListener(ev, () => setPtt(false)));
hold.addEventListener('contextmenu', (e) => e.preventDefault());

$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (recorder) { sendRecording(); return; }
  if (S.editing) { saveEdit(); return; }
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text || !canWrite()) return;
  send({ t: 'chat', ch: S.conv, text, replyTo: S.replyTo?.id });
  input.value = '';
  clearReply();
  hideMention();
});
$('chatInput').addEventListener('input', () => { noteTyping(); updateMention(); });
$('chatInput').addEventListener('click', updateMention);
// Close the suggestions when leaving the box (a moment later, so a tap on one still counts),
// unless the person came straight back to it.
$('chatInput').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('chatInput')) hideMention(); }, 150));
$('chatInput').addEventListener('keydown', (e) => {
  if (mention.items.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = mention.items.length;
      mention.i = (mention.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      renderMention();
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(mention.i); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideMention(); return; }
  }
  if (e.key === 'Escape' && (S.replyTo || S.editing)) { e.stopPropagation(); clearReply(); }
  // Up arrow in an empty box edits my last message.
  if (e.key === 'ArrowUp' && !e.target.value && !S.editing) {
    const last = [...S.chat].reverse().find((m) => m.uid === S.me.id && !m.voice);
    if (last) { e.preventDefault(); startEdit(last.id); }
  }
});
$('replyCancel').addEventListener('click', clearReply);
$('imgInput').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  sendAny(file);
});
$('chatInput').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  const file = files.find((f) => f.type.startsWith('image/')) || (dmPeer(S.conv) && files[0]);
  if (file) { e.preventDefault(); sendAny(file); }
});
{
  const panel = document.querySelector('.chat');
  let depth = 0;
  const hasFile = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  panel.addEventListener('dragenter', (e) => { if (!hasFile(e) || !canWrite()) return; depth++; $('dropHint').hidden = false; });
  panel.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('dropHint').hidden = true; } });
  panel.addEventListener('dragover', (e) => { if (hasFile(e) && canWrite()) e.preventDefault(); });
  panel.addEventListener('drop', (e) => {
    depth = 0;
    $('dropHint').hidden = true;
    if (!hasFile(e) || !canWrite()) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    sendAny(dmPeer(S.conv) ? files[0] : files.find((f) => f.type.startsWith('image/')));
  });
}
$('lightbox').addEventListener('click', () => $('lightbox').close());

// New temporary room
$('newRoomBtn').addEventListener('click', () => {
  $('roomName').value = '';
  $('newRoomHint').textContent = S.admin ? 'رومك يبقى دايم لين تحذفه أنت.' : 'روم مؤقت ينحذف لحاله بعد ما يفضى بدقيقة.';
  $('roomDlg').showModal();
  $('roomName').focus();
});
$('roomForm').addEventListener('submit', () => {
  const name = $('roomName').value.trim();
  if (name) send({ t: 'room-new', name });
});

// YouTube together
$('watchBtn').addEventListener('click', () => {
  if (!S.room) return;
  $('watchUrl').value = '';
  $('watchSubmit').textContent = watch.state ? 'أضفه للقائمة' : 'شغّله للكل';
  $('watchDlg').showModal();
  $('watchUrl').focus();
});
$('watchForm').addEventListener('submit', (e) => {
  const v = parseYouTube($('watchUrl').value);
  if (!v) {
    e.preventDefault();
    toast('هذا مو رابط فيديو يوتيوب.', { error: true });
    return;
  }
  audio.ensure();
  watch.add(v.videoId, v.start);
  if (watch.state) toast('انضاف للقائمة. يشتغل بعد اللي قبله.');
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
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('sw', err));
  $('login').hidden = true;
  $('app').hidden = false;
  if (isTouch) document.body.classList.add('touch');
  setTab('call');
  render();
  renderChat();
  connect();
}

function showLocked(text) {
  $('app').hidden = true;
  $('reveal').hidden = true;
  $('group').hidden = true;
  if (text) $('lockedText').textContent = text;
  $('login').hidden = false;
}

// Saud's card editor (only works for him: the server checks).
const editor = new CardEditor({
  send,
  toast,
  upload: (blob) => uploadFile(blob, 'card', 'avatar'),
});
$('adminBtn').addEventListener('click', () => editor.open());

// The group link: everyone's names; tapping yours (and saying yes) goes in with your own link.
async function showGroup() {
  let people;
  try {
    const res = await fetch('/api/group', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: S.groupCode }),
    });
    if (res.ok) people = (await res.json()).people || [];
    else if (res.status !== 403) throw new Error(String(res.status));
  } catch {
    return showLocked('ما قدرت أفتح رابط الشلة. تأكد من النت وجرّب مرة ثانية.');
  }
  if (!people) {
    if (S.token) return leaveGroup();
    return showLocked('رابط الشلة هذا ما عاد يشتغل. اطلب الرابط الجديد من سعود.');
  }
  const list = $('groupList');
  const pickList = () => {
    $('groupAsk').hidden = true;
    list.hidden = false;
    $('group').classList.remove('asking');
    $('groupText').textContent = people.length ? '' : 'ما فيه أحد في الشلة للحين.';
  };
  // One strip per person: their banner behind their picture, name (in their card's font and colours) and famous line.
  const nameStyle = (p) => {
    const font = NAME_FONTS.find(([id]) => id === p.nameFont && id !== 'lalezar');
    const hex = (v) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : '');
    return [font ? `font-family:'${font[2]}','Lalezar',sans-serif` : '', hex(p.nameColor) ? `--nc:${p.nameColor}` : '', hex(p.nameColor2) ? `--nc2:${p.nameColor2}` : ''].filter(Boolean).join(';');
  };
  list.innerHTML = people.map((p, i) => `<button type="button" class="gp${p.banner ? ' bn' : ''}${p.token === S.token ? ' me' : ''}" data-gp="${i}" style="--c:${esc(p.color || '#5865f2')};--i:${i}">
    ${p.banner ? `<span class="gp-bn" style="background-image:url('${imgUrl(p.banner)}')"></span>` : ''}
    <span class="gp-face">${faceHtml(p, 'gp-av')}${p.online ? '<i class="gp-on" title="متصل الحين"></i>' : ''}</span>
    <span class="gp-who"><b class="${/^#[0-9a-f]{6}$/i.test(p.nameColor2 || '') ? 'ng' : ''}" style="${nameStyle(p)}">${esc(p.name)}</b>${p.quote || p.nick ? `<small>${esc(p.quote || p.nick)}</small>` : ''}</span>
    <em aria-label="${p.token === S.token ? 'أنت' : 'ادخل'}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${p.token === S.token ? 'M5 12.5l4.5 4.5L19 7.5' : 'M15 5l-7 7 7 7'}"/></svg></em></button>`).join('');
  list.onclick = (e) => {
    const p = people[e.target.closest('[data-gp]')?.dataset.gp];
    if (!p) return;
    list.hidden = true;
    $('groupAsk').hidden = false;
    $('group').classList.add('asking');
    $('groupAskCard').innerHTML = cardHtml(p, 'lg');
    $('groupText').textContent = `أنت ${p.name}؟`;
    scrollTo(0, 0);
    $('groupYes').focus();
    $('groupYes').onclick = () => {
      S.token = p.token;
      store.set('token', S.token);
      leaveGroup();
    };
  };
  $('groupNo').onclick = pickList;
  pickList();
  $('login').hidden = true;
  $('group').hidden = false;
}

function leaveGroup() {
  S.groupCode = null;
  $('group').hidden = true;
  history.replaceState(null, '', `/${location.search}${location.hash}`);
  start();
}

async function boot() {
  if (S.groupCode) return showGroup();
  // The owner's key (…/#admin=<key>) becomes Saud's own account on this device.
  // The owner's private link (printed when deploying) does the same.
  if (S.ownerLink || (!S.token && S.adminKey)) {
    try {
      const res = await fetch('/api/owner', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ link: S.ownerLink || undefined, key: S.ownerLink ? undefined : S.adminKey, id: S.me.id, name: S.me.name }),
      });
      if (res.ok) {
        S.token = (await res.json()).token;
        store.set('token', S.token);
      } else if (res.status === 403) {
        if (!S.ownerLink) { S.adminKey = null; store.set('adminKey', null); }
        if (!S.token) return showLocked('الرابط هذا ما يشتغل. استخدم الرابط اللي طلع لك آخر مرة نشرت فيها الموقع.');
        // Don't go in quietly as whoever this device remembers: say the owner link was refused.
        setTimeout(() => toast('رابط المشرف هذا ما يشتغل، فدخلت بالحساب المحفوظ في هذا الجهاز.', { error: true, ms: 8000 }), 1500);
      }
    } catch {}
  }
  if (S.token) start();
  else showLocked();
}
boot();

// Handy for debugging from the browser console.
window.__majlis = { S, audio, send };
