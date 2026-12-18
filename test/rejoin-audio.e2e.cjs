// Checks that people already talking in a room keep being heard while someone else joins or leaves
// (each voice has its own connection), and that people can drag someone onto a room to move them.
// Usage: node test/rejoin-audio.e2e.cjs [baseUrl] [--fake-sfu]
const { chromium } = require('playwright');
const path = require('path');
const { makeLinks, enter } = require('./accounts.cjs');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const FAKE = process.argv.includes('--fake-sfu');
let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(page, fn, arg, timeout = 20000) {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 200 }); return true; } catch { return false; }
}

// A steady tone in place of the mic, so any gap in what others hear shows up.
const TONE = `
navigator.mediaDevices.getUserMedia = async (c) => {
  const ctx = new AudioContext({ sampleRate: 48000 });
  const osc = ctx.createOscillator(); osc.frequency.value = 330;
  const g = ctx.createGain(); g.gain.value = 0.3;
  const dst = ctx.createMediaStreamDestination();
  osc.connect(g); g.connect(dst); osc.start();
  return dst.stream;
};`;

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const links = await makeLinks(BASE, ['سعود', 'خالد', 'ريان', 'تجربة']);
  let sfuPage = null;
  if (FAKE) {
    sfuPage = await browser.newPage();
    await sfuPage.addScriptTag({ path: path.join(__dirname, 'fake-sfu.js') });
  }
  async function person(name, tone) {
    const ctx = await browser.newContext({ permissions: ['microphone'], serviceWorkers: 'block' });
    if (tone) await ctx.addInitScript(TONE);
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
    page.on('console', (m) => { if (/warn|error/.test(m.type())) console.log(`[${name}]`, m.text()); });
    await enter(page, links[name]);
    return page;
  }
  const join = async (p) => {
    await p.click('.lobby-room[data-room="game2"]');
    return waitFor(p, () => window.__majlis.S.room === 'game2' && window.__majlis.S.micTx && !window.__majlis.S.joining);
  };

  const a = await person('سعود', true);
  const b = await person('خالد', false);
  const c = await person('ريان', false);
  check(await join(a), 'A (talking all the time) joined');
  check(await join(b), 'B joined');
  const aId = await a.evaluate(() => window.__majlis.S.me.id);
  const hears = (p) => p.evaluate((id) => {
    const S = window.__majlis.S;
    const k = [...S.pulled].find(([, v]) => v.uid === id && v.kind === 'mic')?.[0];
    return k ? window.__majlis.audio.level(k) : 0;
  }, aId);
  check(await waitFor(b, (id) => {
    const S = window.__majlis.S; const k = [...S.pulled].find(([, v]) => v.uid === id && v.kind === 'mic')?.[0];
    return k && window.__majlis.audio.level(k) > 0.05;
  }, aId), 'B hears A');

  // Record what B hears of A, every 20 ms, while C comes in and goes out a few times.
  await b.evaluate((id) => {
    window.__rec = [];
    const S = window.__majlis.S;
    window.__timer = setInterval(() => {
      const k = [...S.pulled].find(([, v]) => v.uid === id && v.kind === 'mic')?.[0];
      window.__rec.push([performance.now(), k ? window.__majlis.audio.level(k) : -1]);
    }, 20);
  }, aId);
  await sleep(1500);
  for (let i = 0; i < 3; i++) {
    check(await join(c), `C joined (${i + 1})`);
    await sleep(2500);
    await c.click('#leaveBtn').catch(async () => c.evaluate(() => document.querySelector('[data-act="leave"], #leaveBtn')?.click()));
    check(await waitFor(c, () => !window.__majlis.S.room), `C left (${i + 1})`);
    await sleep(2500);
  }
  const rec = await b.evaluate(() => { clearInterval(window.__timer); return window.__rec; });
  // Longest stretch where B heard nothing of A.
  let gap = 0, start = null;
  for (const [t, v] of rec) {
    if (v < 0.02) { if (start == null) start = t; gap = Math.max(gap, t - start); } else start = null;
  }
  const silent = rec.filter(([, v]) => v < 0.02).length;
  console.log(`samples ${rec.length}, silent ${silent}, longest silence ${Math.round(gap)} ms`);
  check(gap < 200, 'B kept hearing A the whole time C came and went');
  check(await hears(b) > 0.05, 'B still hears A at the end');
  check(await b.evaluate(() => {
    const voices = [...window.__majlis.S.pulled.values()].filter((p) => p.kind === 'mic');
    return voices.length === 1 && voices.every((p) => p.conn && p.conn !== window.__majlis.S.sub);
  }), 'each voice is on a connection of its own');
  check(await b.evaluate(() => window.__majlis.S.sub.pc.getTransceivers().length === 0), 'C coming and going never touched the shared connection');

  // The owner (A) drags B's name onto another room: B is moved there.
  const bId = await b.evaluate(() => window.__majlis.S.me.id);
  check(await a.evaluate(() => window.__majlis.S.admin), 'A is the owner');
  check(await a.getAttribute(`.room [data-person="${bId}"]`, 'draggable') === 'true', 'the owner can drag people');
  check(await b.getAttribute(`.room [data-person="${aId}"]`, 'draggable') !== 'true', 'nobody else can drag the owner');
  check(await a.getAttribute(`.room [data-person="${aId}"]`, 'draggable') !== 'true', 'the owner can\'t drag himself');
  await a.dragAndDrop(`.room [data-person="${bId}"]`, '.room[data-room="talk"]');
  check(await waitFor(b, () => window.__majlis.S.room === 'talk' && !window.__majlis.S.joining), 'dragging B onto سوالف moved B there');
  // A person who is online but not in a room, from the people list.
  await c.click('.lobby-room[data-room="game1"]').catch(() => {});
  check(await waitFor(c, () => window.__majlis.S.room === 'game1' && !window.__majlis.S.joining), 'C went into لعب ١');
  const cId = await c.evaluate(() => window.__majlis.S.me.id);
  await a.dragAndDrop(`.people [data-person="${cId}"]`, '.room[data-room="game2"]');
  check(await waitFor(c, () => window.__majlis.S.room === 'game2' && !window.__majlis.S.joining), 'dragging C from the people list moved C to لعب ٢');
  check(await waitFor(c, (id) => {
    const S = window.__majlis.S; const k = [...S.pulled].find(([, v]) => v.uid === id && v.kind === 'mic')?.[0];
    return k && window.__majlis.audio.level(k) > 0.05;
  }, aId), 'C hears A after being moved');
  await a.screenshot({ path: path.join(__dirname, 'shots', 'drag-move.png') });

  // Everyone can move people who are in a call: B (not the owner) drags C onto لعب ١.
  check(await waitFor(b, (id) => document.querySelector(`.room [data-person="${id}"]`)?.getAttribute('draggable') === 'true', cId), 'B can drag C too');
  await b.dragAndDrop(`.room [data-person="${cId}"]`, '.room[data-room="game1"]');
  check(await waitFor(c, () => window.__majlis.S.room === 'game1' && !window.__majlis.S.joining), 'B moved C to لعب ١');
  check(await waitFor(b, () => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('نقلت ريان إلى لعب ١'))), 'B is told it worked');
  // Not into a locked room: A locks لعب ٢, then B tries to drag C there.
  await a.click('[data-lock="on"]');
  check(await waitFor(b, () => window.__majlis.S.rooms.find((r) => r.id === 'game2')?.locked), 'A locked لعب ٢');
  await b.dragAndDrop(`.room [data-person="${cId}"]`, '.room[data-room="game2"]');
  check(await waitFor(b, () => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('مقفول'))), 'B is told لعب ٢ is locked');
  // The server says no too, even if a page asks it directly.
  await b.evaluate(([id]) => window.__majlis.send({ t: 'move', uid: id, room: 'game2' }), [cId]);
  await b.evaluate((id) => window.__majlis.send({ t: 'move', uid: id, room: 'talk' }), aId);
  await sleep(1500);
  check(await c.evaluate(() => window.__majlis.S.room === 'game1'), 'C stays out of the locked room');
  check(await a.evaluate(() => window.__majlis.S.room === 'game2'), 'nobody but the owner can move the owner');

  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
