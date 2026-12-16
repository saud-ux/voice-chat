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
  check(await c.evaluate(() => document.querySelector('#msgs .msg:last-child .msg-file small')?.textContent === '250 KB'), 'the size shows');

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
  check((await up(`dm:${cid}`, 10_000_001)).status === 413, 'files over 10 MB are refused');
  await new Promise((r) => setTimeout(r, 1100));
  check((await up(`dm:${cid}`, 9_000_000)).ok, 'a 9 MB file goes up');

  // Deleting the message deletes the file.
  await b.hover('#msgs .msg:last-child');
  await b.click('#msgs .msg:last-child [data-del]');
  check(await waitFor(c, (h) => !document.querySelector(`#msgs .msg-file[href="${h}"]`), href), 'deleting the message removes it for C');
  check((await fetch(`${BASE}${href}`)).status === 404, 'and the stored file is gone');

  await browser.close();
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
