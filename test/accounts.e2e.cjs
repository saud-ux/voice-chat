// End-to-end test of accounts: the locked site, Saud making a friend's card (with a profile picture
// and a banner), the friend opening their private link and seeing the card, and "new link" sending them out.
// Usage: node test/accounts.e2e.cjs [baseUrl]   (the server needs ADMIN_KEY, see .dev.vars)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { ADMIN_KEY } = require('./accounts.cjs');

const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const shot = (p, n) => p.screenshot({ path: `${OUT}/acc-${n}.png` });
let failures = 0;
const ok = (c, msg) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${msg}`); if (!c) failures++; };

// A picture made in the page (a face, or a sunset for the banner) to upload.
async function picture(page, kind) {
  const b64 = await page.evaluate((k) => {
    const c = document.createElement('canvas');
    c.width = k === 'photo' ? 600 : 1500;
    c.height = k === 'photo' ? 600 : 500;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 0, c.height);
    g.addColorStop(0, k === 'photo' ? '#7fc8ff' : '#3a2a7a');
    g.addColorStop(1, k === 'photo' ? '#bfe3ff' : '#ffd27a');
    x.fillStyle = g;
    x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = k === 'photo' ? '#c98b5e' : '#fff3c4';
    x.beginPath();
    x.arc(c.width / 2, c.height / 2, c.height / 4, 0, 7);
    x.fill();
    return c.toDataURL('image/png').split(',')[1];
  }, kind);
  return { name: `${kind}.png`, mimeType: 'image/png', buffer: Buffer.from(b64, 'base64') };
}

(async () => {
  const b = await chromium.launch();
  const errs = [];
  const mk = async () => {
    const ctx = await b.newContext({ viewport: { width: 1360, height: 820 }, serviceWorkers: 'block' });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errs.push(e.message));
    p.on('dialog', (d) => d.accept());
    return p;
  };

  // 1. No link
  const x = await mk();
  await x.goto(BASE + '/');
  await x.waitForSelector('#login:not([hidden])');
  await x.waitForTimeout(600);
  await shot(x, '1-locked');
  ok(await x.isHidden('#app'), 'locked without link');
  const sfu = await x.evaluate(() => fetch('/api/sfu/sessions/new', { method: 'POST' }).then((r) => r.status));
  ok(sfu === 403, 'voice api refused without account');
  const bad = await (await x.context().newPage());
  await bad.goto(BASE + '/دخول/aaaaa-bbbbb');
  await bad.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  ok(true, 'bad link → locked');

  // 2. Saud
  const s = await mk();
  await s.goto(`${BASE}/#admin=${ADMIN_KEY}`);
  await s.waitForSelector('#app:not([hidden])');
  await s.waitForSelector('#adminBtn:not([hidden])');
  ok(true, 'owner gets in with key, crown button shows');
  await s.click('#adminBtn');
  await s.waitForSelector('#adminDlg[open]');
  await s.waitForTimeout(400);
  await shot(s, '2-admin-first');
  await s.click('#admAdd');
  await s.fill('#fName', 'فهد');
  await s.fill('#fNick', 'المتأخر الرسمي');
  await s.fill('#fRole', 'يقول «دقيقة» ويجي بعد ساعة');
  await s.fill('#fQuote', '«دقيقة وجاي»');
  for (const g of ['روكيت ليق', 'ماينكرافت']) { await s.fill('#fGameNew', g); await s.press('#fGameNew', 'Enter'); }
  for (const [n, v] of [['😴 سهران', 0], ['☕ قهوجي', 3], ['⏰ متأخر', 1]]) {
    await s.click('#addStat');
    const i = await s.locator('[data-stat-name]').count() - 1;
    await s.fill(`[data-stat-name="${i}"]`, n);
    await s.click(`[data-stat-color="${i}"][data-k="${v}"]`);
  }
  // photo
  let fc = s.waitForEvent('filechooser');
  await s.click('#upPhotoPick');
  await (await fc).setFiles(await picture(s, 'photo'));
  await s.waitForSelector('#cropDlg[open]');
  await s.locator('#cropZoom').fill('140');
  await s.waitForTimeout(300);
  await shot(s, '3-crop');
  await s.click('#cropOk');
  await s.waitForSelector('#upPhoto.has-photo');
  fc = s.waitForEvent('filechooser');
  await s.click('#upBannerPick');
  await (await fc).setFiles(await picture(s, 'banner'));
  await s.waitForSelector('#cropDlg[open]');
  await s.waitForTimeout(300);
  await shot(s, '3b-crop-banner');
  await s.click('#cropOk');
  await s.waitForSelector('#upBanner[style]');
  await s.click('#admSave');
  await s.waitForSelector('#admLink:not([hidden])');
  await s.waitForTimeout(800);
  await shot(s, '4-admin-saved');
  const link = await s.getAttribute('#admLinkUrl', 'data-url');
  ok(/\/دخول\/[a-z0-9]{5}-[a-z0-9]{5}$/.test(decodeURI(link)), 'Fahad gets a private link');
  ok((await s.textContent('#admSeen')).includes('ما فتحه'), 'not opened yet');

  // 3. Fahad opens his link
  const f = await mk();
  await f.goto(link);
  await f.waitForSelector('#reveal:not([hidden])');
  await f.waitForTimeout(1500);
  await shot(f, '5-reveal');
  ok(new URL(f.url()).pathname === '/', 'the link is hidden from the address bar');
  await f.click('#revealGo');
  await f.waitForSelector('#reveal', { state: 'hidden' });
  ok((await f.textContent('#meName')) === 'فهد', 'name from card');
  ok(await f.isHidden('#adminBtn'), 'no crown for Fahad');
  await s.waitForFunction(() => document.getElementById('admSeen').textContent.includes('فتحه'));
  ok(true, 'Saud sees he opened it');
  // Fahad cannot do admin things
  await f.evaluate(() => window.__majlis.send({ t: 'acct', op: 'save', card: { name: 'هاكر' } }));
  await f.waitForTimeout(500);
  ok(!(await s.textContent('#admRows')).includes('هاكر'), 'non-owner cannot make accounts');
  // Fahad reload: no reveal again
  await f.reload();
  await f.waitForSelector('#app:not([hidden])');
  await f.waitForTimeout(1000);
  ok(await f.isHidden('#reveal'), 'reveal only once');
  // His picture shows in the app; tapping him shows his card.
  await s.click('#adminClose');
  ok(await f.isVisible('#meAvatar.has-photo'), 'his own picture shows next to his name');
  const person = s.locator('[data-person]').filter({ hasText: 'فهد' }).first();
  if (await person.count()) {
    await person.click();
    await s.waitForSelector('#popover:not([hidden])');
    await s.waitForTimeout(400);
    await shot(s, '7-popover');
    ok(await s.isVisible('#popCard .pc'), 'card in popover');
  } else ok(false, 'fahad not listed for saud');

  // 4. Relink kicks Fahad
  await s.keyboard.press('Escape');
  await s.click('#adminBtn');
  await s.locator('.adm-row.on').click();
  await s.click('#admRelink');
  await f.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  await shot(f, '8-relinked');
  ok(true, 'old link stops working');
  const link2 = await s.getAttribute('#admLinkUrl', 'data-url');
  ok(link2 !== link, 'new link differs');

  ok(errs.length === 0, `no page errors ${errs.join(' | ')}`);
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  await b.close();
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
