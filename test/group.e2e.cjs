// The group link: Saud turns it on, someone opens it, picks their name and is in with their own account.
// node test/group.e2e.cjs http://127.0.0.1:8787
const { chromium } = require('playwright');
const assert = require('node:assert');
const { makeLinks } = require('./accounts.cjs');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const SHOTS = process.env.SHOTS;

// Saud's account over a socket: sends one account op, resolves with the group code that comes back.
async function groupOp(op) {
  const links = await makeLinks(BASE, ['سعود']);
  const token = links['سعود'].split('/in/')[1];
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws?token=${token}`);
  return new Promise((resolve, reject) => {
    let sent = false;
    ws.onerror = reject;
    ws.onmessage = (e) => {
      if (e.data === 'pong') return;
      const m = JSON.parse(e.data);
      if (m.t === 'welcome' && !sent) { sent = true; ws.send(JSON.stringify({ t: 'acct', op })); return; }
      if (m.t === 'accounts' && sent) { ws.close(); resolve(m.group); }
    };
  });
}

(async () => {
  const links = await makeLinks(BASE, ['فهد', 'نايف']);
  const code = await groupOp('group-new');
  assert.match(code, /^[a-z0-9]{5}(-[a-z0-9]{5}){2}$/);

  // Wrong code: refused; right code: everyone but Saud.
  const bad = await fetch(`${BASE}/api/group`, { method: 'POST', body: JSON.stringify({ code: 'aaaaa-aaaaa-aaaaa' }) });
  assert.equal(bad.status, 403);
  const ok = await (await fetch(`${BASE}/api/group`, { method: 'POST', body: JSON.stringify({ code }) })).json();
  const names = ok.people.map((p) => p.name);
  assert(names.includes('فهد') && names.includes('نايف'), names.join());
  assert(!names.includes('سعود'), 'owner must not be on the group link');

  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 420, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 })).newPage();
  await page.goto(`${BASE}/${encodeURIComponent('شلة')}/${code}`);
  await page.waitForSelector('#group:not([hidden]) .gp');
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/group-list.png` });
  await page.click('.gp:has-text("نايف")');
  await page.waitForSelector('#groupAsk:not([hidden])');
  assert.match(await page.textContent('#groupText'), /أنت نايف؟/);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/group-ask.png` });
  await page.click('#groupNo');
  assert(await page.isVisible('#groupList'));
  await page.click('.gp:has-text("فهد")');
  await page.click('#groupYes');
  await page.waitForFunction(() => window.__majlis?.S.online && window.__majlis.S.me.name === 'فهد', null, { timeout: 15000 });
  assert.equal(new URL(page.url()).pathname, '/');
  const fahadToken = links['فهد'].split('/in/')[1];
  assert.equal(await page.evaluate(() => window.__majlis.S.token), fahadToken);

  // A new group link: the old one stops working.
  const code2 = await groupOp('group-new');
  assert.notEqual(code2, code);
  assert.equal((await fetch(`${BASE}/api/group`, { method: 'POST', body: JSON.stringify({ code }) })).status, 403);
  // Turned off: refused; someone already in who opens the old link just goes in.
  assert.equal(await groupOp('group-off'), null);
  assert.equal((await fetch(`${BASE}/api/group`, { method: 'POST', body: JSON.stringify({ code: code2 }) })).status, 403);
  await page.goto(`${BASE}/all/${code2}`);
  await page.waitForFunction(() => window.__majlis?.S.online && window.__majlis.S.me.name === 'فهد', null, { timeout: 15000 });

  // A fresh device with a dead group link sees the locked page.
  const page2 = await (await browser.newContext()).newPage();
  await page2.goto(`${BASE}/all/${code2}`);
  await page2.waitForSelector('#login:not([hidden])');
  assert.match(await page2.textContent('#lockedText'), /رابط الشلة/);

  await browser.close();
  console.log('group link: all good');
})().catch((e) => { console.error(e); process.exit(1); });
