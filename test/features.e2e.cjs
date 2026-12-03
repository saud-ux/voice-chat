// End-to-end test of the owner's powers, private messages, @mentions, temporary rooms and
// watching YouTube together.
// Usage: node test/features.e2e.cjs [baseUrl] [--fake-sfu]
// The server needs ADMIN_KEY (default here: local-test-admin-key, or set ADMIN_KEY) and, so the
// temporary-room check doesn't wait a minute, TEMP_ROOM_GRACE_MS=3000 (see .dev.vars).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { makeLinks, enter } = require('./accounts.cjs');
const http = require('http');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const FAKE = process.argv.includes('--fake-sfu');
const ADMIN_KEY = process.env.ADMIN_KEY || 'local-test-admin-key';
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };

async function waitFor(page, fn, arg, timeout = 15000) {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 200 }); return true; } catch { return false; }
}

// A stand-in for the YouTube player, so the test needs no internet and runs the same every time.
const FAKE_YT = `
window.YT = { Player: class {
  constructor(el, opts) {
    this.opts = opts; this.vid = opts.videoId; this.t = opts.playerVars?.start || 0;
    this.state = -1; this.base = performance.now(); this.vol = 100; this.muted = false;
    const d = document.createElement('div'); d.className = 'fake-yt'; d.textContent = 'VIDEO ' + this.vid;
    d.style.cssText = 'position:absolute;inset:0;display:grid;place-items:center;background:#300;color:#fff;font:700 28px system-ui';
    el.replaceWith(d); this.el = d; window.__yt = this;
    setTimeout(() => { opts.events?.onReady?.(); if (opts.playerVars?.autoplay) this.playVideo(); }, 50);
  }
  getCurrentTime() { return this.state === 1 ? this.t + (performance.now() - this.base) / 1000 : this.t; }
  _set(s) { this.t = this.getCurrentTime(); this.base = performance.now(); this.state = s; this.opts.events?.onStateChange?.({ data: s }); }
  playVideo() { if (this.state !== 1) this._set(1); }
  pauseVideo() { if (this.state === 1) this._set(2); }
  seekTo(t) { this.t = t; this.base = performance.now(); }
  loadVideoById({ videoId, startSeconds }) { this.vid = videoId; this.t = startSeconds || 0; this.base = performance.now(); this._set(1); }
  cueVideoById({ videoId, startSeconds }) { this.vid = videoId; this.t = startSeconds || 0; this._set(5); }
  getPlayerState() { return this.state; }
  getDuration() { return 600; }
  getVideoData() { return { title: 'فيديو تجريبي' }; }
  setVolume(v) { this.vol = v; } mute() { this.muted = true; } unMute() { this.muted = false; }
  destroy() { this.el.remove(); window.__yt = null; }
} };
window.onYouTubeIframeAPIReady?.();
`;

