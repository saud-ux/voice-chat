import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './push.js';
import { OWNER_HASH } from './owner-hash.js';

// The fixed rooms of the site. People can also make temporary rooms (deleted once empty).
export const ROOMS = [
  { id: 'talk', name: 'سوالف', icon: 'chat' },
  { id: 'game1', name: 'لعب ١', icon: 'pad' },
  { id: 'game2', name: 'لعب ٢', icon: 'pad' },
];
const CHAT_KEEP = 60;
const DM_KEEP = 100;
const STALE_MS = 75_000; // no ping for this long → connection is considered dead
const ALARM_MS = 30_000;
const MAX_TEMP_ROOMS = 6;
const NEW_ROOM_HEADSTART = 30_000; // a new room isn't "empty" until its maker had time to get in
const KICK_MS = 2 * 60_000; // someone kicked out of a room can't come back for this long
export const REACTIONS = ['👍', '😂', '❤️', '🔥', '😮', '😢'];
export const IMG_MAX = 1_500_000;
export const FILE_MAX = 10_000_000; // files kept in the Durable Object (used when there's no R2 bucket)
// Big files go to the R2 bucket (env.FILES), uploaded in pieces of FILE_PART bytes: a request to a
// Worker can't be bigger than 100 MB on the free plan. R2 deletes them by itself after FILE_KEEP_DAYS
// (a lifecycle rule on the bucket), so its free 10 GB doesn't fill up.
export const BIG_FILE_MAX = 2_000_000_000;
export const FILE_PART = 20 * 1024 * 1024;
const FILE_KEEP_DAYS = 7;
const BIG_FILE_ORPHAN_MS = 6 * 3600_000; // a big upload that was never sent: deleted after this
const IMG_CHUNK = 100_000; // images are stored in pieces, well under the storage value limit
const IMG_ORPHAN_MS = 15 * 60_000; // uploaded but never sent → deleted after this
const NOTIFY_GAP_MS = 10 * 60_000; // at most one "X joined" notification per person per 10 minutes
const DM_PUSH_GAP_MS = 60_000; // at most one "private message" notification per sender per minute
const PUSH_SUBJECT = 'https://majlis-saud.hollowzulfi.workers.dev';

