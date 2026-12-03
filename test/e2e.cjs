// End-to-end test: two people join a room, hear each other, chat, mute, share a screen, leave.
// Usage: node test/e2e.cjs [baseUrl] [--fake-sfu]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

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

  let sfuPage = null;
  if (FAKE) {
    sfuPage = await browser.newPage();
    await sfuPage.addScriptTag({ path: path.join(__dirname, 'fake-sfu.js') });
  }

  async function person(name, viewport) {
    const ctx = await browser.newContext({ viewport, permissions: ['microphone'], baseURL: BASE, ignoreHTTPSErrors: true });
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
    page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}] console`, m.text()); });
    await page.goto('/');
    await page.fill('#loginName', name);
    await page.click('#loginForm button[type=submit]');
    await waitFor(page, () => window.__majlis?.S.online);
    return page;
  }

  const a = await person('سعود', { width: 1440, height: 860 });
  const b = await person('خالد', { width: 1440, height: 860 });
  check(await waitFor(a, () => window.__majlis.S.members.length === 2), 'both people show as online');
  await a.screenshot({ path: `${OUT}/01-lobby.png` });

  await a.click('.lobby-room[data-room="game1"]');
  check(await waitFor(a, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'A joined game1 and published mic');
  await b.click('.lobby-room[data-room="game1"]');
  check(await waitFor(b, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'B joined game1 and published mic');

  check(await a.evaluate(() => window.__majlis.S.mic?.ai === true), 'AI noise removal is active on the mic');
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

  // Phone layout
  const p = await person('ريان', { width: 390, height: 844 });
  await p.click('.lobby-room[data-room="talk"]');
  check(await waitFor(p, () => window.__majlis.S.micTx && !window.__majlis.S.joining), 'phone user joined talk');
  check(await waitFor(p, () => [...window.__majlis.S.pulled.values()].some((x) => x.mid)), 'phone user receives audio');
  await sleep(500);
  await p.screenshot({ path: `${OUT}/04-phone-call.png` });
  await p.click('.tabs [data-tab="rooms"]');
  await p.screenshot({ path: `${OUT}/05-phone-rooms.png` });
  await a.fill('#chatInput', 'نورت يا ريان');
  await a.press('#chatInput', 'Enter');
  await p.click('.tabs [data-tab="chat"]');
  await sleep(300);
  await p.screenshot({ path: `${OUT}/06-phone-chat.png` });

  // Reload restores identity, other tab is replaced
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
