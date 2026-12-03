// Phone page transitions between the three tabs (rooms, call, chat), plus extras:
// swipe between tabs, a pill that slides under the tabs, a bouncing tab icon, and the page's parts arriving in turn.
// The site uses the slide (mode 1). localStorage 'majlis:tabfx' { mode: 0-7, extras: [8, 9, 10, 11] } overrides it, for trying the others.
const ORDER = ['rooms', 'call', 'chat'];
const PANEL = { rooms: '.side', call: '.main', chat: '.chat' };
const EASE = 'cubic-bezier(.3, 1, .4, 1)';
const phone = () => matchMedia('(max-width: 900px)').matches;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function tabFx() {
  try { const v = JSON.parse(localStorage.getItem('majlis:tabfx') || 'null'); if (v) return { mode: +v.mode || 0, extras: new Set(v.extras || []) }; } catch {}
  return { mode: 1, extras: new Set() }; // chosen: slide
}

let running = [];

// Frames for the page leaving (a) and the page arriving (b). dir 1 = moving to a tab further left (RTL).
function frames(mode, dir, W) {
  const oa = dir > 0 ? '0% 50%' : '100% 50%', ob = dir > 0 ? '100% 50%' : '0% 50%';
  return {
    1: [[{ transform: 'none' }, { transform: `translateX(${dir * W}px)` }], [{ transform: `translateX(${-dir * W}px)` }, { transform: 'none' }]],
    2: [[{ opacity: 1 }, { opacity: 0 }], [{ opacity: 0 }, { opacity: 1 }]],
    3: [[{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(1.06)' }], [{ opacity: 0, transform: 'scale(.86)' }, { opacity: 1, transform: 'none' }]],
    4: [[{ opacity: 1 }, { opacity: 0 }], [{ transform: 'translateY(60px)', opacity: 0 }, { transform: 'none', opacity: 1 }]],
    5: [[{ transform: 'none', filter: 'brightness(1)' }, { transform: `translateX(${dir * W * 0.3}px)`, filter: 'brightness(.5)' }], [{ transform: `translateX(${-dir * W}px)`, boxShadow: '0 0 30px #0009' }, { transform: 'none', boxShadow: '0 0 30px #0000' }]],
    6: [[{ transform: 'none', transformOrigin: oa }, { transform: `translateX(${dir * W}px) rotateY(${-dir * 90}deg)`, transformOrigin: oa }], [{ transform: `translateX(${-dir * W}px) rotateY(${dir * 90}deg)`, transformOrigin: ob }, { transform: 'none', transformOrigin: ob }]],
    7: [[{ opacity: 1, filter: 'blur(0)' }, { opacity: 0, filter: 'blur(10px)' }], [{ opacity: 0, filter: 'blur(10px)' }, { opacity: 1, filter: 'blur(0)' }]],
  }[mode];
}

export function placePill(app, tab) {
  const nav = app.querySelector('.tabs');
  nav.classList.toggle('pill-on', tabFx().extras.has(9));
  let pill = nav.querySelector('.tab-pill');
  if (!pill) { pill = document.createElement('span'); pill.className = 'tab-pill'; nav.prepend(pill); }
  pill.style.setProperty('--i', ORDER.indexOf(tab));
}

// Called by setTab after data-tab changed from `from` to `to`.
export function animateTab(app, from, to) {
  placePill(app, to);
  if (!from || from === to || !phone() || calm()) return;
  const fx = tabFx();
  if (fx.extras.has(10)) {
    const ic = app.querySelector(`.tabs [data-tab="${to}"] svg`);
    ic?.animate([{ transform: 'scale(.6)' }, { transform: 'none' }], { duration: 450, easing: 'cubic-bezier(.3, 1.8, .5, 1)' });
  }
  const a = app.querySelector(`:scope > ${PANEL[from]}`), b = app.querySelector(`:scope > ${PANEL[to]}`);
  running.forEach((x) => x.finish());
  running = [];
  const dir = ORDER.indexOf(to) > ORDER.indexOf(from) ? 1 : -1;
  if (fx.mode && frames(fx.mode, dir, 1)) {
    const K = frames(fx.mode, dir, b.offsetWidth + 16);
    a.classList.add('tab-out');
    const ea = a.animate(K[0], { duration: 420, easing: EASE });
    const eb = b.animate(K[1], { duration: 420, easing: EASE });
    running = [ea, eb];
    const done = () => a.classList.remove('tab-out');
    ea.onfinish = done; ea.oncancel = done;
  }
  if (fx.extras.has(11)) {
    [...b.children].forEach((c, i) => c.animate([{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }],
      { duration: 380, delay: 90 + i * 70, easing: EASE, fill: 'backwards' }));
  }
}

// Swipe left or right on the page to move to the next tab (extra 8).
export function swipeTabs(app, getTab, setTab) {
  let x0 = null, y0 = 0, t0 = 0;
  app.addEventListener('touchstart', (e) => {
    if (!phone() || !tabFx().extras.has(8) || e.touches.length !== 1) { x0 = null; return; }
    if (e.target.closest('input, textarea, .yt-wrap, .screens, .lightbox, dialog, [data-no-swipe]')) { x0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
  }, { passive: true });
  app.addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5 || Date.now() - t0 > 700) return;
    const next = ORDER[ORDER.indexOf(getTab()) + (dx > 0 ? 1 : -1)];
    if (next) setTab(next);
  }, { passive: true });
}