(async () => {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch({
    ...(proxy && !BASE.includes('127.0.0.1') ? { proxy: { server: proxy } } : {}),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

  const links = await makeLinks(BASE, ['سعود', 'خالد', 'فهد', 'نوف', 'ريم']);

  let sfuPage = null;
  if (FAKE) {
    sfuPage = await browser.newPage();
    await sfuPage.addScriptTag({ path: path.join(__dirname, 'fake-sfu.js') });
  }

  async function person(name, { viewport = { width: 1440, height: 860 }, hash = '' } = {}) {
    const ctx = await browser.newContext({ viewport, permissions: ['microphone'], baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    if (FAKE) {
      await ctx.route('**/api/sfu/**', async (route) => {
        const req = route.request();
        const p = new URL(req.url()).pathname.replace('/api/sfu/', '');
        const body = req.postData() ? JSON.parse(req.postData()) : null;
        try {
          const res = await sfuPage.evaluate(([m, pp, b]) => window.fakeSfu.handle(m, pp, b), [req.method(), p, body]);
          await route.fulfill({ status: res.errorCode ? 400 : 200, contentType: 'application/json', body: JSON.stringify(res) });
        } catch {} // the test already finished
      });
    }
    await ctx.route('https://www.youtube.com/iframe_api', (route) => route.fulfill({ contentType: 'application/javascript', body: FAKE_YT }));
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept());
    page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}] console`, m.text()); });
    await enter(page, links[name]);
    page.id = await page.evaluate(() => window.__majlis.S.me.id);
    page.ctx = ctx;
    return page;
  }
  const join = async (page, room) => {
    await page.evaluate((r) => document.querySelector(`[data-room="${r}"]`).click(), room);
    return waitFor(page, (r) => window.__majlis.S.room === r && !window.__majlis.S.joining && window.__majlis.S.members.some((m) => m.id === window.__majlis.S.me.id && m.room === r), room);
  };
  const toastHas = (page, text) => waitFor(page, (t) => [...document.querySelectorAll('.toast')].some((x) => x.textContent.includes(t)), text, 8000);

  // Notifications for people who are away (local server only).
  const local = !/^https:/.test(BASE);
  const { makeSubscription, receive } = await import('./push-receiver.mjs');
  const pushes = [];
  const pushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { pushes.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(201); res.end(); });
  });
  const run = Date.now().toString(36);
  let subE = null;
  if (local) await new Promise((r) => pushServer.listen(9911, '127.0.0.1', r));
  const pushFor = async (match) => {
    for (let i = 0; i < 40; i++) {
      for (const x of pushes.filter((p) => p.path === `/push/${run}/e`)) {
        try {
          const note = JSON.parse((await receive(subE, x.headers, x.body)).payload);
          if (match(note)) return note;
        } catch {}
      }
      await sleep(200);
    }
    return null;
  };

  // ---------------------------------------------------------------------------
  const e = await person('نوف');
  if (local) {
    subE = await makeSubscription(`http://127.0.0.1:9911/push/${run}/e`);
    await e.evaluate((sub) => window.__majlis.send({ t: 'push', on: true, sub }), subE.json);
    await sleep(300);
  }
  await e.ctx.close(); // نوف is away from now on

  const a = await person('سعود', { hash: `#admin=${ADMIN_KEY}` });
  const b = await person('خالد');
  const c = await person('فهد');

  // Owner powers
  check(await waitFor(a, () => window.__majlis.S.admin === true), 'owner link gives admin powers');
  check(await a.evaluate(() => !location.hash), 'admin key is hidden from the address bar');
  check(await waitFor(b, (id) => document.querySelector(`.pp.on[data-person="${id}"] .crown`), a.id), 'others see a crown next to the owner');
  await b.evaluate(() => window.__majlis.send({ t: 'auth', key: 'wrong-key' }));
  await sleep(500);
  check(await b.evaluate(() => window.__majlis.S.admin === false), 'a wrong key gives no powers');

  check(await join(a, 'game1'), 'A joined game1');
  check(await join(b, 'game1'), 'B joined game1');
  check(await waitFor(a, () => [...window.__majlis.S.pulled.values()].some((p) => p.kind === 'mic' && p.mid)), 'A hears B');

  // Force-mute B for everyone
  await a.click(`.tile[data-uid="${b.id}"]`);
  if (await a.isVisible('#popAdminBtn')) await a.click('#popAdminBtn');
  check(await a.isVisible('#popAdmin'), 'admin section shows in the person card');
  await a.click('#popFmute');
  check(await waitFor(b, () => window.__majlis.S.fmute && document.querySelector('#micBtn span').textContent === 'مكتوم من المشرف'), 'B sees "مكتوم من المشرف"');
  check(await b.evaluate(() => window.__majlis.S.mic?.track.enabled === false), 'B mic is really off');
  await b.click('#micBtn');
  check(await b.evaluate(() => window.__majlis.S.mic?.track.enabled === false), 'B cannot turn the mic back on');
  check(await waitFor(a, (id) => ![...window.__majlis.S.pulled.values()].some((p) => p.uid === id && p.kind === 'mic'), b.id), 'A stops receiving B mic');
  await a.click(`.tile[data-uid="${b.id}"]`);
  check(await a.$eval('#popFmute', (el) => el.textContent) === 'رجّع له المايك', 'card offers to give the mic back');
  await a.click('#popFmute');
  check(await waitFor(b, () => !window.__majlis.S.fmute && window.__majlis.S.mic?.track.enabled === true), 'B can talk again');
  check(await waitFor(a, (id) => [...window.__majlis.S.pulled.values()].some((p) => p.uid === id && p.kind === 'mic' && p.mid), b.id), 'A hears B again');

  // Lock the room
  await a.click('[data-lock="on"]');
  check(await waitFor(c, () => document.querySelector('.room[data-room="game1"] .room-lock')), 'others see game1 is locked');
  await c.click('.lobby-room[data-room="game1"]');
  check(await toastHas(c, 'الروم مقفول'), 'C is told the room is locked');
  await c.evaluate(() => window.__majlis.send({ t: 'join', room: 'game1' }));
  await sleep(500);
  check(await c.evaluate(() => !window.__majlis.S.members.find((m) => m.id === window.__majlis.S.me.id).room), 'server refuses C even if C tries directly');
  await b.screenshot({ path: `${OUT}/f1-locked.png` });

  // Move B to another room
  await a.click(`.tile[data-uid="${b.id}"]`);
  await a.selectOption('#popMove', 'talk');
  check(await waitFor(b, () => window.__majlis.S.room === 'talk' && !window.__majlis.S.joining), 'owner moved B to سوالف');
  check(await toastHas(b, 'نقلك'), 'B is told who moved them');

  // Kick B (from the room list)
  await a.click(`.room[data-room="talk"] .mini[data-person="${b.id}"]`);
  check(await a.isVisible('#popKick'), 'person card opens from the room list');
  await a.click('#popKick');
  check(await waitFor(b, () => !window.__majlis.S.room), 'B was kicked out of the room');
  check(await toastHas(b, 'طلّعك'), 'B is told they were kicked');
  await b.evaluate(() => document.querySelector('[data-room="talk"]').click());
  check(await toastHas(b, 'تقدر ترجع بعد دقيقتين'), 'B cannot come straight back');
  check(await waitFor(b, () => !window.__majlis.S.room && !window.__majlis.S.joining), 'B stays out');
  await a.click('[data-lock="off"]');
  check(await waitFor(c, () => !document.querySelector('.room[data-room="game1"] .room-lock')), 'owner unlocked game1');

  // Private messages
  await b.click('[data-dm-new]');
  check(await b.isVisible('#dmDlg'), 'private message dialog opens');
  await b.click(`#dmPeople [data-dm-peer="${c.id}"]`);
  check(await waitFor(b, (id) => window.__majlis.S.conv === `dm:${id}` && !document.querySelector('#chatInput').disabled, c.id), 'B opened a conversation with C');
  check((await b.textContent('#chatTitle')) === 'خاص مع فهد', 'title says "خاص مع فهد"');
  await b.fill('#chatInput', 'سر بيني وبينك');
  await b.press('#chatInput', 'Enter');
  check(await waitFor(b, () => document.querySelector('#msgs').textContent.includes('سر بيني وبينك')), 'B sees the private message sent');
  check(await waitFor(c, (id) => document.querySelector(`.conv[data-conv="dm:${id}"] .badge`)?.textContent === '١', b.id), 'C gets an unread badge on the conversation with B');
  check(await toastHas(c, 'سر بيني وبينك'), 'C gets a pop-up for the private message');
  check(await a.evaluate(() => !document.body.textContent.includes('سر بيني وبينك') && ![...window.__majlis.S.chats.values()].flat().some((m) => m.text === 'سر بيني وبينك')), 'nobody else sees it');
  await c.click(`.conv[data-conv="dm:${b.id}"]`);
  check(await waitFor(c, () => document.querySelector('#msgs').textContent.includes('سر بيني وبينك')), 'C reads it');
  check(await waitFor(c, (id) => !document.querySelector(`.conv[data-conv="dm:${id}"] .badge`), b.id), 'badge clears once read');
  await c.fill('#chatInput', 'أبشر');
  await c.press('#chatInput', 'Enter');
  check(await waitFor(b, () => document.querySelector('#msgs').textContent.includes('أبشر')), 'B sees C reply live in the open conversation');
  await c.screenshot({ path: `${OUT}/f2-dm.png` });
  // Unread survives a reload.
  await c.click('.conv[data-conv="room"]');
  await b.fill('#chatInput', 'ترى بكرة الساعة ٩');
  await b.press('#chatInput', 'Enter');
  check(await waitFor(c, (id) => window.__majlis.S.dms.get(id)?.unread === 1, b.id), 'C has 1 unread');
  await c.reload();
  check(await waitFor(c, (id) => window.__majlis.S.online && window.__majlis.S.dms.get(id)?.unread === 1, b.id), 'unread count is remembered after reload');
  // To someone who is away
  await a.click('[data-dm-new]');
  check(await a.isVisible(`#dmPeople [data-dm-peer="${e.id}"]`), 'people who are away are in the list');
  await a.click(`#dmPeople [data-dm-peer="${e.id}"]`);
  await waitFor(a, () => !document.querySelector('#chatInput').disabled);
  await a.fill('#chatInput', 'وينك يا نوف؟');
  await a.press('#chatInput', 'Enter');
  if (local) {
    const note = await pushFor((n) => n.dm);
    check(note?.title === 'رسالة خاصة من سعود' && note.body === 'وينك يا نوف؟' && note.dm === a.id, 'a person who is away gets a notification for a private message');
  }
  await a.click('.conv[data-conv="room"]');

  // @mentions
  await a.click('#chatInput');
  await a.type('#chatInput', '@خا');
  check(await waitFor(a, () => !document.querySelector('#mentionBox').hidden && document.querySelector('#mentionBox').textContent.includes('خالد')), 'typing @خا suggests خالد');
  await a.screenshot({ path: `${OUT}/f3-mention-box.png` });
  await a.press('#chatInput', 'Enter');
  check((await a.inputValue('#chatInput')) === '@خالد ', 'Enter puts the full name in');
  await a.type('#chatInput', 'تعال نلعب');
  await a.press('#chatInput', 'Enter');
  check(await toastHas(b, 'منشنك'), 'B (online, not in the room) gets the mention');
  check(await a.isVisible('#msgs .at'), '@name is highlighted in the message');
  await b.click('.toast.action:has-text("منشنك") button');
  check(await waitFor(b, () => window.__majlis.S.room === 'game1' && !window.__majlis.S.joining), 'B jumps into the room from the mention');
  check(await waitFor(b, () => document.querySelector('#msgs .msg.mentioned .at.me')), 'B sees the message marked as mentioning them');
  if (local) {
    await a.fill('#chatInput', '@نوف تعالي');
    await a.press('#chatInput', 'Enter');
    const note = await pushFor((n) => n.title?.includes('منشنك'));
    check(note?.title === 'سعود منشنك في قيمنق ١' || note?.title?.startsWith('سعود منشنك في'), 'a person who is away gets a notification for a mention');
    check(note?.room === 'game1', 'the mention notification opens the right room');
  }

  // Admin can delete anyone's room message
  await b.fill('#chatInput', 'رسالة بيحذفها المشرف');
  await b.press('#chatInput', 'Enter');
  const sel = '#msgs .msg:has-text("رسالة بيحذفها المشرف")';
  await a.waitForSelector(sel);
  await a.click(`${sel} p`);
  await a.click(`${sel} [data-del]`);
  check(await waitFor(b, () => !document.querySelector('#msgs').textContent.includes('رسالة بيحذفها المشرف')), 'owner deleted B message for everyone');

  // Temporary rooms
  await c.click('#newRoomBtn');
  await c.fill('#roomName', 'بطولة فيفا');
  await c.click('#roomForm button[type=submit]');
  check(await waitFor(c, () => window.__majlis.S.room?.startsWith('t-') && !window.__majlis.S.joining), 'C made a room and went in');
  const tempId = await c.evaluate(() => window.__majlis.S.room);
  check(await waitFor(a, () => [...document.querySelectorAll('.room')].some((r) => r.textContent.includes('بطولة فيفا'))), 'everyone sees the new room');
  check(await c.isVisible('[data-lock="on"]'), 'whoever made the room can lock it');
  await c.screenshot({ path: `${OUT}/f4-temp-room.png` });
  await c.click('#leaveBtn');
  check(await waitFor(a, (id) => !window.__majlis.S.rooms.some((r) => r.id === id), tempId, 20000), 'empty room deletes itself after a while');

  // YouTube together
  await a.click('#watchBtn');
  await a.fill('#watchUrl', 'https://youtu.be/dQw4w9WgXcQ?t=30');
  await a.click('#watchForm button[type=submit]');
  const playing = (p) => waitFor(p, () => window.__yt?.vid === 'dQw4w9WgXcQ' && window.__yt.state === 1);
  check(await playing(a) && await playing(b), 'video plays for both');
  const times = async () => Promise.all([a, b].map((p) => p.evaluate(() => window.__yt.getCurrentTime())));
  let [ta, tb] = await times();
  console.log(`      positions: ${ta.toFixed(1)}s / ${tb.toFixed(1)}s`);
  check(ta >= 30 && Math.abs(ta - tb) < 1.6, 'both are at the same spot (from 0:30)');
  check(await b.isVisible('.watch-card .yt-title') && (await b.textContent('.watch-card .yt-title')).includes('شغّله سعود'), 'card says who started it');
  await sleep(600);
  await a.screenshot({ path: `${OUT}/f5-youtube.png` });
  await b.click('.watch-card [data-yt="toggle"]');
  check(await waitFor(a, () => window.__yt.state === 2), 'B paused it for A too');
  await b.click('.watch-card [data-yt="fwd"]');
  await sleep(800);
  [ta, tb] = await times();
  console.log(`      after +10s: ${ta.toFixed(1)}s / ${tb.toFixed(1)}s`);
  check(ta >= 40 && Math.abs(ta - tb) < 0.6, 'skipping ahead moves everyone');
  await a.click('.watch-card [data-yt="toggle"]');
  check(await waitFor(b, () => window.__yt.state === 1), 'playing again');
  await join(c, 'game1');
  check(await playing(c), 'someone who comes in later sees the video too');
  const tc = await c.evaluate(() => window.__yt.getCurrentTime());
  const ta2 = await a.evaluate(() => window.__yt.getCurrentTime());
  check(Math.abs(tc - ta2) < 1.6, 'and at the same spot');
  await c.click('.watch-card [data-yt="stop"]');
  check(await waitFor(a, () => !document.querySelector('.watch-card')) && await waitFor(b, () => !document.querySelector('.watch-card')), 'stopping closes it for everyone');

  // Phone: conversations row and admin card
  const p = await person('ريم', { viewport: { width: 390, height: 844 } });
  await join(p, 'game1');
  await p.click('.tabs [data-tab="chat"]');
  await sleep(300);
  await p.screenshot({ path: `${OUT}/f6-phone-chat.png` });
  await a.click(`.tile[data-uid="${p.id}"]`);
  await sleep(200);
  await a.screenshot({ path: `${OUT}/f7-admin-card.png` });

  if (local) pushServer.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