const strip = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
const cut = (s, n) => Array.from(String(s)).slice(0, n).join('');
const cleanName = (s) => cut(strip(s), 24).trim();
const cleanStatus = (s) => cut(strip(s), 40).trim();
const cleanId = (s) => (/^[A-Za-z0-9_-]{6,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanTrack = (s) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanSession = (s) => (/^[A-Za-z0-9_-]{1,128}$/.test(String(s ?? '')) ? String(s) : null);
const cleanUuid = (s) => (/^[0-9a-f-]{36}$/.test(String(s ?? '')) ? String(s) : null);
const cleanYt = (s) => (/^[A-Za-z0-9_-]{11}$/.test(String(s ?? '')) ? String(s) : null);
const cleanB64u = (s, max) => (typeof s === 'string' && s.length <= max && /^[A-Za-z0-9_-]+=*$/.test(s) ? s : null);
const cleanPos = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 7 * 86400 ? n : 0;
};
const dim = (v) => {
  const n = Math.round(Number(v));
  return n > 0 && n <= 20000 ? n : null;
};
const snippet = (m) => cut([m.text, m.img ? '📷 صورة' : '', m.voice ? '🎤 رسالة صوتية' : '', m.file ? `📎 ${m.file.name}` : ''].filter(Boolean).join(' · '), 90);
// Pictures, voice messages and files are stored the same way; these are the stored file ids a message uses.
const filesOf = (m) => [m.img?.id, m.voice?.id, m.file?.id].filter(Boolean);
// A file's name as sent: no folders, no control characters, at most 120 characters.
const cleanFileName = (s) => cut(String(s ?? '').replace(/[\u0000-\u001f\u007f"\\/]/g, '').trim(), 120).trim() || 'ملف';
const VOICE_MAX_SEC = 120;
// Accounts: Saud makes one per friend; each gets a private link (…/دخول/<token>).
const TOKEN_ABC = 'abcdefghijkmnpqrstuvwxyz23456789';
const newToken = () => {
  const b = crypto.getRandomValues(new Uint8Array(10));
  const s = Array.from(b, (x) => TOKEN_ABC[x % TOKEN_ABC.length]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
// The group link (…/شلة/<code>): one link for everyone, each picks their own name and goes in.
const newGroupCode = () => `${newToken()}-${newToken().slice(0, 5)}`;
const cleanGroupCode = (s) => (/^[a-z0-9]{5}(-[a-z0-9]{5}){2}$/.test(String(s ?? '')) ? String(s) : null);
const cleanToken = (s) => (/^[a-z0-9]{5}-[a-z0-9]{5}$/.test(String(s ?? '')) ? String(s) : null);
const cleanText = (s, n) => cut(strip(s), n).trim();
const cleanColor = (s) => (/^#[0-9a-f]{6}$/i.test(String(s ?? '')) ? String(s).toLowerCase() : '');
// Frame styles a card can pick for the photo ring and the card outline.
// Fonts the name on a card can use (how each looks is in public/css/cards.css, .nf-*).
const EFFECTS = ['glow', 'stars', 'hearts', 'snow', 'embers', 'sakura', 'confetti', 'bubbles', 'money', 'zap', 'autumn', 'wave'];
const NAME_FONTS = ['lalezar', 'pixel', 'silk', 'arcade', 'gothic', 'fraktur', 'pirate', 'rakkas', 'marhey', 'ruqaa'];
const FRAMES = { photo: ['classic', 'gold', 'color', 'none'], card: ['classic', 'gold', 'color', 'none'] };
// Backgrounds for the lower part of the card (the list and how each looks are in public/js/cards.js).
const BODY_BGS = ['white', 'cream', 'tint', 'tintdots', 'tintgrad', 'stripes', 'grid', 'lines', 'checker', 'pink', 'mint', 'sky', 'lemon', 'lavender', 'peach',
  'sunset', 'ocean', 'candy', 'confetti', 'dark', 'night', 'deep', 'full', 'blackgold'];
// Pictures a card can have: profile photo, banner, and a picture behind the lower part.
const CARD_IMAGES = ['photo', 'banner', 'bodyImg'];
function cleanCard(m) {
  return {
    name: cleanName(m.name),
    nick: cleanText(m.nick, 30),
    ...(typeof m.tag === 'string' ? { tag: cleanText(m.tag, 30) } : {}),
    ...(FRAMES.photo.includes(m.photoFrame) ? { photoFrame: m.photoFrame } : {}),
    ...(FRAMES.card.includes(m.cardFrame) ? { cardFrame: m.cardFrame } : {}),
    ...(BODY_BGS.includes(m.bodyBg) ? { bodyBg: m.bodyBg } : {}),
    ...(m.bodyFade != null ? { bodyFade: Math.max(5, Math.min(100, Math.round(Number(m.bodyFade) || 40))) } : {}),
    role: cleanText(m.role, 80),
    quote: cleanText(m.quote, 80),
    emoji: cleanText(m.emoji, 4),
    color: cleanColor(m.color),
    nameColor: cleanColor(m.nameColor),
    nameColor2: cleanColor(m.nameColor2),
    nameFont: NAME_FONTS.includes(m.nameFont) ? m.nameFont : 'lalezar',
    textColor: cleanColor(m.textColor),
    effect: EFFECTS.includes(m.effect) ? m.effect : '',
    frameW: m.frameW == null ? 7 : Math.max(0, Math.min(12, Math.round(Number(m.frameW)) || 0)),
    games: (Array.isArray(m.games) ? m.games : []).map((g) => cleanText(g, 24)).filter(Boolean).slice(0, 6),
    stats: (Array.isArray(m.stats) ? m.stats : [])
      .map((x) => [cleanText(x?.[0], 16), Math.max(0, Math.min(100, Math.round(Number(x?.[1]) || 0)))])
      .filter((x) => x[0]).slice(0, 5),
  };
}
// What everyone may see of an account (never the token).
const publicCard = (acc) => ({
  id: acc.id, name: acc.name, tag: typeof acc.tag === 'string' ? acc.tag : null, photoFrame: acc.photoFrame || 'classic', cardFrame: acc.cardFrame || 'classic', nick: acc.nick || '', role: acc.role || '', quote: acc.quote || '', emoji: acc.emoji || '',
  color: acc.color || '', nameColor: acc.nameColor || '', nameColor2: acc.nameColor2 || '', nameFont: acc.nameFont || 'lalezar', textColor: acc.textColor || '', effect: acc.effect || '', frameW: acc.frameW ?? 7, games: acc.games || [], stats: acc.stats || [], photo: acc.photo || null, banner: acc.banner || null,
  bodyBg: acc.bodyBg || 'white', bodyImg: acc.bodyImg || null, bodyFade: acc.bodyFade ?? 40,
  owner: Boolean(acc.owner), joined: Boolean(acc.seen),
});
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function sniffImage(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

function sniffAudio(b) {
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return 'audio/mp4'; // "ftyp"
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg';
  return null;
}

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  return crypto.subtle.timingSafeEqual(x, y);
}

/**
 * One Durable Object holds the whole "majlis": who is online, who is in which room,
 * what media each person publishes, the rooms (fixed and temporary), room chats,
 * private messages, pictures, the YouTube each room is watching, and notifications.
 * Uses WebSocket hibernation so it costs nothing while idle.
 */
export class Majlis extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.lastUpload = new Map();
    this.lastDmPush = new Map();
    this.lastMove = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  get store() { return this.ctx.storage; }
  get graceMs() { return Number(this.env.TEMP_ROOM_GRACE_MS) || 60_000; }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/img' && request.method === 'POST') return this.uploadImage(request, url);
    if (url.pathname === '/api/file/start' && request.method === 'POST') return this.startBigFile(request, url);
    const big = url.pathname.match(/^\/api\/file\/([0-9a-f-]{36})\/(auth|done|abort)$/);
    if (big) return this.bigFileStep(request, big[1], big[2]);
    if (url.pathname === '/api/owner' && request.method === 'POST') return this.ownerLogin(request);
    if (url.pathname === '/api/group' && request.method === 'POST') return this.groupPeople(request);
    if (url.pathname === '/api/check') return json({ ok: Boolean(await this.accountByToken(request.headers.get('x-majlis-token'))) });
    const img = url.pathname.match(/^\/api\/img\/([0-9a-f-]{36})$/);
    if (img) return this.serveImage(img[1], request);
    if (url.pathname !== '/ws') return json({ error: 'not_found' }, 404);

    // Only people Saud made an account for get in: the token from their private link says who they are.
    const acc = await this.accountByToken(url.searchParams.get('token'));
    if (!acc) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      server.close(4003, 'no_account');
      return new Response(null, { status: 101, webSocket: client });
    }
    const { id, name } = acc;
    let reveal = false;
    if (!acc.seen) {
      // First time in: they see the card Saud made for them.
      reveal = !acc.owner;
      await this.updateAccount(id, { seen: Date.now() });
    }

    // Same person opening the site again (another tab/device): replace the old connection.
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && a.id === id) {
        a.gone = true;
        ws.serializeAttachment(a);
        try { ws.close(4001, 'replaced'); } catch {}
      }
    }

    const fmute = (await this.store.get('fmute')) || {};
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      id, name, status: cleanStatus(url.searchParams.get('status')), room: null, sessionId: null, mic: null, screen: null, cam: null,
      muted: false, deaf: false, admin: Boolean(acc.owner), fmute: Boolean(fmute[id]), since: Date.now(), gone: false,
    });
    await this.rememberPerson(id, name);
    server.send(JSON.stringify({
      t: 'welcome',
      rooms: await this.rooms(),
      members: this.members(),
      people: await this.peopleList(),
      dms: await this.dmSummary(id),
      me: { id, name, owner: Boolean(acc.owner) },
      cards: await this.cards(),
      reveal,
      ...(acc.owner ? await this.adminData() : {}),
    }));
    if (reveal) await this.sendAdmins();
    this.broadcastMembers();
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------------------------------------------------------------------------
  // People and sockets
  // ---------------------------------------------------------------------------
  live() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone) out.push(a);
    }
    return out;
  }

  socketsOf(uid) {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && a.id === uid) out.push({ ws, a });
    }
    return out;
  }

  members() {
    return this.live().map((a) => ({
      id: a.id, name: a.name, status: a.status || '', room: a.room, sessionId: a.sessionId, mic: a.mic,
      screen: a.screen, cam: a.cam || null, muted: a.muted, deaf: a.deaf, admin: Boolean(a.admin), fmute: Boolean(a.fmute),
    }));
  }

  // Everyone who has used the site (for @mentions and private messages to people who are away).
  async rememberPerson(id, name) {
    const people = (await this.store.get('people')) || {};
    const now = Date.now();
    people[id] = { name, seen: now };
    for (const [k, v] of Object.entries(people)) if (now - v.seen > 180 * 86400_000) delete people[k];
    await this.store.put('people', people);
  }

  async peopleList() {
    return Object.values(await this.accounts()).map(({ id, name }) => ({ id, name }));
  }

  // ---------------------------------------------------------------------------
  // Accounts and cards
  // ---------------------------------------------------------------------------
  async accounts() { return (await this.store.get('accounts')) || {}; }

  async accountByToken(token) {
    const t = cleanToken(token);
    if (!t) return null;
    const accs = await this.accounts();
    for (const acc of Object.values(accs)) if (acc.token && (await sameSecret(acc.token, t))) return acc;
    return null;
  }

  async updateAccount(id, changes) {
    const accs = await this.accounts();
    if (!accs[id]) return null;
    accs[id] = { ...accs[id], ...changes };
    await this.store.put('accounts', accs);
    return accs[id];
  }

  async cards() { return Object.values(await this.accounts()).map(publicCard); }

  // Saud's view: everyone's link, whether they came in yet, and people who used the site
  // before accounts existed (so a new account can keep their old chats).
  async adminData() {
    const accs = await this.accounts();
    const people = (await this.store.get('people')) || {};
    return {
      group: (await this.store.get('group')) || null,
      accounts: Object.values(accs).map((a) => ({ ...publicCard(a), token: a.token, seen: a.seen || null, created: a.created })),
      legacy: Object.entries(people).filter(([id]) => !accs[id]).map(([id, p]) => ({ id, name: p.name })),
    };
  }

  async sendAdmins() {
    const admins = this.live().filter((a) => a.admin);
    if (!admins.length) return;
    const data = { t: 'accounts', ...(await this.adminData()) };
    for (const a of admins) for (const s of this.socketsOf(a.id)) this.send(s.ws, data);
  }

  async broadcastCards() {
    this.broadcast({ t: 'cards', cards: await this.cards() });
    await this.sendAdmins();
  }

  // The owner's key (…/#admin=<key>) turns into Saud's own account the first time.
  async ownerLogin(request) {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad' }, 400); }
    // Either the owner's private link (made at deploy, see scripts/build-static.mjs) or the old ADMIN_KEY.
    const link = typeof body?.link === 'string' && /^[a-z0-9]{5}(-[a-z0-9]{5}){3}$/.test(body.link) ? body.link : '';
    const key = typeof body?.key === 'string' && body.key.length < 200 ? body.key : '';
    const linkHash = link ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(link)))].map((b) => b.toString(16).padStart(2, '0')).join('') : '';
    const okLink = Boolean(link && OWNER_HASH && (await sameSecret(linkHash, OWNER_HASH)));
    const okKey = Boolean(this.env.ADMIN_KEY && key && (await sameSecret(key, this.env.ADMIN_KEY)));
    if (!okLink && !okKey) return json({ error: 'bad_key' }, 403);
    const accs = await this.accounts();
    let owner = Object.values(accs).find((a) => a.owner);
    if (!owner) {
      const id = cleanId(body.id) || crypto.randomUUID().replace(/-/g, '').slice(0, 24);
      owner = {
        ...cleanCard({ name: cleanName(body.name) || 'سعود', nick: 'المشرف', emoji: '👑' }),
        id, token: newToken(), owner: true, created: Date.now(), seen: Date.now(), photo: null, banner: null,
      };
      accs[id] = { ...accs[id], ...owner };
      await this.store.put('accounts', accs);
    }
    return json({ token: owner.token });
  }

  // The group link: everyone's name and picture, and the link each one goes in with.
  // Saud's own account is never on it.
  async groupPeople(request) {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad' }, 400); }
    const code = cleanGroupCode(body?.code);
    const group = await this.store.get('group');
    if (!code || !group || !(await sameSecret(code, group))) return json({ error: 'bad_link' }, 403);
    // Who is on the site right now comes first, with a green dot.
    const online = new Set(this.live().map((a) => a.id));
    const people = Object.values(await this.accounts())
      .filter((a) => !a.owner && a.token)
      .map((a) => ({ ...publicCard(a), token: a.token, online: online.has(a.id) }))
      .sort((x, y) => (y.online - x.online) || x.name.localeCompare(y.name, 'ar'));
    return json({ people });
  }

  async closeSocketsOf(uid) {
    for (const { ws, a } of this.socketsOf(uid)) {
      a.gone = true;
      ws.serializeAttachment(a);
      try { ws.close(4003, 'no_account'); } catch {}
    }
    this.broadcastMembers();
    await this.tidyRooms();
  }

  async accountOp(ws, a, m) {
    if (!a.admin) return;
    const accs = await this.accounts();
    const reply = (msg) => this.send(ws, msg);
    if (m.op === 'save') {
      const card = cleanCard(m.card || {});
      if (!card.name) return reply({ t: 'acct-error', code: 'no_name' });
      let id = cleanId(m.id);
      const fresh = !id || !accs[id];
      if (fresh) {
        if (Object.keys(accs).length >= 100) return reply({ t: 'acct-error', code: 'too_many' });
        // Reuse the id of someone who used the site before, so their private chats stay.
        const from = cleanId(m.from);
        id = from && !accs[from] ? from : crypto.randomUUID().replace(/-/g, '').slice(0, 24);
      }
      const old = accs[id] || { id, token: newToken(), created: Date.now(), seen: null, photo: null, banner: null, bodyImg: null };
      const next = { ...old, ...card, id };
      for (const k of CARD_IMAGES) {
        if (!(k in (m.card || {}))) continue;
        const v = m.card[k] === null ? null : cleanUuid(m.card[k]);
        if (v) {
          const meta = await this.store.get(`imgmeta:${v}`);
          if (!meta || meta.kind !== 'avatar') continue;
          if (meta.used !== id) { meta.used = id; await this.store.put(`imgmeta:${v}`, meta); }
          await this.setPending(v, 0);
        }
        if (old[k] && old[k] !== v) await this.deleteImage(old[k]);
        next[k] = v;
      }
      accs[id] = next;
      await this.store.put('accounts', accs);
      // A new name shows up right away for whoever is online with it.
      for (const s of this.socketsOf(id)) {
        if (s.a.name !== next.name) { s.a.name = next.name; s.ws.serializeAttachment(s.a); }
      }
      await this.rememberPerson(id, next.name);
      this.broadcastMembers();
      await this.broadcastCards();
      return reply({ t: 'acct-saved', id, fresh });
    }
    if (m.op === 'group-new') {
      // A new group link; the old one (if any) stops working.
      await this.store.put('group', newGroupCode());
      return this.sendAdmins();
    }
    if (m.op === 'group-off') {
      await this.store.delete('group');
      return this.sendAdmins();
    }
    const id = cleanId(m.id);
    const acc = id && accs[id];
    if (!acc) return;
    if (m.op === 'relink') {
      // The old link stops working, and devices that came in with it are sent out.
      if (acc.owner) return;
      acc.token = newToken();
      await this.store.put('accounts', accs);
      await this.closeSocketsOf(id);
      await this.sendAdmins();
    } else if (m.op === 'delete') {
      if (acc.owner) return;
      delete accs[id];
      await this.store.put('accounts', accs);
      for (const k of CARD_IMAGES) if (acc[k]) await this.deleteImage(acc[k]);
      await this.closeSocketsOf(id);
      await this.broadcastCards();
    }
  }

  send(ws, msg) {
    try { ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch {}
  }

  broadcast(msg, filter) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.gone) continue;
      if (filter && !filter(a)) continue;
      this.send(ws, data);
    }
  }

  broadcastMembers() {
    this.broadcast({ t: 'members', members: this.members() });
  }

  // ---------------------------------------------------------------------------
  // Rooms: fixed + temporary, with locks
  // ---------------------------------------------------------------------------
  async rooms() {
    const [temp, locks, hidden] = await Promise.all([this.store.get('temprooms'), this.store.get('locks'), this.store.get('hiddenrooms')]);
    return [...ROOMS.filter((r) => !hidden?.includes(r.id)), ...(temp || []).map(({ id, name, icon, owner, perm }) => (perm ? { id, name, icon } : { id, name, icon, temp: true, owner }))]
      .map((r) => (locks?.[r.id] ? { ...r, locked: true, lockedBy: locks[r.id].by } : r));
  }

  async broadcastRooms() {
    this.broadcast({ t: 'rooms', rooms: await this.rooms() });
  }

  // After anyone moves: unlock and stop the video in empty rooms, and start the
  // countdown for deleting empty temporary rooms.
  async tidyRooms() {
    const occupied = new Set(this.live().filter((x) => x.room).map((x) => x.room));
    const [temp, locks, watches] = await Promise.all([
      this.store.get('temprooms'),
      this.store.get('locks'),
      this.store.list({ prefix: 'watch:' }),
    ]);
    let roomsChanged = false;
    if (locks) {
      let changed = false;
      for (const id of Object.keys(locks)) if (!occupied.has(id)) { delete locks[id]; changed = true; }
      if (changed) { await this.store.put('locks', locks); roomsChanged = true; }
    }
    for (const key of watches.keys()) if (!occupied.has(key.slice('watch:'.length))) await this.store.delete(key);
    if (temp?.length) {
      const now = Date.now();
      let changed = false;
      for (const r of temp) {
        if (r.perm) continue;
        if (occupied.has(r.id)) { if (r.emptySince) { delete r.emptySince; changed = true; } }
        else if (!r.emptySince) { r.emptySince = now; changed = true; }
      }
      if (changed) await this.store.put('temprooms', temp);
      const due = temp.filter((r) => r.emptySince).map((r) => r.emptySince + this.graceMs);
      if (due.length) await this.ensureAlarm(Math.min(...due));
    }
    if (roomsChanged) await this.broadcastRooms();
  }

  async expireTempRooms() {
    const temp = (await this.store.get('temprooms')) || [];
    if (!temp.length) return [];
    const occupied = new Set(this.live().filter((x) => x.room).map((x) => x.room));
    const now = Date.now();
    const keep = [];
    const gone = [];
    for (const r of temp) {
      if (r.emptySince && !occupied.has(r.id) && now - r.emptySince >= this.graceMs) gone.push(r);
      else keep.push(r);
    }
    if (gone.length) {
      await this.store.put('temprooms', keep);
      for (const r of gone) {
        const list = (await this.store.get(`chat:${r.id}`)) || [];
        for (const msg of list) for (const f of filesOf(msg)) await this.deleteImage(f);
        await this.store.delete([`chat:${r.id}`, `watch:${r.id}`]);
      }
      await this.broadcastRooms();
    }
    return keep.filter((r) => r.emptySince).map((r) => r.emptySince + this.graceMs);
  }

  async canManage(a, roomId) {
    if (a.admin) return true;
    const temp = (await this.store.get('temprooms')) || [];
    return temp.some((r) => r.id === roomId && r.owner === a.id);
  }

  // ---------------------------------------------------------------------------
  // Messages from the browser
  // ---------------------------------------------------------------------------
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 4000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const a = ws.deserializeAttachment();
    if (!a || a.gone) return;

    switch (m.t) {
      case 'join': await this.join(ws, a, m); break;
      case 'leave': {
        Object.assign(a, { room: null, sessionId: null, mic: null, screen: null, cam: null });
        ws.serializeAttachment(a);
        this.broadcastMembers();
        await this.tidyRooms();
        break;
      }
      case 'media': {
        if (!a.room) return;
        a.sessionId = cleanSession(m.sessionId);
        a.mic = cleanTrack(m.mic);
        a.screen = this.cleanScreen(m.screen);
        a.cam = cleanTrack(m.cam);
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'state': {
        a.muted = Boolean(m.muted);
        a.deaf = Boolean(m.deaf);
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'acct': await this.accountOp(ws, a, m); break;
      case 'status': {
        a.status = cleanStatus(m.text);
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'typing': {
        const c = await this.channel(a, m.ch);
        if (c) this.deliver(c, a, { t: 'typing', uid: a.id, name: a.name }, { others: true });
        break;
      }
      case 'chat': await this.chat(a, m); break;
      case 'chat-del': await this.deleteMessage(a, m); break;
      case 'chat-edit': await this.editMessage(a, m); break;
      case 'react': await this.react(a, m); break;
      case 'open': await this.openConversation(ws, a, m); break;
      case 'dm-read': {
        const peer = cleanId(m.peer);
        if (peer) await this.markRead(a.id, peer);
        break;
      }
      case 'push': await this.setPush(a, m); break;
      case 'auth': {
        const ok = Boolean(this.env.ADMIN_KEY && typeof m.key === 'string' && m.key.length < 200 && (await sameSecret(m.key, this.env.ADMIN_KEY)));
        a.admin = ok || Boolean((await this.accounts())[a.id]?.owner);
        ws.serializeAttachment(a);
        this.send(ws, { t: 'auth', ok });
        this.broadcastMembers();
        break;
      }
      case 'admin': await this.adminAction(a, m); break;
      case 'move': await this.movePerson(ws, a, m); break;
      case 'room-new': await this.newRoom(ws, a, m); break;
      case 'room-del': await this.deleteRoom(a, m); break;
      case 'lock': await this.lock(a, m); break;
      case 'watch': await this.watch(a, m); break;
    }
  }

  cleanScreen(s) {
    if (!s || typeof s !== 'object') return null;
    const video = cleanTrack(s.video);
    if (!video) return null;
    return { video, audio: cleanTrack(s.audio), sim: Boolean(s.sim) };
  }

  async join(ws, a, m) {
    const room = (await this.rooms()).find((r) => r.id === m.room);
    const deny = (reason) => this.send(ws, { t: 'join-denied', room: m.room, reason });
    if (!room) return deny('gone');
    if (a.room !== room.id && !a.admin) {
      const kick = ((await this.store.get('kicks')) || {})[a.id];
      if (kick && kick.room === room.id && kick.until > Date.now()) return deny('kicked');
      const lock = ((await this.store.get('locks')) || {})[room.id];
      if (lock && !lock.allowed.includes(a.id)) return deny('locked');
    }
    const cameIn = !a.room;
    a.room = room.id;
    a.sessionId = cleanSession(m.sessionId);
    a.mic = cleanTrack(m.mic);
    a.screen = this.cleanScreen(m.screen);
    a.cam = cleanTrack(m.cam);
    a.muted = Boolean(m.muted);
    a.deaf = Boolean(m.deaf);
    ws.serializeAttachment(a);
    const history = (await this.store.get(`chat:${room.id}`)) || [];
    this.send(ws, { t: 'history', ch: 'room', room: room.id, msgs: history });
    const watching = await this.store.get(`watch:${room.id}`);
    this.send(ws, { t: 'watch', room: room.id, state: watching || null, now: Date.now() });
    this.broadcastMembers();
    await this.tidyRooms();
    if (cameIn) await this.notifyJoin(a, room);
  }

  async newRoom(ws, a, m) {
    const name = cleanName(m.name);
    if (!name) return;
    const temp = (await this.store.get('temprooms')) || [];
    // the owner's rooms stay until the owner deletes them; everyone else's are temporary
    if (!a.admin && temp.filter((r) => !r.perm).length >= MAX_TEMP_ROOMS) {
      this.send(ws, { t: 'notice', code: 'too_many_rooms' });
      return;
    }
    if (temp.length >= 30) return;
    const room = a.admin
      ? { id: `p-${crypto.randomUUID().slice(0, 8)}`, name, icon: 'hash', owner: a.id, perm: true }
      : { id: `t-${crypto.randomUUID().slice(0, 8)}`, name, icon: 'hash', owner: a.id, emptySince: Date.now() + NEW_ROOM_HEADSTART };
    temp.push(room);
    await this.store.put('temprooms', temp);
    await this.broadcastRooms();
    this.send(ws, { t: 'room-created', room: room.id });
    if (!room.perm) await this.ensureAlarm(room.emptySince + this.graceMs);
  }

  // Only the site owner deletes rooms, the fixed ones included. Whoever is inside is sent out.
  async deleteRoom(a, m) {
    if (!a.admin || typeof m.room !== 'string') return;
    const id = m.room;
    if (!(await this.rooms()).some((r) => r.id === id)) return;
    if (ROOMS.some((r) => r.id === id)) {
      const hidden = (await this.store.get('hiddenrooms')) || [];
      hidden.push(id);
      await this.store.put('hiddenrooms', hidden);
    } else {
      const temp = (await this.store.get('temprooms')) || [];
      await this.store.put('temprooms', temp.filter((r) => r.id !== id));
    }
    for (const ws of this.ctx.getWebSockets()) {
      const x = ws.deserializeAttachment();
      if (!x || x.gone || x.room !== id) continue;
      Object.assign(x, { room: null, sessionId: null, mic: null, screen: null, cam: null });
      ws.serializeAttachment(x);
      this.send(ws, { t: 'join-denied', room: id, reason: 'gone' });
    }
    const list = (await this.store.get(`chat:${id}`)) || [];
    for (const msg of list) for (const f of filesOf(msg)) await this.deleteImage(f);
    await this.store.delete([`chat:${id}`, `watch:${id}`]);
    this.broadcastMembers();
    await this.broadcastRooms();
    await this.tidyRooms();
  }

  async lock(a, m) {
    const room = (await this.rooms()).find((r) => r.id === m.room);
    if (!room || !(await this.canManage(a, room.id))) return;
    const inside = this.live().filter((x) => x.room === room.id).map((x) => x.id);
    const locks = (await this.store.get('locks')) || {};
    if (m.on) {
      if (!inside.length) return;
      locks[room.id] = { by: a.name, allowed: inside };
    } else {
      delete locks[room.id];
    }
    await this.store.put('locks', locks);
    await this.broadcastRooms();
  }

  // Anyone can drag someone who is in a call onto another room. The owner can move anyone anywhere
  // (that goes through adminAction); others can't move the owner, nor into a locked room or one the
  // person was kicked out of.
  async movePerson(ws, a, m) {
    if (a.admin) return this.adminAction(a, { op: 'move', uid: m.uid, room: m.room });
    const deny = (reason) => this.send(ws, { t: 'move-denied', reason });
    const uid = cleanId(m.uid);
    if (!uid || uid === a.id) return;
    const now = Date.now();
    if (now - (this.lastMove.get(a.id) || 0) < 1500) return deny('slow');
    const targets = this.socketsOf(uid);
    const inRoom = targets.find((t) => t.a.room);
    if (!inRoom) return deny('not_in_room');
    if (targets.some((t) => t.a.admin)) return deny('owner');
    const room = (await this.rooms()).find((r) => r.id === m.room);
    if (!room) return deny('gone');
    if (inRoom.a.room === room.id) return;
    const lock = ((await this.store.get('locks')) || {})[room.id];
    if (lock && !lock.allowed.includes(uid)) return deny('locked');
    const kick = ((await this.store.get('kicks')) || {})[uid];
    if (kick && kick.room === room.id && kick.until > now) return deny('kicked');
    this.lastMove.set(a.id, now);
    for (const t of targets) this.send(t.ws, { t: 'move', room: room.id, by: a.name });
    this.send(ws, { t: 'move-ok', uid, room: room.id });
  }

  // ---------------------------------------------------------------------------
  // Site owner's controls
  // ---------------------------------------------------------------------------
  async adminAction(a, m) {
    if (!a.admin) return;
    const uid = cleanId(m.uid);
    if (!uid || uid === a.id) return;
    const targets = this.socketsOf(uid);

    if (m.op === 'mute') {
      const on = Boolean(m.on);
      const fmute = (await this.store.get('fmute')) || {};
      if (on) fmute[uid] = true;
      else delete fmute[uid];
      await this.store.put('fmute', fmute);
      for (const t of targets) { t.a.fmute = on; t.ws.serializeAttachment(t.a); }
      this.broadcastMembers();
    } else if (m.op === 'kick') {
      const room = targets.find((t) => t.a.room)?.a.room;
      if (!room) return;
      const kicks = (await this.store.get('kicks')) || {};
      const now = Date.now();
      for (const [k, v] of Object.entries(kicks)) if (v.until < now) delete kicks[k];
      kicks[uid] = { room, until: now + KICK_MS };
      await this.store.put('kicks', kicks);
      for (const t of targets) {
        if (!t.a.room) continue;
        Object.assign(t.a, { room: null, sessionId: null, mic: null, screen: null, cam: null });
        t.ws.serializeAttachment(t.a);
        this.send(t.ws, { t: 'kicked', room, by: a.name });
      }
      this.broadcastMembers();
      await this.tidyRooms();
    } else if (m.op === 'move') {
      const room = (await this.rooms()).find((r) => r.id === m.room);
      if (!room || !targets.length) return;
      const locks = (await this.store.get('locks')) || {};
      if (locks[room.id] && !locks[room.id].allowed.includes(uid)) {
        locks[room.id].allowed.push(uid);
        await this.store.put('locks', locks);
      }
      const kicks = (await this.store.get('kicks')) || {};
      if (kicks[uid]) { delete kicks[uid]; await this.store.put('kicks', kicks); }
      for (const t of targets) this.send(t.ws, { t: 'move', room: room.id, by: a.name });
    }
  }

  // ---------------------------------------------------------------------------
  // Chat: a room's chat ("room") or a private conversation ("dm:<other person's id>")
  // ---------------------------------------------------------------------------
  async channel(a, ch) {
    if (ch == null || ch === 'room') return a.room ? { key: `chat:${a.room}`, room: a.room, keep: CHAT_KEEP } : null;
    const peer = typeof ch === 'string' && ch.startsWith('dm:') ? cleanId(ch.slice(3)) : null;
    if (!peer || peer === a.id) return null;
    const people = (await this.store.get('people')) || {};
    if (!people[peer]) return null;
    const [x, y] = [a.id, peer].sort();
    return { key: `dm:${x}|${y}`, peer, peerName: people[peer].name, keep: DM_KEEP };
  }

  // Sends to everyone in the conversation, telling each of them which conversation it is.
  deliver(c, a, msg, { others = false } = {}) {
    if (c.room) {
      const room = c.room;
      this.broadcast({ ...msg, ch: 'room', room }, (x) => x.room === room && !(others && x.id === a.id));
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      const x = ws.deserializeAttachment();
      if (!x || x.gone) continue;
      if (x.id === a.id && !others) this.send(ws, { ...msg, ch: `dm:${c.peer}` });
      else if (x.id === c.peer) this.send(ws, { ...msg, ch: `dm:${a.id}` });
    }
  }

  async chat(a, m) {
    const c = await this.channel(a, m.ch);
    if (!c) return;
    const text = String(m.text ?? '').replace(/\r/g, '').trim().slice(0, 500);
    let img = null;
    const imgId = cleanUuid(m.img?.id);
    if (imgId) {
      const meta = await this.store.get(`imgmeta:${imgId}`);
      if (meta && meta.uid === a.id && meta.ch === c.key && !meta.used) {
        meta.used = true;
        await this.store.put(`imgmeta:${imgId}`, meta);
        await this.setPending(imgId, null);
        img = { id: imgId, w: dim(m.img.w), h: dim(m.img.h) };
      }
    }
    let voice = null;
    const voiceId = !img && cleanUuid(m.voice?.id);
    if (voiceId) {
      const meta = await this.store.get(`imgmeta:${voiceId}`);
      if (meta && meta.kind === 'voice' && meta.uid === a.id && meta.ch === c.key && !meta.used) {
        meta.used = true;
        await this.store.put(`imgmeta:${voiceId}`, meta);
        await this.setPending(voiceId, null);
        const dur = Math.min(VOICE_MAX_SEC, Math.max(0, Number(m.voice.dur) || 0));
        const peaks = Array.isArray(m.voice.peaks)
          ? m.voice.peaks.slice(0, 48).map((v) => Math.max(0, Math.min(9, Math.round(Number(v) || 0))))
          : [];
        voice = { id: voiceId, dur: Math.round(dur * 10) / 10, peaks };
      }
    }
    let file = null;
    const fileId = !img && !voice && cleanUuid(m.file?.id);
    if (fileId) {
      const meta = await this.store.get(`imgmeta:${fileId}`);
      if (meta && meta.kind === 'file' && meta.uid === a.id && meta.ch === c.key && !meta.used && (!meta.r2 || meta.ready)) {
        meta.used = true;
        await this.store.put(`imgmeta:${fileId}`, meta);
        await this.setPending(fileId, null);
        file = { id: fileId, name: meta.name || 'ملف', size: meta.size, ...(meta.r2 ? { until: Date.now() + FILE_KEEP_DAYS * 86400_000 } : {}) };
      }
    }
    if (!text && !img && !voice && !file) return;
    const list = (await this.store.get(c.key)) || [];
    const msg = { id: crypto.randomUUID(), uid: a.id, name: a.name, text, ts: Date.now() };
    if (img) msg.img = img;
    if (voice) msg.voice = voice;
    if (file) msg.file = file;
    const ref = typeof m.replyTo === 'string' && list.find((x) => x.id === m.replyTo);
    if (ref) msg.reply = { id: ref.id, uid: ref.uid, name: ref.name, text: cut(ref.text || '', 90), img: Boolean(ref.img), voice: Boolean(ref.voice), ...(ref.file ? { file: { name: ref.file.name } } : {}) };
    if (c.room) {
      const mentions = await this.findMentions(text);
      if (mentions.length) msg.mentions = mentions;
    }
    list.push(msg);
    const dropped = list.splice(0, Math.max(0, list.length - c.keep));
    await this.store.put(c.key, list);
    for (const d of dropped) for (const f of filesOf(d)) await this.deleteImage(f);
    this.deliver(c, a, { t: 'chat', msg });
    if (c.room) await this.notifyMentions(a, c, msg);
    else await this.afterDm(a, c, msg);
  }

  async deleteMessage(a, m) {
    const c = await this.channel(a, m.ch);
    if (!c) return;
    const list = (await this.store.get(c.key)) || [];
    // Your own messages; the site owner can also remove anything in a room.
    const i = list.findIndex((x) => x.id === m.id && (x.uid === a.id || (a.admin && c.room)));
    if (i < 0) return;
    const [gone] = list.splice(i, 1);
    await this.store.put(c.key, list);
    for (const f of filesOf(gone)) await this.deleteImage(f);
    this.deliver(c, a, { t: 'chat-del', id: gone.id });
  }

  // Only your own messages; pictures and voice messages keep their file, only the words change.
  async editMessage(a, m) {
    const c = await this.channel(a, m.ch);
    if (!c) return;
    const list = (await this.store.get(c.key)) || [];
    const msg = list.find((x) => x.id === m.id && x.uid === a.id);
    if (!msg || msg.voice) return;
    const text = String(m.text ?? '').replace(/\r/g, '').trim().slice(0, 500);
    if ((!text && !msg.img && !msg.file) || text === msg.text) return;
    msg.text = text;
    msg.edited = Date.now();
    if (c.room) {
      const mentions = await this.findMentions(text);
      if (mentions.length) msg.mentions = mentions;
      else delete msg.mentions;
    }
    // Replies quoting it show the new words too.
    for (const x of list) if (x.reply?.id === msg.id) x.reply.text = cut(text, 90);
    await this.store.put(c.key, list);
    this.deliver(c, a, { t: 'chat-update', msg });
    for (const x of list) if (x.reply?.id === msg.id) this.deliver(c, a, { t: 'chat-update', msg: x });
  }

  async react(a, m) {
    if (!REACTIONS.includes(m.emoji)) return;
    const c = await this.channel(a, m.ch);
    if (!c) return;
    const list = (await this.store.get(c.key)) || [];
    const msg = list.find((x) => x.id === m.id);
    if (!msg) return;
    const all = msg.reactions || {};
    const who = all[m.emoji] || [];
    const j = who.findIndex((x) => x.id === a.id);
    if (j >= 0) who.splice(j, 1);
    else who.push({ id: a.id, name: a.name });
    if (who.length) all[m.emoji] = who;
    else delete all[m.emoji];
    if (Object.keys(all).length) msg.reactions = all;
    else delete msg.reactions;
    await this.store.put(c.key, list);
    this.deliver(c, a, { t: 'chat-update', msg });
  }

  async openConversation(ws, a, m) {
    const c = await this.channel(a, m.ch);
    if (!c || c.room) return;
    const msgs = (await this.store.get(c.key)) || [];
    this.send(ws, { t: 'history', ch: `dm:${c.peer}`, msgs });
    await this.markRead(a.id, c.peer);
  }

  // ---------------------------------------------------------------------------
  // Private messages
  // ---------------------------------------------------------------------------
  async markRead(uid, peer) {
    const read = (await this.store.get(`dmread:${uid}`)) || {};
    read[peer] = Date.now();
    await this.store.put(`dmread:${uid}`, read);
  }

  async afterDm(a, c, msg) {
    const mine = (await this.store.get(`dmindex:${a.id}`)) || {};
    const theirs = (await this.store.get(`dmindex:${c.peer}`)) || {};
    const peerName = this.live().find((x) => x.id === c.peer)?.name || c.peerName;
    mine[c.peer] = { name: peerName, ts: msg.ts };
    theirs[a.id] = { name: a.name, ts: msg.ts };
    await this.store.put({ [`dmindex:${a.id}`]: mine, [`dmindex:${c.peer}`]: theirs });
    await this.markRead(a.id, c.peer);
    if (this.socketsOf(c.peer).length) return;
    const key = `${a.id}>${c.peer}`;
    if (Date.now() - (this.lastDmPush.get(key) || 0) < DM_PUSH_GAP_MS) return;
    this.lastDmPush.set(key, Date.now());
    await this.pushTo(c.peer, { title: `رسالة خاصة من ${a.name}`, body: snippet(msg), dm: a.id, tag: `dm-${a.id}` });
  }

  async dmSummary(uid) {
    const index = (await this.store.get(`dmindex:${uid}`)) || {};
    const read = (await this.store.get(`dmread:${uid}`)) || {};
    const out = [];
    for (const [peer, info] of Object.entries(index)) {
      const [x, y] = [uid, peer].sort();
      const list = (await this.store.get(`dm:${x}|${y}`)) || [];
      const unread = list.filter((msg) => msg.uid !== uid && msg.ts > (read[peer] || 0)).length;
      out.push({ peer, name: info.name, ts: info.ts, unread });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // @mentions
  // ---------------------------------------------------------------------------
  async findMentions(text) {
    if (!text.includes('@')) return [];
    const people = (await this.store.get('people')) || {};
    const names = new Map(Object.entries(people).map(([id, p]) => [id, p.name]));
    for (const x of this.live()) names.set(x.id, x.name);
    // Longest names first, so "@سعود الأول" doesn't also count as "@سعود".
    const byName = new Map();
    for (const [id, name] of names) if (name) byName.set(name, [...(byName.get(name) || []), id]);
    let rest = text;
    const found = new Set();
    for (const name of [...byName.keys()].sort((p, q) => q.length - p.length)) {
      const re = new RegExp(`@${escapeRe(name)}(?=$|[\\s.,!?؟،:;)\\]}"'…])`, 'g');
      if (!re.test(rest)) continue;
      byName.get(name).forEach((id) => found.add(id));
      rest = rest.replace(re, ' ');
    }
    return [...found];
  }

  async notifyMentions(a, c, msg) {
    if (!msg.mentions?.length) return;
    const room = (await this.rooms()).find((r) => r.id === c.room);
    for (const uid of msg.mentions) {
      if (uid === a.id) continue;
      const sockets = this.socketsOf(uid);
      if (sockets.some((s) => s.a.room === c.room)) continue; // they see it in the room chat
      if (sockets.length) {
        for (const s of sockets) this.send(s.ws, { t: 'mention', room: c.room, roomName: room?.name, msg });
      } else {
        await this.pushTo(uid, { title: `${a.name} منشنك في ${room?.name ?? 'DISAUD'}`, body: snippet(msg), room: c.room, tag: `mention-${msg.id}` });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Watching YouTube together
  // ---------------------------------------------------------------------------
  // A video's title, from YouTube's public oEmbed (no key needed). Null if it can't be had quickly.
  async ytTitle(videoId) {
    if (this.env.YT_TITLES === 'off') return null;
    try {
      const u = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
      const res = await fetch(u, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data.title === 'string' ? cut(strip(data.title), 120) : null;
    } catch {
      return null;
    }
  }

  async watch(a, m) {
    if (!a.room) return;
    const room = a.room;
    const key = `watch:${room}`;
    const now = Date.now();
    const pos = cleanPos(m.pos);
    const newKey = () => crypto.randomUUID().slice(0, 8);
    // Fetching a title takes a moment: do it before reading the state, so nothing changes in between.
    const videoId = m.op === 'add' || m.op === 'load' ? cleanYt(m.videoId) : null;
    if ((m.op === 'add' || m.op === 'load') && !videoId) return;
    const title = videoId ? await this.ytTitle(videoId) : null;
    if (a.room !== room) return;

    let st = (await this.store.get(key)) || null;
    const playItem = (item) => ({
      key: newKey(), videoId: item.videoId, title: item.title, playing: true, pos: item.start || 0, at: now, by: item.by,
      queue: st?.queue || [],
    });
    const advance = () => {
      const [next, ...rest] = st.queue || [];
      if (!next) return null;
      st = { ...st, queue: rest };
      return playItem(next);
    };

    if (m.op === 'add') {
      const item = { qid: newKey(), videoId, start: pos, title, by: a.name };
      if (!st) st = { ...playItem(item), queue: [] };
      else if ((st.queue || []).length >= 25) { for (const x of this.socketsOf(a.id)) this.send(x.ws, { t: 'notice', code: 'queue_full' }); return; }
      else st = { ...st, queue: [...(st.queue || []), item] };
    } else if (m.op === 'load') {
      st = playItem({ videoId, start: pos, title, by: a.name });
    } else if (!st) {
      return;
    } else if (m.op === 'play') {
      st = { ...st, playing: true, pos, at: now, by: a.name };
    } else if (m.op === 'pause') {
      st = { ...st, playing: false, pos, at: now, by: a.name };
    } else if (m.op === 'seek') {
      st = { ...st, pos, at: now, by: a.name };
    } else if (m.op === 'next') {
      st = advance();
    } else if (m.op === 'ended') {
      // Everyone's player reports the end; only the first report for this video counts.
      if (m.key !== st.key) return;
      st = advance();
    } else if (m.op === 'now') {
      const item = (st.queue || []).find((q) => q.qid === m.qid);
      if (!item) return;
      st = { ...st, queue: st.queue.filter((q) => q !== item) };
      st = playItem(item);
    } else if (m.op === 'remove') {
      if (!(st.queue || []).some((q) => q.qid === m.qid)) return;
      st = { ...st, queue: st.queue.filter((q) => q.qid !== m.qid) };
    } else if (m.op === 'stop') {
      st = null;
    } else {
      return;
    }
    if (st) await this.store.put(key, st);
    else await this.store.delete(key);
    this.broadcast({ t: 'watch', room, state: st, now, actor: a.id }, (x) => x.room === room);
  }

  // ---------------------------------------------------------------------------
  // Pictures in chat
  // ---------------------------------------------------------------------------
  async uploadImage(request, url) {
    const acc = await this.accountByToken(request.headers.get('x-majlis-token'));
    const uid = acc?.id;
    const sender = uid && this.live().find((a) => a.id === uid);
    const kind = { voice: 'voice', avatar: 'avatar', file: 'file' }[url.searchParams.get('kind')] || 'image';
    // Profile pictures and banners: only Saud uploads them, from the card editor.
    const c = kind === 'avatar' ? (acc?.owner ? { key: 'card' } : null) : sender && (await this.channel(sender, url.searchParams.get('ch') || 'room'));
    // Any kind of file, but only in private messages.
    if (!c || (kind === 'file' && !c.peer)) return json({ error: 'not_allowed' }, 403);
    const now = Date.now();
    if (kind !== 'avatar' && now - (this.lastUpload.get(uid) || 0) < 1000) return json({ error: 'slow_down' }, 429);
    this.lastUpload.set(uid, now);
    const buf = new Uint8Array(await request.arrayBuffer());
    if (!buf.length || buf.length > (kind === 'file' ? FILE_MAX : IMG_MAX)) return json({ error: 'too_large' }, 413);
    // Files are never shown in the page, only downloaded, so their type doesn't matter.
    const type = kind === 'file' ? 'application/octet-stream' : kind === 'voice' ? sniffAudio(buf) : sniffImage(buf);
    if (!type) return json({ error: kind === 'voice' ? 'not_audio' : 'not_image' }, 415);
    const id = crypto.randomUUID();
    const entries = {};
    let n = 0;
    for (let i = 0; i < buf.length; i += IMG_CHUNK) entries[`img:${id}:${n++}`] = buf.slice(i, i + IMG_CHUNK);
    entries[`imgmeta:${id}`] = { type, kind, n, size: buf.length, uid, ch: c.key, ts: now, used: false, ...(kind === 'file' ? { name: cleanFileName(url.searchParams.get('name')) } : {}) };
    await this.store.put(entries);
    await this.setPending(id, now);
    await this.ensureAlarm();
    return json({ id });
  }

  // Big files, step 1: a place in the bucket. Only in private messages.
  async startBigFile(request, url) {
    if (!this.env.FILES) return json({ error: 'no_storage' }, 503);
    const acc = await this.accountByToken(request.headers.get('x-majlis-token'));
    const sender = acc && this.live().find((a) => a.id === acc.id);
    const c = sender && (await this.channel(sender, url.searchParams.get('ch')));
    if (!c?.peer) return json({ error: 'not_allowed' }, 403);
    const size = Math.floor(Number(url.searchParams.get('size')));
    if (!(size > 0)) return json({ error: 'empty' }, 400);
    if (size > BIG_FILE_MAX) return json({ error: 'too_large', max: BIG_FILE_MAX }, 413);
    const now = Date.now();
    if (now - (this.lastUpload.get(acc.id) || 0) < 1000) return json({ error: 'slow_down' }, 429);
    this.lastUpload.set(acc.id, now);
    const id = crypto.randomUUID();
    const key = `files/${id}`;
    const upload = await this.env.FILES.createMultipartUpload(key, { httpMetadata: { contentType: 'application/octet-stream' } });
    await this.store.put(`imgmeta:${id}`, {
      kind: 'file', r2: true, key, uploadId: upload.uploadId, n: 0, size, name: cleanFileName(url.searchParams.get('name')),
      uid: acc.id, ch: c.key, ts: now, used: false, ready: false,
    });
    // Pending entries are swept IMG_ORPHAN_MS after their time; big uploads get BIG_FILE_ORPHAN_MS instead.
    await this.setPending(id, now + BIG_FILE_ORPHAN_MS - IMG_ORPHAN_MS);
    await this.ensureAlarm();
    return json({ id, partSize: FILE_PART, parts: Math.ceil(size / FILE_PART) });
  }

  // Big files: "auth" (the worker checks a piece may go up before sending it to the bucket),
  // "done" (all pieces are up: put them together) and "abort" (the sender cancelled).
  async bigFileStep(request, id, step) {
    const acc = await this.accountByToken(request.headers.get('x-majlis-token'));
    const meta = await this.store.get(`imgmeta:${id}`);
    if (!acc || !meta?.r2 || meta.uid !== acc.id || meta.used) return json({ error: 'not_allowed' }, 403);
    if (step === 'auth') return meta.ready ? json({ error: 'done' }, 409) : json({ key: meta.key, uploadId: meta.uploadId, size: meta.size, partSize: FILE_PART });
    if (step === 'abort') {
      await this.deleteImage(id);
      await this.setPending(id, null);
      return json({ ok: true });
    }
    if (meta.ready) return json({ ok: true });
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad' }, 400); }
    const count = Math.ceil(meta.size / FILE_PART);
    const parts = (Array.isArray(body?.parts) ? body.parts : [])
      .map((p) => ({ partNumber: Math.floor(Number(p?.partNumber)), etag: typeof p?.etag === 'string' ? p.etag.slice(0, 200) : '' }))
      .filter((p) => p.partNumber >= 1 && p.partNumber <= count && p.etag)
      .sort((x, y) => x.partNumber - y.partNumber);
    if (parts.length !== count || parts.some((p, i) => p.partNumber !== i + 1)) return json({ error: 'missing_parts' }, 400);
    try {
      const obj = await this.env.FILES.resumeMultipartUpload(meta.key, meta.uploadId).complete(parts);
      if (obj.size !== meta.size) throw new Error(`size ${obj.size} != ${meta.size}`);
    } catch (err) {
      console.warn('r2 complete', err);
      return json({ error: 'complete_failed' }, 500);
    }
    meta.ready = true;
    await this.store.put(`imgmeta:${id}`, meta);
    return json({ ok: true });
  }

  async serveImage(id, request) {
    const meta = await this.store.get(`imgmeta:${id}`);
    if (!meta) return new Response('Not found', { status: 404 });
    // In the R2 bucket: the worker streams it from there (see src/worker.js).
    if (meta.r2) return meta.ready ? json({ r2: meta.key, name: meta.name || 'file' }) : new Response('Not found', { status: 404 });
    const parts = await this.store.get(Array.from({ length: meta.n }, (_, i) => `img:${id}:${i}`));
    const body = new Uint8Array(meta.size);
    let at = 0;
    for (let i = 0; i < meta.n; i++) {
      const p = parts.get(`img:${id}:${i}`);
      if (!p) return new Response('Not found', { status: 404 });
      body.set(p, at);
      at += p.length;
    }
    const headers = {
      'content-type': meta.type,
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'accept-ranges': 'bytes',
    };
    // Files always download (never open in the site), under the name they were sent with.
    if (meta.kind === 'file') {
      const name = meta.name || 'file';
      headers['content-security-policy'] = "default-src 'none'; sandbox";
      // filename* carries the real (often Arabic) name; filename is a plain-letters copy for old browsers.
      headers['content-disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    // Voice messages: Safari only plays audio it can fetch in pieces.
    const range = /^bytes=(\d*)-(\d*)$/.exec(request?.headers.get('range') || '');
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
      if (start >= body.length || start > end) {
        return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${body.length}` } });
      }
      return new Response(body.slice(start, end + 1), {
        status: 206,
        headers: { ...headers, 'content-range': `bytes ${start}-${end}/${body.length}` },
      });
    }
    return new Response(body, { headers });
  }

  async deleteImage(id) {
    const meta = await this.store.get(`imgmeta:${id}`);
    if (!meta) return;
    if (meta.r2 && this.env.FILES) {
      try {
        if (meta.ready) await this.env.FILES.delete(meta.key);
        else await this.env.FILES.resumeMultipartUpload(meta.key, meta.uploadId).abort();
      } catch (err) { console.warn('r2 delete', err); }
    }
    await this.store.delete([`imgmeta:${id}`, ...Array.from({ length: meta.n }, (_, i) => `img:${id}:${i}`)]);
  }

  // Uploads that were never sent in a message: { id: uploadedAt }.
  async setPending(id, ts) {
    const pending = (await this.store.get('imgpending')) || {};
    if (ts) pending[id] = ts;
    else delete pending[id];
    await this.store.put('imgpending', pending);
  }

  async sweepImages() {
    const pending = (await this.store.get('imgpending')) || {};
    const now = Date.now();
    let changed = false;
    for (const [id, ts] of Object.entries(pending)) {
      if (now - ts < IMG_ORPHAN_MS) continue;
      await this.deleteImage(id);
      delete pending[id];
      changed = true;
    }
    if (changed) await this.store.put('imgpending', pending);
    return Object.keys(pending).length;
  }

  // ---------------------------------------------------------------------------
  // Notifications
  // ---------------------------------------------------------------------------
  async setPush(a, m) {
    const key = `push:${a.id}`;
    if (!m.on) {
      await this.store.delete(key);
      return;
    }
    const s = m.sub;
    if (!s || typeof s.endpoint !== 'string' || s.endpoint.length > 1024) return;
    let url;
    try { url = new URL(s.endpoint); } catch { return; }
    const httpOk = this.env.PUSH_ALLOW_HTTP && url.protocol === 'http:';
    if (url.protocol !== 'https:' && !httpOk) return;
    const p256dh = cleanB64u(s.keys?.p256dh, 120);
    const auth = cleanB64u(s.keys?.auth, 40);
    if (!p256dh || !auth) return;
    await this.store.put(key, { sub: { endpoint: s.endpoint, keys: { p256dh, auth } }, ts: Date.now() });
  }

  async pushTo(uid, data) {
    if (!this.env.VAPID_PRIVATE_JWK) return;
    const rec = await this.store.get(`push:${uid}`);
    if (!rec) return;
    let jwk;
    try { jwk = JSON.parse(this.env.VAPID_PRIVATE_JWK); } catch { return; }
    try {
      const status = await sendPush(rec.sub, JSON.stringify({ title: 'DISAUD', ...data }), jwk, PUSH_SUBJECT);
      if (status === 404 || status === 410) await this.store.delete(`push:${uid}`);
      else if (status >= 400) console.warn('push rejected', status);
    } catch (err) {
      console.error('push failed', err);
    }
  }

  async notifyJoin(a, room) {
    if (!this.env.VAPID_PRIVATE_JWK) return;
    const now = Date.now();
    const last = (await this.store.get(`notified:${a.id}`)) || 0;
    if (now - last < NOTIFY_GAP_MS) return;
    await this.store.put(`notified:${a.id}`, now);
    // People already in a room are talking already; don't ping them.
    const busy = new Set(this.live().filter((x) => x.room).map((x) => x.id));
    const subs = await this.store.list({ prefix: 'push:' });
    const data = { body: `${a.name} دخل ${room.name}`, room: room.id, tag: `join-${a.id}` };
    await Promise.all([...subs.keys()].map((key) => {
      const uid = key.slice('push:'.length);
      return uid === a.id || busy.has(uid) ? null : this.pushTo(uid, data);
    }));
  }

  // ---------------------------------------------------------------------------
  // Connection bookkeeping
  // ---------------------------------------------------------------------------
  async dropSocket(ws) {
    const a = ws.deserializeAttachment();
    if (!a || a.gone) return;
    a.gone = true;
    ws.serializeAttachment(a);
    this.broadcastMembers();
    await this.tidyRooms();
  }

  async webSocketClose(ws, code) {
    await this.dropSocket(ws);
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch {}
  }

  async webSocketError(ws) {
    await this.dropSocket(ws);
  }

  async ensureAlarm(at = Date.now() + ALARM_MS) {
    const current = await this.store.getAlarm();
    if (current == null || current > at) await this.store.setAlarm(Math.max(at, Date.now() + 500));
  }

  // Close connections that stopped pinging (e.g. phone lost network without closing the socket),
  // delete pictures that were uploaded but never sent, and remove empty temporary rooms.
  async alarm() {
    const now = Date.now();
    let alive = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.gone) continue;
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? a.since;
      if (now - Math.max(last, a.since) > STALE_MS) {
        await this.dropSocket(ws);
        try { ws.close(4000, 'stale'); } catch {}
      } else {
        alive++;
      }
    }
    const pending = await this.sweepImages();
    const due = await this.expireTempRooms();
    const next = [];
    if (alive > 0 || pending > 0) next.push(Date.now() + ALARM_MS);
    next.push(...due);
    if (next.length) await this.store.setAlarm(Math.max(Math.min(...next), Date.now() + 500));
  }
}
