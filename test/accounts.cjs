// The site only lets in people Saud made an account for. Tests make them the same way:
// the owner key (ADMIN_KEY) gives Saud's account, which creates one account per name and hands back its private link.
// Make every link before opening pages: this opens Saud's account briefly, which would replace an open Saud tab.

const ADMIN_KEY = process.env.ADMIN_KEY || 'local-test-admin-key';

async function ownerToken(base) {
  const res = await fetch(`${base}/api/owner`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: ADMIN_KEY, name: 'سعود' }),
  });
  if (!res.ok) throw new Error(`owner login ${res.status} (is ADMIN_KEY set on the server?)`);
  return (await res.json()).token;
}

// names → { name: link }. The owner's own link is under "سعود".
async function makeLinks(base, names) {
  const token = await ownerToken(base);
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?token=${token}`);
  let accounts = [];
  const waiting = [];
  let welcomed;
  const welcome = new Promise((resolve) => { welcomed = resolve; });
  ws.onmessage = (e) => {
    if (e.data === 'pong') return;
    const m = JSON.parse(e.data);
    if (m.accounts) accounts = m.accounts;
    if (m.t === 'welcome') welcomed();
    if (m.t === 'acct-saved') waiting.shift()?.(m.id);
  };
  ws.onerror = (e) => { throw new Error(`owner connection failed: ${e.message}`); };
  await welcome;
  const out = {};
  for (const name of names) {
    let acc = accounts.find((a) => a.name === name);
    if (!acc) {
      const id = await new Promise((resolve) => {
        waiting.push(resolve);
        ws.send(JSON.stringify({ t: 'acct', op: 'save', card: { name } }));
      });
      acc = accounts.find((a) => a.id === id);
    }
    out[name] = `${base}/in/${acc.token}`;
  }
  ws.close();
  await new Promise((r) => setTimeout(r, 300));
  return out;
}

// Open the private link and get past the first-time card.
async function enter(page, link) {
  await page.goto(link);
  await page.waitForFunction(() => window.__majlis?.S.online && window.__majlis.S.cards.size > 0, null, { timeout: 15000 });
  if (await page.isVisible('#reveal')) await page.click('#revealGo');
}

module.exports = { makeLinks, enter, ADMIN_KEY };
