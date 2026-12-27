// End-to-end test of sending files in private messages.
// Usage: node test/files.e2e.cjs [baseUrl]
// Run it with a UTF-8 locale (LANG=C.UTF-8), or Chromium saves the Arabic file name as "download".
// The server needs ADMIN_KEY (default here: local-test-admin-key, or set ADMIN_KEY).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { makeLinks, enter } = require('./accounts.cjs');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
const check = (ok, label) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`); if (!ok) failures++; };
async function waitFor(page, fn, arg, timeout = 15000) {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 200 }); return true; } catch { return false; }
}

(async () => {
  const browser = await chromium.launch();
  const links = await makeLinks(BASE, ['سعود', 'خالد', 'فهد']);
  const person = async (name) => {
    const page = await (await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 800 } })).newPage();
    page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
    page.on('dialog', (d) => d.accept());
    await enter(page, links[name]);
    return page;
  };
  const b = await person('خالد');
  const c = await person('فهد');
  const [bid, cid] = await Promise.all([b, c].map((p) => p.evaluate(() => window.__majlis.S.me.id)));

  // Room chat: pictures only.
  await b.click('.room[data-room="talk"] .room-top').catch(() => {});
  check(await b.getAttribute('#imgInput', 'accept') === 'image/*', 'room chat: the attach button takes pictures only');

  // Open a private conversation B → C.
  await b.click('[data-dm-new]');
  await b.click(`#dmPeople [data-dm-peer="${cid}"]`);
  check(await waitFor(b, (id) => window.__majlis.S.conv === `dm:${id}` && !document.querySelector('#chatInput').disabled, cid), 'B opened a conversation with C');
  check(await b.getAttribute('#imgInput', 'accept') === '', 'private chat: the attach button takes any file');
  check((await b.getAttribute('#attachBtn', 'title')) === 'أرسل ملف أو صورة', 'private chat: the button says files too');

  // Send a PDF-ish file with an Arabic name and some words.
  const body = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(250_000, 7)]);
  await b.fill('#chatInput', 'هذا الملف');
  await b.setInputFiles('#imgInput', { name: 'تقرير الشلة.pdf', mimeType: 'application/pdf', buffer: body });
  check(await waitFor(b, () => document.querySelector('#msgs .msg:last-child .msg-file b')?.textContent === 'تقرير الشلة.pdf'), 'B sees the file in the conversation');
  check(await b.evaluate(() => document.querySelector('#msgs .msg:last-child p')?.textContent === 'هذا الملف'), 'the words go with the file');

  // C sees it.
  await c.click(`.conv[data-conv="dm:${bid}"]`);
  check(await waitFor(c, () => document.querySelector('#msgs .msg:last-child .msg-file b')?.textContent === 'تقرير الشلة.pdf'), 'C sees the file');
  check(await c.evaluate(() => document.querySelector('#msgs .msg:last-child .msg-file small')?.textContent.startsWith('250 KB')), 'the size shows');

  // Download: same bytes, the sent name, and it never opens inside the site.
  const href = await c.getAttribute('#msgs .msg:last-child .msg-file', 'href');
  const res = await fetch(`${BASE}${href}`);
  const got = Buffer.from(await res.arrayBuffer());
  check(res.ok && got.equals(body), 'download gives back the same bytes');
  check(res.headers.get('content-type') === 'application/octet-stream', 'served as a plain download type');
  check(/^attachment;/.test(res.headers.get('content-disposition') || '') && (res.headers.get('content-disposition') || '').includes(encodeURIComponent('تقرير الشلة.pdf')), 'served as an attachment with its name');
  const [dl] = await Promise.all([c.waitForEvent('download'), c.click('#msgs .msg:last-child .msg-file')]);
  check(dl.suggestedFilename() === 'تقرير الشلة.pdf', 'clicking it downloads under the same name');
  await c.screenshot({ path: `${OUT}/files-dm.png` });

  // Upload rules on the server.
  const token = await b.evaluate(() => window.__majlis.S.token);
  const up = (ch, size, kind = 'file') => fetch(`${BASE}/api/img?${new URLSearchParams({ ch, kind, name: 'x.zip' })}`, {
    method: 'POST', headers: { 'x-majlis-token': token, 'content-type': 'application/zip' }, body: Buffer.alloc(size, 1),
  });
  await new Promise((r) => setTimeout(r, 1100));
  check((await up('room', 1000)).status === 403, 'files can\'t be sent in a room chat');
  await new Promise((r) => setTimeout(r, 1100));
  check((await up(`dm:${cid}`, 10_000_001)).status === 413, 'the old way (no file bucket) stops at 10 MB');
  await new Promise((r) => setTimeout(r, 1100));
  check((await up(`dm:${cid}`, 9_000_000)).ok, 'a 9 MB file goes up');

  // Deleting the message deletes the file.
  await b.hover('#msgs .msg:last-child');
  await b.click('#msgs .msg:last-child [data-del]');
  check(await waitFor(c, (h) => !document.querySelector(`#msgs .msg-file[href="${h}"]`), href), 'deleting the message removes it for C');
  check((await fetch(`${BASE}${href}`)).status === 404, 'and the stored file is gone');

  // Big files: up in 20 MB pieces straight to the file bucket (45 MB → 3 pieces), with a progress bar.
  const big = Buffer.alloc(45 * 1024 * 1024);
  for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i); // not all the same bytes
  await new Promise((r) => setTimeout(r, 1100));
  await b.setInputFiles('#imgInput', { name: 'ملفات كبيرة.zip', mimeType: 'application/zip', buffer: big });
  check(await waitFor(b, () => document.querySelector('.toast.upload .up-bar')), 'a progress bar shows while it goes up');
  check(await waitFor(b, () => /\/ 47\.2 MB$/.test(document.querySelector('.toast.upload .up-bytes')?.textContent || '')), 'a counter shows how much went up out of the whole size');
  await b.locator('.toast.upload').screenshot({ path: `${OUT}/files-upload.png` }).catch(() => {});
  check(await waitFor(c, () => document.querySelector('#msgs .msg:last-child .msg-file b')?.textContent === 'ملفات كبيرة.zip', null, 60000), 'C gets the 45 MB file');
  check(await c.evaluate(() => /47\.2 MB/.test(document.querySelector('#msgs .msg:last-child .msg-file small')?.textContent) && /ينحذف بعد ٧ أيام/.test(document.querySelector('#msgs .msg:last-child .msg-file small')?.textContent)), 'it shows its size and that it stays 7 days');
  check(await b.evaluate(() => !document.querySelector('.toast.upload')), 'the progress bar goes away when it is sent');
  const bigHref = await c.getAttribute('#msgs .msg:last-child .msg-file', 'href');
  const bigRes = await fetch(`${BASE}${bigHref}`);
  const bigGot = Buffer.from(await bigRes.arrayBuffer());
  check(bigRes.ok && bigGot.equals(big), 'downloading it gives back the same 45 MB');
  check((bigRes.headers.get('content-disposition') || '').includes(encodeURIComponent('ملفات كبيرة.zip')) && bigRes.headers.get('content-type') === 'application/octet-stream', 'it downloads under its name, never opens in the site');
  const ranged = await fetch(`${BASE}${bigHref}`, { headers: { range: 'bytes=1000-1999' } });
  const rangedGot = Buffer.from(await ranged.arrayBuffer());
  check(ranged.status === 206 && rangedGot.equals(big.subarray(1000, 2000)) && ranged.headers.get('content-range') === `bytes 1000-1999/${big.length}`, 'a broken download can pick up where it stopped (byte ranges)');
  const tail = await fetch(`${BASE}${bigHref}`, { headers: { range: 'bytes=-500' } });
  check(tail.status === 206 && Buffer.from(await tail.arrayBuffer()).equals(big.subarray(big.length - 500)), 'and from the end');
  check((await fetch(`${BASE}${bigHref}`, { headers: { range: `bytes=${big.length}-` } })).status === 416, 'a range past the end says so');

  // Cancel halfway.
  await new Promise((r) => setTimeout(r, 1100));
  const before = await c.evaluate(() => document.querySelectorAll('#msgs .msg').length);
  await b.route('**/api/file/*/part/*', async (route) => { await new Promise((r) => setTimeout(r, 1500)); route.continue(); });
  await b.setInputFiles('#imgInput', { name: 'ألغيه.zip', mimeType: 'application/zip', buffer: big });
  check(await waitFor(b, () => document.querySelector('.toast.upload button')), 'the cancel button shows');
  check(await waitFor(b, () => /MB\/s/.test(document.querySelector('.toast.upload .up-speed')?.textContent || '') && /باقي/.test(document.querySelector('.toast.upload .up-left')?.textContent || ''), null, 20000), 'it shows the speed and the time left');
  await b.locator('.toast.upload').screenshot({ path: `${OUT}/files-upload-speed.png` }).catch(() => {});
  await b.click('.toast.upload button');
  check(await waitFor(b, () => [...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('ألغيت إرسال الملف'))), 'cancelling says so');
  await new Promise((r) => setTimeout(r, 2500));
  check(await c.evaluate((n) => document.querySelectorAll('#msgs .msg').length === n, before), 'a cancelled file never reaches C');
  await b.unroute('**/api/file/*/part/*');

  // Server rules for big files.
  const start = (ch, size, tok = token) => fetch(`${BASE}/api/file/start?${new URLSearchParams({ ch, size: String(size), name: 'x.zip' })}`, { method: 'POST', headers: { 'x-majlis-token': tok } });
  await new Promise((r) => setTimeout(r, 1100));
  check((await start('room', 1000)).status === 403, 'big files can\'t go in a room chat either');
  await new Promise((r) => setTimeout(r, 1100));
  check((await start(`dm:${cid}`, 2_000_000_001)).status === 413, 'over 2 GB is refused');
  await new Promise((r) => setTimeout(r, 1100));
  const job = await (await start(`dm:${cid}`, 30 * 1024 * 1024)).json();
  check(job.parts === 2 && job.partSize === 20 * 1024 * 1024, 'a 30 MB file is 2 pieces of 20 MB');
  const put = (n, size, tok = token) => fetch(`${BASE}/api/file/${job.id}/part/${n}`, { method: 'PUT', headers: { 'x-majlis-token': tok }, body: Buffer.alloc(size, 2) });
  check((await put(1, 1000)).status === 400, 'a piece of the wrong size is refused');
  check((await put(3, 1000)).status === 400, 'a piece past the end is refused');
  const cToken = await c.evaluate(() => window.__majlis.S.token);
  check((await put(2, 10 * 1024 * 1024, cToken)).status === 403, 'nobody else can add pieces to your upload');
  const p2 = await put(2, 10 * 1024 * 1024);
  check(p2.ok, 'the last piece can be shorter');
  const done = await fetch(`${BASE}/api/file/${job.id}/done`, { method: 'POST', headers: { 'x-majlis-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ parts: [await p2.json()] }) });
  check(done.status === 400, 'it can\'t be finished with a piece missing');
  await b.evaluate(([ch, id]) => window.__majlis.send({ t: 'chat', ch, file: { id } }), [`dm:${cid}`, job.id]);
  await new Promise((r) => setTimeout(r, 1000));
  check(await c.evaluate((n) => document.querySelectorAll('#msgs .msg').length === n, before), 'an unfinished file can\'t be sent');
  await fetch(`${BASE}/api/file/${job.id}/abort`, { method: 'POST', headers: { 'x-majlis-token': token } });

  // Deleting the big file's message deletes it from the bucket.
  await b.hover(`#msgs .msg-file[href="${bigHref}"]`);
  await b.click(`.msg:has(.msg-file[href="${bigHref}"]) [data-del]`);
  check(await waitFor(c, (h) => !document.querySelector(`#msgs .msg-file[href="${h}"]`), bigHref), 'deleting the big file\'s message removes it for C');
  check((await fetch(`${BASE}${bigHref}`)).status === 404, 'and it is gone from the bucket');

  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
