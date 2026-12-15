// End-to-end test: two people join a room, hear each other, chat (replies, reactions, pictures),
// mute, share a screen, leave; your own card and the installable app.
// Usage: node test/e2e.cjs [baseUrl] [--fake-sfu]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { makeLinks, enter } = require('./accounts.cjs');
const http = require('http');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const FAKE = process.argv.includes('--fake-sfu');
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };

async function waitFor(page, fn, arg, timeout = 15000) {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 200 }); return true; } catch { return false; }
}

(async () => {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const browser = await chromium.launch({
    ...(proxy && !BASE.includes('127.0.0.1') ? { proxy: { server: proxy } } : {}),
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Entire screen', '--enable-usermedia-screen-capturing'],
  });

  const links = await makeLinks(BASE, ['سعود', 'خالد', 'ريان', 'تجربة']);

  let sfuPage = null;
  if (FAKE) {
    sfuPage = await browser.newPage();
    await sfuPage.addScriptTag({ path: path.join(__dirname, 'fake-sfu.js') });
  }

  async function person(name, viewport) {
    // Service workers are tested separately; here they'd hide requests from the fake SFU routing.
    const ctx = await browser.newContext({ viewport, permissions: ['microphone'], baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    if (FAKE) {
      await ctx.route('**/api/sfu/**', async (route) => {
        const req = route.request();
        const p = new URL(req.url()).pathname.replace('/api/sfu/', '');
        const body = req.postData() ? JSON.parse(req.postData()) : null;
        const res = await sfuPage.evaluate(([m, pp, b]) => window.fakeSfu.handle(m, pp, b), [req.method(), p, body]);
        await route.fulfill({ status: res.errorCode ? 400 : 200, contentType: 'application/json', body: JSON.stringify(res) });
      });
    }
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept());
    page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}] console`, m.text()); });
    await enter(page, links[name]);
    return page;
  }

  const a = await person('سعود', { width: 1440, height: 860 });
  const b = await person('خالد', { width: 1440, height: 860 });
  check(await waitFor(a, () => window.__majlis.S.members.length === 2), 'both people show as online');

  // Your name opens your own card (there's no status any more)
  await a.click('#meName');
  check(await a.isVisible('#meCardDlg .pc'), 'A sees own card from the name');
  await a.click('#meCardClose');
  await a.screenshot({ path: `${OUT}/01-lobby.png` });

  await a.click('.lobby-room[data-room="game1"]');
  check(await waitFor(a, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'A joined game1 and published mic');
  await b.click('.lobby-room[data-room="game1"]');
  check(await waitFor(b, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'B joined game1 and published mic');

  // By default the voice goes out untouched; the filter in settings turns cleanup back on.
  check(await a.evaluate(() => {
    const m = window.__majlis.S.mic;
    const st = m?.track?.getSettings?.() || {};
    return m && m.ai === false && st.echoCancellation === false && st.noiseSuppression === false && st.autoGainControl === false;
  }), 'mic goes out as it is: no filter, no echo removal, no volume levelling');
  await a.click('#settingsBtn');
  await a.check('#setFilter');
  await a.click('#settingsForm button[type=submit]');
  check(await waitFor(a, () => window.__majlis.S.mic?.ai === true), 'turning the filter on in settings brings AI noise removal back');
  check(await a.evaluate(() => JSON.parse(localStorage.getItem('majlis:settings')).filter === true), 'the filter choice is remembered');
  const bitrate = await a.evaluate(async () => {
    const stats = await window.__majlis.S.pub.pc.getStats();
    let br = null;
    stats.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'audio') br = r.targetBitrate; });
    return br;
  });
  console.log('      mic send bitrate:', bitrate);
  check(bitrate >= 120000, 'mic is sent at high quality (~128 kbps)');
  const sdpOk = await a.evaluate(() => /maxaveragebitrate=128000/.test(window.__majlis.S.pub.pc.remoteDescription.sdp));
  check(sdpOk, 'Opus tuned to 128 kbps with FEC');
  check(await waitFor(a, () => [...window.__majlis.S.pulled.values()].some((p) => p.kind === 'mic' && p.mid)), 'A receives B mic');
  check(await waitFor(b, () => [...window.__majlis.S.pulled.values()].some((p) => p.kind === 'mic' && p.mid)), 'B receives A mic');
  const heard = await waitFor(a, () => {
    const { S, audio } = window.__majlis;
    return [...S.pulled.keys()].some((k) => audio.level(k) > 0.01);
  }, null, 10000);
  check(heard, 'A actually hears audio from B');
  check(await waitFor(a, () => document.querySelectorAll('.tile.speaking').length >= 1, null, 8000), 'speaking ring shows');
  await a.screenshot({ path: `${OUT}/02-room.png` });

  // Chat
  await a.fill('#chatInput', 'هلا والله، جاهزين؟ https://example.com');
  await a.press('#chatInput', 'Enter');
  check(await waitFor(b, () => document.querySelector('#msgs')?.textContent.includes('جاهزين')), 'B sees A chat message');
  check(await b.$eval('#msgs a', (el) => el.href).catch(() => '') === 'https://example.com/', 'links in chat are clickable');

  // Typing indicator
  await b.fill('#chatInput', 'لحظة');
  check(await waitFor(a, () => document.querySelector('#typing').textContent.includes('خالد يكتب')), 'A sees "خالد يكتب…"');
  await b.fill('#chatInput', 'جاهز يا بطل');
  await b.press('#chatInput', 'Enter');
  check(await waitFor(a, () => document.querySelector('#msgs').textContent.includes('جاهز يا بطل') && !document.querySelector('#typing').textContent), 'typing note clears when the message arrives');

  // Reply
  const lastMsg = (text) => `#msgs .msg:has-text("${text}")`;
  await a.click(`${lastMsg('جاهز يا بطل')} p`);
  await a.click(`${lastMsg('جاهز يا بطل')} [data-reply]`);
  check(await a.isVisible('#replyBar'), 'reply bar shows who you reply to');
  await a.fill('#chatInput', 'يلا ندخل');
  await a.press('#chatInput', 'Enter');
  check(await waitFor(b, () => [...document.querySelectorAll('#msgs .quote')].some((q) => q.textContent.includes('خالد') && q.textContent.includes('جاهز يا بطل'))), 'B sees the reply quoting the original');
  check(await a.isHidden('#replyBar'), 'reply bar closes after sending');

  // Reactions
  await b.click(`${lastMsg('يلا ندخل')} p`);
  await b.click(`${lastMsg('يلا ندخل')} [data-emojis]`);
  await b.click(`${lastMsg('يلا ندخل')} .msg-actions [data-react="🔥"]`);
  check(await waitFor(a, () => [...document.querySelectorAll('#msgs .react')].some((r) => r.textContent.includes('🔥') && r.textContent.includes('١'))), 'A sees B\'s 🔥 reaction');
  await b.click(`${lastMsg('يلا ندخل')} .react`);
  check(await waitFor(a, () => !document.querySelector('#msgs .react')), 'tapping the reaction again removes it');

  // Delete own message only
  check(await b.$$eval(`${lastMsg('يلا ندخل')} [data-del]`, (els) => els.length) === 0, 'B has no delete button on A\'s message');
  await a.click(`${lastMsg('يلا ندخل')} p`);
  await a.click(`${lastMsg('يلا ندخل')} [data-del]`);
  check(await waitFor(b, () => !document.querySelector('#msgs').textContent.includes('يلا ندخل')), 'A deletes own message for everyone');

  // Picture
  await a.setInputFiles('#imgInput', path.join(__dirname, '..', 'public', 'icons', 'icon-512.png'));
  check(await waitFor(b, () => { const img = document.querySelector('#msgs .msg-img img'); return img && img.complete && img.naturalWidth > 0; }), 'B sees the picture A sent');
  const imgType = await b.evaluate(async () => (await fetch(document.querySelector('#msgs .msg-img img').src)).headers.get('content-type'));
  console.log('      picture sent as:', imgType);
  check(/image\/(webp|jpeg)/.test(imgType), 'picture was compressed before sending');
  await b.click('#msgs .msg-img');
  check(await waitFor(b, () => document.querySelector('#lightbox').open && document.querySelector('#lightboxImg').naturalWidth > 0, null, 5000), 'tapping a picture opens it big');
  await b.screenshot({ path: `${OUT}/02b-chat.png` });
  await b.click('#lightbox');

  // Mute shows on the other side
  await a.click('#micBtn');
  check(await waitFor(b, (id) => window.__majlis.S.members.find((m) => m.id === id)?.muted, await a.evaluate(() => window.__majlis.S.me.id)), 'B sees A muted');
  check(await a.evaluate(() => window.__majlis.S.micStream.getAudioTracks()[0].enabled === false), 'A mic track disabled while muted');
  await a.click('#micBtn');

  // Per-person volume
  await a.click(`.tile[data-uid="${await b.evaluate(() => window.__majlis.S.me.id)}"]`);
  check(await a.isVisible('#popover'), 'volume popover opens');
  await a.$eval('#popVol', (el) => { el.value = 150; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await sleep(300);
  check(await a.evaluate(() => Object.values(window.__majlis.S.volumes).includes(1.5) && document.querySelector('.tile-vol')?.textContent.includes('١٥٠')), 'volume set to 150%');
  await a.keyboard.press('Escape');

  // Push to talk
  await a.click('#pttBtn');
  check(await a.evaluate(() => window.__majlis.S.micStream.getAudioTracks()[0].enabled === false), 'PTT mode: mic off until key held');
  await a.click('body', { position: { x: 5, y: 5 } });
  await a.keyboard.down('KeyV');
  check(await a.evaluate(() => window.__majlis.S.micStream.getAudioTracks()[0].enabled === true), 'PTT: holding V opens mic');
  await a.keyboard.up('KeyV');
  check(await a.evaluate(() => window.__majlis.S.micStream.getAudioTracks()[0].enabled === false), 'PTT: releasing V closes mic');
  await a.click('#pttBtn');

  // Screen share
  await a.click('#shareBtn');
  const shared = await waitFor(a, () => Boolean(window.__majlis.S.screenTracks), null, 10000);
  check(shared, 'A shares screen');
  if (shared) {
    check(await waitFor(b, () => document.querySelector('[data-watch]')), 'B sees "watch stream" button');
    await b.click('[data-watch]');
    check(await waitFor(b, () => { const v = document.querySelector('.screen-card video'); return v && v.videoWidth > 0; }, null, 15000), 'B sees A screen video');
    const stereo = await a.evaluate(() => /stereo=1/.test(window.__majlis.S.pub.pc.remoteDescription.sdp));
    check(stereo, 'screen audio negotiated as stereo (if the screen had audio)');
    check(await a.evaluate(() => /a=simulcast:send f;h;q/.test(window.__majlis.S.pub.pc.localDescription.sdp)), 'screen is offered in 3 sizes (simulcast f/h/q)');
    check(await a.evaluate(() => window.__majlis.S.screenStream.getVideoTracks()[0].getConstraints().frameRate?.max === 60), 'screen captured at up to 60 fps');
    if (FAKE) {
      const asked = await sfuPage.evaluate(() => window.fakeSfu.requests.some((r) => r.body?.tracks?.some((t) => t.simulcast?.preferredRid === 'f' && t.simulcast.priorityOrdering === 'asciibetical')));
      check(asked, 'viewer asks for the best size with automatic fallback');
    }
    await b.screenshot({ path: `${OUT}/03-screen.png` });
    await a.click('#shareBtn');
    check(await waitFor(b, () => !document.querySelector('.screen-card')), 'screen card disappears after stop');
  }

  // Room switch + leave
  await a.click('.room[data-room="talk"]');
  check(await waitFor(b, () => window.__majlis.S.members.filter((m) => m.room === 'game1').length === 1), 'B sees A moved out of game1');
  check(await waitFor(b, () => window.__majlis.S.pulled.size === 0), 'B dropped A tracks after A left');
  await b.click('#leaveBtn');
  check(await waitFor(b, () => !window.__majlis.S.room), 'B left');
  check(await waitFor(a, () => [...document.querySelectorAll('.people .pp.on')].some((e) => e.textContent.includes('خالد') && !e.textContent.includes('في '))), 'A sees B online without a room');

  // Notifications: A (in a room) and B (not in a room) subscribe; when someone new joins, only B is pinged.
  const { makeSubscription, receive } = await import('./push-receiver.mjs');
  const pushes = [];
  const pushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { pushes.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(201); res.end(); });
  });
  const local = !/^https:/.test(BASE);
  let subB = null;
  if (local) {
    await new Promise((r) => pushServer.listen(9911, '127.0.0.1', r));
    // Earlier test runs leave subscriptions behind (people who are offline now), so tag this run's.
    const run = Date.now().toString(36);
    const subA = await makeSubscription(`http://127.0.0.1:9911/push/${run}/a`);
    subB = await makeSubscription(`http://127.0.0.1:9911/push/${run}/b`);
    pushServer.run = run;
    await a.evaluate((sub) => window.__majlis.send({ t: 'push', on: true, sub }), subA.json);
    await b.evaluate((sub) => window.__majlis.send({ t: 'push', on: true, sub }), subB.json);
    await sleep(300);
  }

  // Phone layout
  const p = await person('ريان', { width: 390, height: 844 });
  await p.click('.lobby-room[data-room="talk"]');
  check(await waitFor(p, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'phone user joined talk');
  check(await waitFor(p, () => [...window.__majlis.S.pulled.values()].some((x) => x.mid)), 'phone user receives audio');
  if (local) {
    const mine = () => pushes.filter((x) => x.path.startsWith(`/push/${pushServer.run}/`));
    for (let i = 0; i < 30 && !mine().length; i++) await sleep(200);
    await sleep(500);
    const got1 = mine();
    check(got1.length === 1 && got1[0].path.endsWith('/b'), 'only the person outside a room gets a notification');
    if (got1[0]) {
      try {
        const got = await receive(subB, got1[0].headers, got1[0].body);
        const note = JSON.parse(got.payload);
        console.log('      notification:', note.body);
        check(note.body === 'ريان دخل سوالف' && note.room === 'talk', 'notification says "ريان دخل سوالف"');
      } catch (err) {
        check(false, `notification decrypts (${err.message})`);
      }
    }
    pushServer.close();
  }
  await sleep(500);
  await p.screenshot({ path: `${OUT}/04-phone-call.png` });
  await p.click('.tabs [data-tab="rooms"]');
  await p.screenshot({ path: `${OUT}/05-phone-rooms.png` });
  await a.fill('#chatInput', 'نورت يا ريان');
  await a.press('#chatInput', 'Enter');
  await p.click('.tabs [data-tab="chat"]');
  await sleep(300);
  await p.screenshot({ path: `${OUT}/06-phone-chat.png` });

  // Installable app: manifest, icons, and a working service worker.
  const ctxApp = await browser.newContext({ baseURL: BASE, ignoreHTTPSErrors: true });
  const app = await ctxApp.newPage();
  await app.goto('/');
  const manifest = await app.evaluate(async () => (await fetch(document.querySelector('link[rel=manifest]').href)).json());
  check(manifest.display === 'standalone' && manifest.icons.some((i) => i.purpose === 'maskable'), 'app manifest is installable (standalone + maskable icon)');
  const iconsOk = await app.evaluate(async (list) => (await Promise.all(list.map((i) => fetch(i.src)))).every((r) => r.ok && r.headers.get('content-type') === 'image/png'), manifest.icons);
  check(iconsOk, 'app icons load');
  await enter(app, links['تجربة']);
  check(await waitFor(app, async () => (await navigator.serviceWorker.ready).active?.state === 'activated', null, 10000), 'service worker is active');

  // Reload restores identity, other tab is replaced
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
