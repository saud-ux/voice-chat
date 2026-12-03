// End-to-end test of voice messages, editing messages, the YouTube queue and cameras.
// Usage: node test/media.e2e.cjs [baseUrl] [--fake-sfu]
// Locally, set YT_TITLES=off in .dev.vars (the test has no internet for YouTube titles).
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

  let sfuPage = null;
  if (FAKE) {
    sfuPage = await browser.newPage();
    await sfuPage.addScriptTag({ path: path.join(__dirname, 'fake-sfu.js') });
  }

  async function person(name, { viewport = { width: 1440, height: 860 }, hash = '' } = {}) {
    const ctx = await browser.newContext({ viewport, permissions: ['microphone', 'camera'], baseURL: BASE, ignoreHTTPSErrors: true, serviceWorkers: 'block' });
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
    // Video thumbnails in the queue: a blank picture instead of the internet.
    await ctx.route('https://i.ytimg.com/**', (route) => route.fulfill({ contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64') }));
    await ctx.route('https://www.youtube.com/iframe_api', (route) => route.fulfill({ contentType: 'application/javascript', body: FAKE_YT }));
    const page = await ctx.newPage();
    page.on('dialog', (d) => d.accept());
    page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
    page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}] console`, m.text()); });
    await page.goto(`/${hash}`);
    await page.fill('#loginName', name);
    await page.click('#loginForm button[type=submit]');
    await waitFor(page, () => window.__majlis?.S.online);
    page.id = await page.evaluate(() => window.__majlis.S.me.id);
    page.ctx = ctx;
    return page;
  }
  const join = async (page, room) => {
    await page.evaluate((r) => document.querySelector(`[data-room="${r}"]`).click(), room);
    return waitFor(page, (r) => window.__majlis.S.room === r && !window.__majlis.S.joining && window.__majlis.S.members.some((m) => m.id === window.__majlis.S.me.id && m.room === r), room);
  };
  const toastHas = (page, text) => waitFor(page, (t) => [...document.querySelectorAll('.toast')].some((x) => x.textContent.includes(t)), text, 8000);

  const a = await person('هتان');
  const b = await person('نواف');
  // A fresh temporary room, so the chat starts empty on every run.
  await a.click('#newRoomBtn');
  await a.fill('#roomName', 'تجربة الوسائط');
  await a.click('#roomForm button[type=submit]');
  check(await waitFor(a, () => window.__majlis.S.room?.startsWith('t-') && !window.__majlis.S.joining), 'A made a fresh room');
  const ROOM = await a.evaluate(() => window.__majlis.S.room);
  check(await join(b, ROOM), 'B joined it');

  // ---------------------------------------------------------------------------
  // Voice messages
  check(await a.isVisible('#voiceBtn'), 'voice message button shows');
  await a.click('#voiceBtn');
  check(await waitFor(a, () => !document.querySelector('#recBar').hidden && document.querySelector('#chatForm').classList.contains('recording')), 'recording bar shows while recording');
  await sleep(1200);
  await a.click('#recCancel');
  check(await waitFor(a, () => document.querySelector('#recBar').hidden), 'cancel closes the recording bar');
  await sleep(500);
  check(await b.evaluate(() => !document.querySelector('#msgs .voice')), 'a cancelled recording is not sent');

  await a.click('#voiceBtn');
  await sleep(2600);
  check(/^0:0[23]$/.test(await a.textContent('#recTime')), 'timer counts while recording');
  await a.screenshot({ path: `${OUT}/m1-recording.png` });
  await a.click('#chatForm button[type=submit]');
  check(await waitFor(b, () => document.querySelector('#msgs .voice')), 'B gets the voice message');
  const v = await b.evaluate(async () => {
    const el = document.querySelector('#msgs .voice');
    const full = await fetch(`/api/img/${el.dataset.voice}`);
    const part = await fetch(`/api/img/${el.dataset.voice}`, { headers: { range: 'bytes=0-99' } });
    return {
      dur: Number(el.dataset.dur), bars: el.querySelectorAll('.voice-wave i').length,
      type: full.headers.get('content-type'), size: (await full.arrayBuffer()).byteLength,
      partStatus: part.status, partLen: (await part.arrayBuffer()).byteLength, range: part.headers.get('content-range'),
    };
  });
  console.log(`      voice: ${v.dur}s, ${v.type}, ${v.size} bytes`);
  check(v.dur >= 2 && v.dur <= 4, 'its length is right');
  check(/^audio\//.test(v.type) && v.size > 1000, 'the recording is stored as audio');
  check(v.bars === 40, 'it has a waveform');
  check(v.partStatus === 206 && v.partLen === 100 && v.range === `bytes 0-99/${v.size}`, 'audio can be fetched in pieces (needed by iPhone)');
  await b.click('#msgs .voice [data-voice-play]');
  check(await waitFor(b, () => document.querySelector('#msgs .voice.playing') && document.querySelectorAll('#msgs .voice-wave i.done').length > 0, null, 6000), 'B plays it and sees the progress');
  check(await waitFor(b, () => !document.querySelector('#msgs .voice.playing'), null, 8000), 'it stops at the end');
  check(await b.evaluate(() => document.querySelector('#msgs .voice-time').textContent) !== '0:00', 'shows its length again after playing');
  const upload = await b.evaluate(async () => {
    const r = await fetch(`/api/img?uid=${window.__majlis.S.me.id}&ch=room&kind=voice`, { method: 'POST', body: new Uint8Array(5000) });
    return r.status;
  });
  check(upload === 415, 'server refuses a "voice message" that is not audio');
  await b.screenshot({ path: `${OUT}/m2-voice.png` });

  // ---------------------------------------------------------------------------
  // Editing
  await a.fill('#chatInput', 'نلعب الساعه ٩');
  await a.press('#chatInput', 'Enter');
  const msgSel = '#msgs .msg:has-text("نلعب الساعه ٩")';
  await b.waitForSelector(msgSel);
  await b.click(`${msgSel} p`);
  check(await b.$(`${msgSel} [data-edit]`) === null, 'no edit button on other people\'s messages');
  await b.click(`${msgSel} [data-reply]`);
  await b.fill('#chatInput', 'تمام');
  await b.press('#chatInput', 'Enter');
  await a.waitForSelector('#msgs .quote');
  await a.click(`${msgSel} p`);
  await a.click(`${msgSel} [data-edit]`);
  check((await a.textContent('#replyName')) === 'تعديل رسالتك' && (await a.inputValue('#chatInput')) === 'نلعب الساعه ٩', 'edit puts the message back in the box');
  await a.fill('#chatInput', 'نلعب الساعة ١٠');
  await a.press('#chatInput', 'Enter');
  check(await waitFor(b, () => [...document.querySelectorAll('#msgs .msg p')].some((p) => p.textContent === 'نلعب الساعة ١٠')), 'B sees the new words');
  check(await waitFor(b, () => document.querySelector('#msgs .msg:has(.edited)')?.textContent.includes('نلعب الساعة ١٠')), 'marked as edited');
  check(await waitFor(b, () => document.querySelector('#msgs .quote')?.textContent.includes('نلعب الساعة ١٠')), 'replies quoting it show the new words');
  check(await a.isHidden('#replyBar') && (await a.inputValue('#chatInput')) === '', 'edit bar closes after saving');
  // Up arrow edits the last one; Escape cancels.
  await a.click('#chatInput');
  await a.press('#chatInput', 'ArrowUp');
  check((await a.inputValue('#chatInput')) === 'نلعب الساعة ١٠', 'up arrow edits my last message');
  await a.press('#chatInput', 'Escape');
  check(await a.isHidden('#replyBar') && (await a.inputValue('#chatInput')) === '', 'Escape cancels editing');
  // Someone else's message can't be edited, even by asking the server directly.
  const theirId = await b.evaluate(() => window.__majlis.S.chat.find((m) => m.text === 'نلعب الساعة ١٠').id);
  await b.evaluate((id) => window.__majlis.send({ t: 'chat-edit', ch: 'room', id, text: 'مخترق' }), theirId);
  await sleep(600);
  check(await a.evaluate(() => !document.querySelector('#msgs').textContent.includes('مخترق')), 'server refuses editing someone else\'s message');
  await b.screenshot({ path: `${OUT}/m3-edited.png` });

  // ---------------------------------------------------------------------------
  // YouTube queue
  const addVideo = async (page, url) => {
    await page.click('#watchBtn');
    await page.fill('#watchUrl', url);
    await page.click('#watchForm button[type=submit]');
  };
  const vid = (page) => page.evaluate(() => window.__yt?.vid || null);
  const queueIds = (page) => page.evaluate(() => (window.__majlis.S.room && document.querySelector('.watch-card')) ? [...document.querySelectorAll('.yq-item img')].map((i) => i.src.split('/vi/')[1].split('/')[0]) : null);
  const playingVid = (page, id) => waitFor(page, (x) => window.__yt?.vid === x && window.__yt.state === 1, id);
  await addVideo(a, 'https://youtu.be/aaaaaaaaaa1');
  check(await playingVid(a, 'aaaaaaaaaa1') && await playingVid(b, 'aaaaaaaaaa1'), 'first video plays right away');
  await b.click('#watchBtn');
  check((await b.textContent('#watchSubmit')) === 'أضفه للقائمة', 'while one plays, the dialog offers to add to the queue');
  await b.fill('#watchUrl', 'https://www.youtube.com/watch?v=bbbbbbbbbb2');
  await b.click('#watchForm button[type=submit]');
  await addVideo(b, 'https://youtu.be/cccccccccc3');
  check(await waitFor(a, () => document.querySelectorAll('.yq-item').length === 2), 'A sees 2 videos waiting');
  check(JSON.stringify(await queueIds(a)) === '["bbbbbbbbbb2","cccccccccc3"]', 'in the order they were added');
  check((await a.textContent('.yq-item small')).includes('نواف'), 'shows who added each');
  check(await vid(a) === 'aaaaaaaaaa1', 'adding doesn\'t interrupt the current video');
  await a.screenshot({ path: `${OUT}/m4-queue.png` });
  await a.click('.watch-card [data-yt="next"]');
  check(await playingVid(a, 'bbbbbbbbbb2') && await playingVid(b, 'bbbbbbbbbb2'), 'next skips to the 2nd video for everyone');
  // The video ends for both: the room moves on once, not twice.
  await Promise.all([a, b].map((p) => p.evaluate(() => window.__yt._set(0))));
  check(await playingVid(a, 'cccccccccc3') && await playingVid(b, 'cccccccccc3'), 'when a video ends the next one starts');
  await sleep(800);
  check(await vid(a) === 'cccccccccc3' && !(await a.isVisible('.yt-queue')), 'only one video skipped, queue now empty');
  await addVideo(a, 'https://youtu.be/dddddddddd4');
  await addVideo(a, 'https://youtu.be/eeeeeeeeee5');
  await addVideo(a, 'https://youtu.be/ffffffffff6');
  check(await waitFor(b, () => document.querySelectorAll('.yq-item').length === 3), 'three more waiting');
  await b.click('.yq-item:has(img[src*="eeeeeeeeee5"]) [data-yq-del]');
  check(await waitFor(a, () => document.querySelectorAll('.yq-item').length === 2 && !document.querySelector('.yq-item img[src*="eeeeeeeeee5"]')), 'removing one takes it off the list for everyone');
  await b.click('.yq-item:has(img[src*="ffffffffff6"]) [data-yq-now]');
  check(await playingVid(a, 'ffffffffff6'), '"play now" jumps to it');
  check(JSON.stringify(await queueIds(a)) === '["dddddddddd4"]', 'and the rest stay waiting');
  // A video that can't play anywhere is skipped.
  await a.evaluate(() => window.__yt.opts.events.onError({ data: 150 }));
  check(await a.isVisible('.yt-error'), 'a video that can\'t play shows a message');
  check(await playingVid(a, 'dddddddddd4') && await playingVid(b, 'dddddddddd4'), 'and the room moves on to the next one');
  check(await a.isHidden('.yt-error'), 'the message goes away with the new video');
  await a.click('.watch-card [data-yt="stop"]');
  check(await waitFor(b, () => !document.querySelector('.watch-card')), 'stop closes it');

  // ---------------------------------------------------------------------------
  // Cameras
  check(await a.isVisible('#camBtn'), 'camera button shows');
  await a.click('#camBtn');
  check(await waitFor(a, () => window.__majlis.S.camTrack && document.querySelector('.tile.self.has-cam video')?.videoWidth > 0), 'A sees their own camera on their tile');
  check(await a.evaluate(() => document.querySelector('.tile.self video').classList.contains('mirror')), 'own camera is mirrored like a mirror');
  check(await a.evaluate(() => /a=simulcast:send f;h;q/.test(window.__majlis.S.pub.pc.localDescription.sdp)), 'camera is sent in 3 sizes');
  const aId = await a.evaluate(() => window.__majlis.S.me.id);
  check(await waitFor(b, (id) => document.querySelector(`.tile[data-uid="${id}"].has-cam video`)?.videoWidth > 0, aId), 'B sees A\'s camera');
  if (FAKE) {
    const asked = await sfuPage.evaluate(() => window.fakeSfu.requests.some((r) => r.body?.tracks?.some((t) => t.trackName?.startsWith('cam-') && t.simulcast?.preferredRid === 'h')));
    check(asked, 'viewers ask for the half-size camera (light on data)');
  }
  // The video keeps playing through redraws (no flicker).
  await b.evaluate((id) => { window.__camEl = document.querySelector(`.tile[data-uid="${id}"] video`); }, aId);
  await a.evaluate(() => window.__majlis.send({ t: 'status', text: 'كاميرا شغالة' }));
  await b.click('#micBtn');
  await sleep(700);
  check(await b.evaluate((id) => document.querySelector(`.tile[data-uid="${id}"] video`) === window.__camEl && !window.__camEl.paused, aId), 'camera video survives redraws without restarting');
  check(await b.evaluate((id) => document.querySelector(`.tile[data-uid="${id}"]`).textContent.includes('كاميرا شغالة'), aId), 'name and status still update on a camera tile');
  await b.click('#micBtn');
  await b.screenshot({ path: `${OUT}/m5-camera.png` });
  // Phone
  const p = await person('جود', { viewport: { width: 390, height: 844 } });
  check(await join(p, ROOM), 'phone joined');
  check(await waitFor(p, (id) => document.querySelector(`.tile[data-uid="${id}"].has-cam video`)?.videoWidth > 0, aId), 'phone sees the camera');
  await p.click('#camBtn');
  check(await waitFor(a, () => document.querySelectorAll('.tile.has-cam video').length === 2), 'phone can turn its camera on too');
  await sleep(500);
  await p.screenshot({ path: `${OUT}/m6-phone-camera.png` });
  await a.click('#camBtn');
  check(await waitFor(b, (id) => !document.querySelector(`.tile[data-uid="${id}"].has-cam`), aId), 'turning the camera off goes back to the picture letter');
  check(await waitFor(b, (id) => [...window.__majlis.S.pulled.values()].some((x) => x.uid === id && x.kind === 'mic' && x.mid), aId), 'A\'s voice still comes through after the camera is off');
  await p.click('#camBtn');
  await sleep(300);

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  await browser.close();
  process.exit(failures ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
