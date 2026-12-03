import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './push.js';

// The three fixed rooms of the site.
export const ROOMS = [
  { id: 'talk', name: 'سوالف', icon: 'chat' },
  { id: 'game1', name: 'لعب ١', icon: 'pad' },
  { id: 'game2', name: 'لعب ٢', icon: 'pad' },
];
const ROOM_IDS = new Set(ROOMS.map((r) => r.id));
const CHAT_KEEP = 60;
const STALE_MS = 75_000; // no ping for this long → connection is considered dead
const ALARM_MS = 30_000;
export const REACTIONS = ['👍', '😂', '❤️', '🔥', '😮', '😢'];
export const IMG_MAX = 1_500_000;
const IMG_CHUNK = 100_000; // images are stored in pieces, well under the storage value limit
const IMG_ORPHAN_MS = 15 * 60_000; // uploaded but never sent → deleted after this
const NOTIFY_GAP_MS = 10 * 60_000; // at most one "X joined" notification per person per 10 minutes
const PUSH_SUBJECT = 'https://majlis-saud.hollowzulfi.workers.dev';

const strip = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
const cut = (s, n) => Array.from(s).slice(0, n).join('');
const cleanName = (s) => cut(strip(s), 24).trim();
const cleanStatus = (s) => cut(strip(s), 40).trim();
const cleanId = (s) => (/^[A-Za-z0-9_-]{6,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanTrack = (s) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanSession = (s) => (/^[A-Za-z0-9_-]{1,128}$/.test(String(s ?? '')) ? String(s) : null);
const cleanUuid = (s) => (/^[0-9a-f-]{36}$/.test(String(s ?? '')) ? String(s) : null);
const cleanB64u = (s, max) => (typeof s === 'string' && s.length <= max && /^[A-Za-z0-9_-]+=*$/.test(s) ? s : null);
const dim = (v) => {
  const n = Math.round(Number(v));
  return n > 0 && n <= 20000 ? n : null;
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function sniffImage(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

/**
 * One Durable Object holds the whole "majlis": who is online, who is in which
 * room, what media each person publishes, each room's text chat and pictures,
 * and who wants a notification when someone comes in.
 * Uses WebSocket hibernation so it costs nothing while idle.
 */
export class Majlis extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.lastUpload = new Map();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/api/img' && request.method === 'POST') return this.uploadImage(request, url);
    const img = url.pathname.match(/^\/api\/img\/([0-9a-f-]{36})$/);
    if (img) return this.serveImage(img[1]);
    if (url.pathname !== '/ws') return json({ error: 'not_found' }, 404);

    const id = cleanId(url.searchParams.get('id'));
    const name = cleanName(url.searchParams.get('name'));
    if (!id || !name) return new Response('Bad identity', { status: 400 });

    // Same person opening the site again (another tab/device): replace the old connection.
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone && a.id === id) {
        a.gone = true;
        ws.serializeAttachment(a);
        try { ws.close(4001, 'replaced'); } catch {}
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      id, name, status: cleanStatus(url.searchParams.get('status')), room: null, sessionId: null, mic: null, screen: null,
      muted: false, deaf: false, since: Date.now(), gone: false,
    });
    server.send(JSON.stringify({ t: 'welcome', rooms: ROOMS, members: this.members() }));
    this.broadcastMembers();
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  live() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && !a.gone) out.push(a);
    }
    return out;
  }

  members() {
    return this.live().map((a) => ({
      id: a.id, name: a.name, status: a.status || '', room: a.room, sessionId: a.sessionId, mic: a.mic,
      screen: a.screen, muted: a.muted, deaf: a.deaf,
    }));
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

  toRoom(room, msg) {
    this.broadcast({ ...msg, room }, (x) => x.room === room);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 4000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    const a = ws.deserializeAttachment();
    if (!a || a.gone) return;

    switch (m.t) {
      case 'join': {
        if (!ROOM_IDS.has(m.room)) return;
        const cameIn = !a.room;
        a.room = m.room;
        a.sessionId = cleanSession(m.sessionId);
        a.mic = cleanTrack(m.mic);
        a.screen = this.cleanScreen(m.screen);
        a.muted = Boolean(m.muted);
        a.deaf = Boolean(m.deaf);
        ws.serializeAttachment(a);
        const history = (await this.ctx.storage.get(`chat:${a.room}`)) || [];
        this.send(ws, { t: 'history', room: a.room, msgs: history });
        this.broadcastMembers();
        if (cameIn) await this.notifyJoin(a);
        break;
      }
      case 'leave': {
        Object.assign(a, { room: null, sessionId: null, mic: null, screen: null });
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'media': {
        if (!a.room) return;
        a.sessionId = cleanSession(m.sessionId);
        a.mic = cleanTrack(m.mic);
        a.screen = this.cleanScreen(m.screen);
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
      case 'rename': {
        const name = cleanName(m.name);
        if (!name) return;
        a.name = name;
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'status': {
        a.status = cleanStatus(m.text);
        ws.serializeAttachment(a);
        this.broadcastMembers();
        break;
      }
      case 'typing': {
        if (!a.room) return;
        this.broadcast({ t: 'typing', room: a.room, uid: a.id, name: a.name }, (x) => x.room === a.room && x.id !== a.id);
        break;
      }
      case 'chat': await this.chat(a, m); break;
      case 'chat-del': await this.deleteMessage(a, m); break;
      case 'react': await this.react(a, m); break;
      case 'push': await this.setPush(a, m); break;
    }
  }

  cleanScreen(s) {
    if (!s || typeof s !== 'object') return null;
    const video = cleanTrack(s.video);
    if (!video) return null;
    return { video, audio: cleanTrack(s.audio), sim: Boolean(s.sim) };
  }

  // ---------------------------------------------------------------------------
  // Chat
  // ---------------------------------------------------------------------------
  async chat(a, m) {
    if (!a.room) return;
    const room = a.room;
    const text = String(m.text ?? '').replace(/\r/g, '').trim().slice(0, 500);
    let img = null;
    const imgId = cleanUuid(m.img?.id);
    if (imgId) {
      const meta = await this.ctx.storage.get(`imgmeta:${imgId}`);
      if (meta && meta.uid === a.id && meta.room === room && !meta.used) {
        meta.used = true;
        await this.ctx.storage.put(`imgmeta:${imgId}`, meta);
        await this.setPending(imgId, null);
        img = { id: imgId, w: dim(m.img.w), h: dim(m.img.h) };
      }
    }
    if (!text && !img) return;
    const key = `chat:${room}`;
    const list = (await this.ctx.storage.get(key)) || [];
    const msg = { id: crypto.randomUUID(), uid: a.id, name: a.name, text, ts: Date.now() };
    if (img) msg.img = img;
    const ref = typeof m.replyTo === 'string' && list.find((x) => x.id === m.replyTo);
    if (ref) msg.reply = { id: ref.id, uid: ref.uid, name: ref.name, text: cut(ref.text || '', 90), img: Boolean(ref.img) };
    list.push(msg);
    const dropped = list.splice(0, Math.max(0, list.length - CHAT_KEEP));
    await this.ctx.storage.put(key, list);
    for (const d of dropped) if (d.img) await this.deleteImage(d.img.id);
    this.toRoom(room, { t: 'chat', msg });
  }

  async deleteMessage(a, m) {
    if (!a.room) return;
    const room = a.room;
    const key = `chat:${room}`;
    const list = (await this.ctx.storage.get(key)) || [];
    const i = list.findIndex((x) => x.id === m.id && x.uid === a.id);
    if (i < 0) return;
    const [gone] = list.splice(i, 1);
    await this.ctx.storage.put(key, list);
    if (gone.img) await this.deleteImage(gone.img.id);
    this.toRoom(room, { t: 'chat-del', id: gone.id });
  }

  async react(a, m) {
    if (!a.room || !REACTIONS.includes(m.emoji)) return;
    const room = a.room;
    const key = `chat:${room}`;
    const list = (await this.ctx.storage.get(key)) || [];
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
    await this.ctx.storage.put(key, list);
    this.toRoom(room, { t: 'chat-update', msg });
  }

  // ---------------------------------------------------------------------------
  // Pictures in chat
  // ---------------------------------------------------------------------------
  async uploadImage(request, url) {
    const uid = cleanId(url.searchParams.get('uid'));
    const sender = uid && this.live().find((a) => a.id === uid && a.room);
    if (!sender) return json({ error: 'not_in_room' }, 403);
    const now = Date.now();
    if (now - (this.lastUpload.get(uid) || 0) < 1000) return json({ error: 'slow_down' }, 429);
    this.lastUpload.set(uid, now);
    const buf = new Uint8Array(await request.arrayBuffer());
    if (!buf.length || buf.length > IMG_MAX) return json({ error: 'too_large' }, 413);
    const type = sniffImage(buf);
    if (!type) return json({ error: 'not_image' }, 415);
    const id = crypto.randomUUID();
    const entries = {};
    let n = 0;
    for (let i = 0; i < buf.length; i += IMG_CHUNK) entries[`img:${id}:${n++}`] = buf.slice(i, i + IMG_CHUNK);
    entries[`imgmeta:${id}`] = { type, n, size: buf.length, uid, room: sender.room, ts: now, used: false };
    await this.ctx.storage.put(entries);
    await this.setPending(id, now);
    await this.ensureAlarm();
    return json({ id });
  }

  async serveImage(id) {
    const meta = await this.ctx.storage.get(`imgmeta:${id}`);
    if (!meta) return new Response('Not found', { status: 404 });
    const parts = await this.ctx.storage.get(Array.from({ length: meta.n }, (_, i) => `img:${id}:${i}`));
    const body = new Uint8Array(meta.size);
    let at = 0;
    for (let i = 0; i < meta.n; i++) {
      const p = parts.get(`img:${id}:${i}`);
      if (!p) return new Response('Not found', { status: 404 });
      body.set(p, at);
      at += p.length;
    }
    return new Response(body, {
      headers: {
        'content-type': meta.type,
        'cache-control': 'public, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'",
      },
    });
  }

  async deleteImage(id) {
    const meta = await this.ctx.storage.get(`imgmeta:${id}`);
    if (!meta) return;
    await this.ctx.storage.delete([`imgmeta:${id}`, ...Array.from({ length: meta.n }, (_, i) => `img:${id}:${i}`)]);
  }

  // Uploads that were never sent in a message: { id: uploadedAt }.
  async setPending(id, ts) {
    const pending = (await this.ctx.storage.get('imgpending')) || {};
    if (ts) pending[id] = ts;
    else delete pending[id];
    await this.ctx.storage.put('imgpending', pending);
  }

  async sweepImages() {
    const pending = (await this.ctx.storage.get('imgpending')) || {};
    const now = Date.now();
    let changed = false;
    for (const [id, ts] of Object.entries(pending)) {
      if (now - ts < IMG_ORPHAN_MS) continue;
      await this.deleteImage(id);
      delete pending[id];
      changed = true;
    }
    if (changed) await this.ctx.storage.put('imgpending', pending);
    return Object.keys(pending).length;
  }

  // ---------------------------------------------------------------------------
  // Notifications ("فهد دخل لعب ١")
  // ---------------------------------------------------------------------------
  async setPush(a, m) {
    const key = `push:${a.id}`;
    if (!m.on) {
      await this.ctx.storage.delete(key);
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
    await this.ctx.storage.put(key, { sub: { endpoint: s.endpoint, keys: { p256dh, auth } }, ts: Date.now() });
  }

  async notifyJoin(a) {
    if (!this.env.VAPID_PRIVATE_JWK) return;
    const now = Date.now();
    const last = (await this.ctx.storage.get(`notified:${a.id}`)) || 0;
    if (now - last < NOTIFY_GAP_MS) return;
    await this.ctx.storage.put(`notified:${a.id}`, now);

    // People already in a room are talking already; don't ping them.
    const busy = new Set(this.live().filter((x) => x.room).map((x) => x.id));
    const subs = await this.ctx.storage.list({ prefix: 'push:' });
    const room = ROOMS.find((r) => r.id === a.room);
    const payload = JSON.stringify({ title: 'مجلس سعود', body: `${a.name} دخل ${room?.name ?? ''}`, room: a.room, tag: `join-${a.id}` });
    let jwk;
    try { jwk = JSON.parse(this.env.VAPID_PRIVATE_JWK); } catch { return; }
    await Promise.all([...subs].map(async ([key, rec]) => {
      const uid = key.slice('push:'.length);
      if (uid === a.id || busy.has(uid)) return;
      try {
        const status = await sendPush(rec.sub, payload, jwk, PUSH_SUBJECT);
        if (status === 404 || status === 410) await this.ctx.storage.delete(key);
        else if (status >= 400) console.warn('push rejected', status);
      } catch (err) {
        console.error('push failed', err);
      }
    }));
  }

  // ---------------------------------------------------------------------------
  // Connection bookkeeping
  // ---------------------------------------------------------------------------
  dropSocket(ws) {
    const a = ws.deserializeAttachment();
    if (!a || a.gone) return;
    a.gone = true;
    ws.serializeAttachment(a);
    this.broadcastMembers();
  }

  async webSocketClose(ws, code) {
    this.dropSocket(ws);
    try { ws.close(code === 1005 ? 1000 : code, 'bye'); } catch {}
  }

  async webSocketError(ws) {
    this.dropSocket(ws);
  }

  async ensureAlarm() {
    const current = await this.ctx.storage.getAlarm();
    if (current == null) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  // Close connections that stopped pinging (e.g. phone lost network without closing the socket),
  // and delete pictures that were uploaded but never sent.
  async alarm() {
    const now = Date.now();
    let alive = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.gone) continue;
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? a.since;
      if (now - Math.max(last, a.since) > STALE_MS) {
        this.dropSocket(ws);
        try { ws.close(4000, 'stale'); } catch {}
      } else {
        alive++;
      }
    }
    const pending = await this.sweepImages();
    if (alive > 0 || pending > 0) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }
}
