import { DurableObject } from 'cloudflare:workers';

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

const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
const cleanId = (s) => (/^[A-Za-z0-9_-]{6,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanTrack = (s) => (/^[A-Za-z0-9_-]{1,64}$/.test(String(s ?? '')) ? String(s) : null);
const cleanSession = (s) => (/^[A-Za-z0-9_-]{1,128}$/.test(String(s ?? '')) ? String(s) : null);

/**
 * One Durable Object holds the whole "majlis": who is online, who is in which
 * room, what media each person publishes, and each room's text chat.
 * Uses WebSocket hibernation so it costs nothing while idle.
 */
export class Majlis extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const url = new URL(request.url);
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
      id, name, room: null, sessionId: null, mic: null, screen: null,
      muted: false, deaf: false, since: Date.now(), gone: false,
    });
    server.send(JSON.stringify({ t: 'welcome', rooms: ROOMS, members: this.members() }));
    this.broadcastMembers();
    await this.ensureAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  members() {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.gone) continue;
      out.push({
        id: a.id, name: a.name, room: a.room, sessionId: a.sessionId, mic: a.mic,
        screen: a.screen, muted: a.muted, deaf: a.deaf,
      });
    }
    return out;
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

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 4000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const a = ws.deserializeAttachment();
    if (!a || a.gone) return;

    switch (m.t) {
      case 'join': {
        if (!ROOM_IDS.has(m.room)) return;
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
      case 'chat': {
        if (!a.room) return;
        const text = String(m.text ?? '').replace(/\r/g, '').trim().slice(0, 500);
        if (!text) return;
        const msg = { id: crypto.randomUUID(), uid: a.id, name: a.name, text, ts: Date.now() };
        const key = `chat:${a.room}`;
        const list = (await this.ctx.storage.get(key)) || [];
        list.push(msg);
        await this.ctx.storage.put(key, list.slice(-CHAT_KEEP));
        const room = a.room;
        this.broadcast({ t: 'chat', room, msg }, (x) => x.room === room);
        break;
      }
    }
  }

  cleanScreen(s) {
    if (!s || typeof s !== 'object') return null;
    const video = cleanTrack(s.video);
    if (!video) return null;
    return { video, audio: cleanTrack(s.audio) };
  }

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

  // Close connections that stopped pinging (e.g. phone lost network without closing the socket).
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
    if (alive > 0) await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }
}
