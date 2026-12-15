// Card effects, like Discord's profile effects: when a card opens, particles play over it
// for a few seconds and go away. One canvas, laid over the card, removed when it's done.
// The drawing works in "card units": a card 340 wide; smaller cards scale everything down.

export const EFFECTS = [
  ['glow', 'أوراق مضيئة'], ['stars', 'نجوم تلمع'], ['hearts', 'قلوب'], ['snow', 'بلورات ثلج'],
  ['embers', 'شرار نار'], ['sakura', 'ورد ساكورا'], ['confetti', 'قصاصات'], ['bubbles', 'فقاعات'],
  ['money', 'فلوس'], ['zap', 'برق'], ['autumn', 'أوراق الخريف'], ['wave', 'موج بحر'],
];
const quiet = matchMedia('(prefers-reduced-motion: reduce)');
let cv = null, g = null, W = 0, H = 0, R = 24, parts = [], t0 = 0, raf = 0, cur = 0;
// maple outline (right half, mirrored): stem at the bottom, five pointed lobes
const HALF = [[0,-1],[.1,-.74],[.24,-.82],[.2,-.5],[.36,-.58],[.46,-.72],[.5,-.44],[.66,-.5],[.92,-.44],[.8,-.28],[.9,-.2],[.6,-.04],[.84,.04],[.72,.12],[.42,.12],[.46,.3],[.24,.26],[.04,.38],[.03,.4]];
const MAPLE = [...HALF, [.03, 1.05], [-.03, 1.05], ...HALF.slice().reverse().map(([x, y]) => [-x, y])];
const rnd = (a, b) => a + Math.random() * (b - a);
// Snow crystals: six arms with fern-like side branches, drawn once into small canvases and reused
const FLAKES = Array.from({ length: 6 }, (_, v) => {
  const c = document.createElement('canvas'), S = 128, R = 54; c.width = c.height = S;
  const x = c.getContext('2d'); x.translate(S / 2, S / 2); x.lineCap = 'round'; x.lineJoin = 'round';
  const tone = [['#1e40af', '#60a5fa'], ['#1d4ed8', '#bfdbfe'], ['#0369a1', '#e0f2fe'], ['#2563eb', '#dbeafe'], ['#1e3a8a', '#93c5fd'], ['#0284c7', '#f0f9ff']][v];
  const n = 3 + (v % 3), tip = v % 2, plate = v >= 3;
  const arm = (w, col) => {
    x.strokeStyle = col; x.lineWidth = w; x.beginPath(); x.moveTo(0, 0); x.lineTo(0, -R); x.stroke();
    for (let i = 1; i <= n; i++) {           // side branches, shorter toward the tip
      const y = -R * (i / (n + 1)) - 6, L = R * (.42 - i * .07) * (v === 4 ? 1.25 : 1);
      x.beginPath(); x.moveTo(0, y); x.lineTo(L * .87, y - L * .5); x.moveTo(0, y); x.lineTo(-L * .87, y - L * .5); x.stroke();
      if (v === 0 || v === 5) { x.beginPath(); x.moveTo(L * .45, y - L * .26); x.lineTo(L * .45 + 6, y - L * .26 - 8); x.moveTo(-L * .45, y - L * .26); x.lineTo(-L * .45 - 6, y - L * .26 - 8); x.stroke(); }
    }
    if (tip) { x.beginPath(); x.moveTo(0, -R - 6); x.lineTo(5, -R); x.lineTo(0, -R + 6); x.lineTo(-5, -R); x.closePath(); x.stroke(); }
  };
  x.shadowColor = '#bae6fd'; x.shadowBlur = 8;
  for (let k = 0; k < 6; k++) { x.save(); x.rotate(k * Math.PI / 3); arm(6, tone[0]); x.restore(); }
  x.shadowBlur = 0;
  for (let k = 0; k < 6; k++) { x.save(); x.rotate(k * Math.PI / 3); arm(2.2, tone[1]); x.restore(); }
  // the hexagon in the middle
  x.fillStyle = tone[1] + 'cc'; x.strokeStyle = tone[0]; x.lineWidth = 2.5; x.beginPath();
  for (let k = 0; k < 6; k++) x.lineTo(Math.cos(k * Math.PI / 3) * (plate ? 14 : 8), Math.sin(k * Math.PI / 3) * (plate ? 14 : 8));
  x.closePath(); x.fill(); x.stroke();
  if (plate) { x.strokeStyle = '#ffffffcc'; x.lineWidth = 1.2; x.beginPath(); for (let k = 0; k < 6; k++) x.lineTo(Math.cos(k * Math.PI / 3) * 8, Math.sin(k * Math.PI / 3) * 8); x.closePath(); x.stroke(); }
  return c;
});
// one particle per kind: x, y, vx, vy, size, spin, life
function make(k) {
  const p = { x: rnd(0, W), y: rnd(-40, H * .2), vx: rnd(-.6, .6), vy: rnd(.6, 1.6), s: rnd(8, 22), a: rnd(0, 6.28), va: rnd(-.05, .05), life: rnd(140, 220), age: 0, k };
  if (k === 0) { p.x = rnd(-20, W * .6); p.y = rnd(-60, H * .5); p.vx = rnd(.8, 2.2); p.vy = rnd(.4, 1.4); p.s = rnd(10, 34); }
  if (k === 2 || k === 4 || k === 7) { p.y = rnd(H * .6, H + 20); p.vy = -rnd(.8, 2); }
  if (k === 1 || k === 9) { p.y = rnd(0, H); p.vx = 0; p.vy = 0; p.life = rnd(30, 70); p.age = -rnd(0, 150); }
  if (k === 6) { p.x = W / 2 + rnd(-30, 30); p.y = H * .35; const an = rnd(0, 6.28), sp = rnd(1, 3); p.vx = Math.cos(an) * sp; p.vy = Math.sin(an) * sp - 1.6; p.life = rnd(240, 320); p.c = `hsl(${rnd(0, 360)} 90% 60%)`; p.s = rnd(6, 11); }
  if (k === 10) { p.s = rnd(18, 30); p.vy = rnd(.35, .75); p.vx = rnd(-.3, .3); p.va = rnd(-.03, .03); p.life = rnd(380, 520); const j = Math.floor(rnd(0, 5)); p.c = ['#c2410c','#b91c1c','#d97706','#9a3412','#dc2626'][j]; p.c2 = ['#fb923c','#f87171','#fcd34d','#ea580c','#fb923c'][j]; }
  if (k === 3) { p.s = rnd(14, 30); p.vy = rnd(.8, 1.4); p.va = rnd(-.012, .012); p.life = rnd(260, 360); p.img = FLAKES[Math.floor(rnd(0, FLAKES.length))]; }
  return p;
}
function drawOne(p) {
  const f = Math.min(1, p.age / 20, (p.life - p.age) / 30);
  if (f <= 0) return;
  g.save(); g.globalAlpha = f; g.translate(p.x, p.y); g.rotate(p.a);
  switch (p.k) {
    case 0: { // glowing leaf
      const s = p.s; g.shadowColor = '#d8ccff'; g.shadowBlur = 18;
      const gr = g.createLinearGradient(-s, 0, s, 0); gr.addColorStop(0, '#fff'); gr.addColorStop(1, '#a99bf0');
      g.fillStyle = gr; g.beginPath(); g.moveTo(-s, 0); g.quadraticCurveTo(0, -s * .55, s, 0); g.quadraticCurveTo(0, s * .55, -s, 0); g.fill();
      g.strokeStyle = '#ffffffaa'; g.lineWidth = 1; g.beginPath(); g.moveTo(-s * .8, 0); g.lineTo(s * .8, 0); g.stroke(); break; }
    case 1: case 9: { // twinkle / spark
      const s = p.s * Math.sin(Math.PI * Math.max(0, p.age) / p.life); g.fillStyle = p.k === 1 ? '#fff' : '#7dd3fc'; g.shadowColor = p.k === 1 ? '#fff' : '#38bdf8'; g.shadowBlur = 14;
      if (p.k === 1) { g.beginPath(); for (let i = 0; i < 8; i++) { const r = i % 2 ? s * .18 : s; g.lineTo(Math.cos(i * Math.PI / 4) * r, Math.sin(i * Math.PI / 4) * r); } g.fill(); }
      else { g.strokeStyle = '#bae6fd'; g.lineWidth = 2; g.beginPath(); g.moveTo(-s, -s); g.lineTo(0, -s * .2); g.lineTo(-s * .3, s * .2); g.lineTo(s, s); g.stroke(); }
      break; }
    case 2: g.font = `${p.s * 1.4}px serif`; g.fillText('❤️', -p.s / 2, p.s / 2); break;
    case 3: g.drawImage(p.img, -p.s, -p.s, p.s * 2, p.s * 2); break;
    case 4: { const s = p.s * .35; g.fillStyle = `hsl(${20 + p.age / 5} 100% 60%)`; g.shadowColor = '#f97316'; g.shadowBlur = 16; g.beginPath(); g.arc(0, 0, s, 0, 7); g.fill(); break; }
    case 5: { const s = p.s * .7; g.fillStyle = '#fbcfe8'; g.strokeStyle = '#f472b6'; g.beginPath(); g.moveTo(0, -s); g.bezierCurveTo(s, -s, s * .6, s * .6, 0, s); g.bezierCurveTo(-s * .6, s * .6, -s, -s, 0, -s); g.fill(); g.stroke(); break; }
    case 6: g.scale(1, Math.cos(p.age / 9 + p.s)); g.fillStyle = p.c; g.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); break;
    case 7: { const s = p.s * .8; g.strokeStyle = '#ffffffcc'; g.fillStyle = '#93c5fd22'; g.lineWidth = 1.5; g.beginPath(); g.arc(0, 0, s, 0, 7); g.fill(); g.stroke(); g.fillStyle = '#fff'; g.beginPath(); g.arc(-s * .35, -s * .35, s * .18, 0, 7); g.fill(); break; }
    case 10: { // maple leaf, tumbling: x squashed by a flip so it turns in the air
      const s = p.s; g.scale(Math.cos(p.age / 28 + p.s) * .8 + .2 * Math.sign(Math.cos(p.age / 28 + p.s) || 1), 1);
      const gr = g.createRadialGradient(0, s * .2, 1, 0, 0, s); gr.addColorStop(0, p.c2); gr.addColorStop(1, p.c);
      g.fillStyle = gr; g.strokeStyle = '#7c2d1288'; g.lineWidth = 1; g.beginPath();
      for (const [x, y] of MAPLE) g.lineTo(x * s, y * s);
      g.closePath(); g.fill(); g.stroke();
      g.strokeStyle = '#7c2d12aa'; g.lineWidth = 1.1; g.beginPath();
      for (const [x, y] of [[0, -1], [.9, -.42], [.85, .02], [-.9, -.42], [-.85, .02]]) { g.moveTo(0, s * .35); g.lineTo(x * s * .8, y * s * .8); }
      g.moveTo(0, s * .35); g.lineTo(0, s * 1.05); g.stroke(); break; }
    case 8: g.font = `${p.s * 1.3}px serif`; g.fillText('💸', -p.s / 2, p.s / 2); break;
  }
  g.restore();
}
let spray = [];
const FOAM = Array.from({ length: 480 }, () => ({ a: Math.random(), b: Math.random(), c: Math.random(), d: Math.random() }));
// A breaking sea wave that rolls across the card from left to right:
// a sea at the bottom, the swell rising behind the crest, the lip curling forward
// over a darker hollow, foam on the face and white water left behind.
function drawWave(el) {
  g.clearRect(0, 0, W, H);
  g.save(); g.beginPath(); g.roundRect(30, 30, W - 60, H - 60, R); g.clip();
  const u = Math.min(1, el / 3200);
  const ease = u < .5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
  const fade = u > .85 ? (1 - u) / .15 : 1;
  const base = H - 30, peak = (H - 60) * .38 * Math.min(1, .6 + ease);
  const front = -20 + (W * 1.25 + 20) * ease;   // where the face meets the sea: starts outside the card on the left
  const len = W * .55;
  // water height at x: long slope behind, a steep face in front
  const shape = (x, f) => { const d = f - x; return d < 0 ? Math.max(0, 1 + d / 10) * .3 : (1 - Math.exp(-(d + 4) / 14)) * Math.exp(-d / len); };
  const ripple = (x, ph) => Math.sin(x / 15 + el / 120 + ph) * 2.2 + Math.sin(x / 7 - el / 90 + ph) * 1;
  const y = (x, f, pk, ph) => base - 10 - shape(x, f) * pk - ripple(x, ph) * (.4 + shape(x, f));
  g.globalAlpha = fade;
  // 1. the sea along the bottom
  let gr = g.createLinearGradient(0, base - 24, 0, base); gr.addColorStop(0, 'rgba(34,211,238,.55)'); gr.addColorStop(1, 'rgba(14,116,144,.7)');
  const seaEnd = Math.min(W, front);
  g.fillStyle = gr; g.beginPath(); g.moveTo(0, base + 2);
  for (let x = 0; x <= seaEnd; x += 4) g.lineTo(x, base - 12 - ripple(x, 3));
  g.lineTo(seaEnd, base + 2); g.fill();
  // 2. a second swell behind, darker
  gr = g.createLinearGradient(0, base - peak, 0, base); gr.addColorStop(0, 'rgba(56,189,248,.35)'); gr.addColorStop(1, 'rgba(14,116,144,.5)');
  g.fillStyle = gr; g.beginPath(); g.moveTo(0, base + 2);
  const backEnd = Math.min(W, front - 58);
  for (let x = 0; x <= backEnd; x += 4) g.lineTo(x, y(x, front - 70, peak * .7, 1.7));
  g.lineTo(backEnd, base + 2); g.fill();
  // 3. the main wave
  gr = g.createLinearGradient(0, base - peak, 0, base); gr.addColorStop(0, 'rgba(153,246,228,.8)'); gr.addColorStop(.4, 'rgba(56,189,248,.68)'); gr.addColorStop(1, 'rgba(2,132,199,.75)');
  const body = new Path2D(); body.moveTo(0, base + 2);
  let cx = 0, cy = base;
  const bodyEnd = Math.min(W + 120, front + 10);
  for (let x = 0; x <= bodyEnd; x += 3) { const yy = y(x, front, peak, 0); body.lineTo(x, yy); if (yy < cy) { cy = yy; cx = x; } }
  body.lineTo(bodyEnd, base + 2); body.closePath();
  g.fillStyle = gr; g.fill(body);
  // light through the thin top of the wave
  gr = g.createLinearGradient(0, cy, 0, cy + peak * .5); gr.addColorStop(0, 'rgba(204,251,241,.55)'); gr.addColorStop(1, 'rgba(204,251,241,0)');
  g.fillStyle = gr; g.beginPath();
  for (let x = cx - 80; x <= cx + 30; x += 3) g.lineTo(x, y(x, front, peak, 0) + 2);
  g.lineTo(cx + 30, cy + peak * .5); g.lineTo(cx - 80, cy + peak * .5); g.fill();
  // 4. the hollow under the lip
  const lip = peak * .5;
  // the face under the lip is in shadow: only inside the water
  g.save(); g.clip(body);
  gr = g.createLinearGradient(cx - 10, 0, cx + lip * .8, 0); gr.addColorStop(0, 'rgba(8,47,73,0)'); gr.addColorStop(1, 'rgba(8,47,73,.25)');
  g.fillStyle = gr; g.fillRect(cx - 10, cy, lip * 1.2, peak);
  g.restore();
  // 5. the lip curling forward
  gr = g.createLinearGradient(cx, cy, cx + lip, cy + lip); gr.addColorStop(0, 'rgba(204,251,241,.9)'); gr.addColorStop(1, 'rgba(56,189,248,.7)');
  g.fillStyle = gr; g.beginPath();
  g.moveTo(cx - 14, cy + 6);
  g.quadraticCurveTo(cx + lip * .55, cy - lip * .18, cx + lip * .92, cy + lip * .55);
  g.quadraticCurveTo(cx + lip * .62, cy + lip * .12, cx + lip * .18, cy + lip * .3);
  g.closePath(); g.fill();
  // foam: irregular clumps along the lip and crest, not a neat row of dots
  const bez = (t, a, b, c) => (1 - t) ** 2 * a + 2 * (1 - t) * t * b + t * t * c;
  const tipX = cx + lip * .92, tipY = cy + lip * .55;
  g.fillStyle = '#fff';
  for (let i = 0; i < 140; i++) {
    const r = FOAM[i], t = r.a;
    const qx = bez(t, cx - 14, cx + lip * .55, tipX), qy = bez(t, cy + 6, cy - lip * .18, tipY);
    g.globalAlpha = fade * (.45 + r.c * .55);
    g.beginPath(); g.ellipse(qx + (r.b - .5) * 8, qy + (r.d - .5) * 7 + Math.sin(el / 90 + i) * .8, 1 + r.c * 3.4, .8 + r.d * 2.4, r.b * 3, 0, 7); g.fill();
  }
  // foam on the crest behind the lip, thinning out down the back
  for (let i = 140; i < 260; i++) {
    const r = FOAM[i], x = cx - 130 * r.a ** .7, k = 1 - r.a;
    g.globalAlpha = fade * k * (.35 + r.c * .6);
    g.beginPath(); g.ellipse(x, y(x, front, peak, 0) + 1 + r.d * 5 * r.a, 1 + r.c * 2.6 * k + .5, .8 + r.d * 1.8, r.b * 3, 0, 7); g.fill();
  }
  // white water falling from the lip's tip down the face into the sea
  for (let i = 260; i < 360; i++) {
    const r = FOAM[i], k = (r.a + el / 900) % 1;
    const fx = tipX - k * lip * .25 + (r.b - .5) * 10 * (1 + k), fy = tipY + k * (base - 12 - tipY);
    g.globalAlpha = fade * (1 - k * .7) * (.4 + r.c * .5);
    g.beginPath(); g.arc(fx, fy, .8 + r.c * 2.6 * (1 - k * .4), 0, 7); g.fill();
  }
  // where it lands: a churning bank of foam
  for (let i = 360; i < 420; i++) {
    const r = FOAM[i], x = tipX - lip * .3 + r.a * lip * .9;
    g.globalAlpha = fade * (.5 + r.c * .5);
    g.beginPath(); g.ellipse(x, base - 12 - r.d * 9 + Math.sin(el / 70 + i) * 1.5, 2 + r.c * 4, 1.2 + r.d * 2.4, 0, 0, 7); g.fill();
  }
  g.globalAlpha = fade;
  // glints: thin bright lines catching the light on the face
  g.save(); g.clip(body);
  g.strokeStyle = 'rgba(255,255,255,.45)'; g.lineWidth = 1;
  for (let j = 0; j < 5; j++) {
    g.beginPath();
    const x0 = cx - 70 + j * 9, x1 = cx - 8;
    for (let x = x0; x < x1; x += 3) g.lineTo(x, y(x, front, peak, 0) + 8 + j * 7 + Math.sin(x / 9 + el / 110 + j) * 2);
    g.stroke();
  }
  // bubbles caught inside the wave
  g.strokeStyle = 'rgba(255,255,255,.5)'; g.lineWidth = .8;
  for (let i = 420; i < 470; i++) {
    const r = FOAM[i], x = cx - 90 + r.a * 110, by = y(x, front, peak, 0) + 10 + r.b * peak * .6 - (el / 25 * r.c) % 20;
    g.beginPath(); g.arc(x, by, .8 + r.d * 2, 0, 7); g.stroke();
  }
  g.restore();
  // 6. foam streaks running down the back of the wave
  g.strokeStyle = 'rgba(255,255,255,.3)'; g.lineWidth = 1.3;
  for (let j = 0; j < 4; j++) {
    g.beginPath();
    for (let x = cx - 200 + j * 12; x < cx - 20 - j * 6; x += 4) g.lineTo(x, y(x, front, peak, 0) + 12 + j * 9 + Math.sin(x / 11 + j) * 3);
    g.stroke();
  }
  // 7. white water left behind on the sea
  g.fillStyle = 'rgba(255,255,255,.75)';
  for (let x = 0; x < cx - 60; x += 7) {
    const h = Math.sin(x * 12.9898) * 43758.5453 % 1;
    g.globalAlpha = fade * Math.min(1, (cx - 60 - x) / 80) * .8;
    g.beginPath(); g.arc(x + h * 4, base - 13 - ripple(x, 3) + Math.abs(h) * 8, 1 + Math.abs(h) * 2.4, 0, 7); g.fill();
  }
  g.globalAlpha = fade;
  // 8. spray off the lip
  if (u < .8) for (let i = 0; i < 2; i++) spray.push({ x: cx + lip * rnd(.2, .9), y: cy + rnd(-4, lip * .3), vx: rnd(1.5, 3.5), vy: rnd(-3, -.8), r: rnd(1, 2.6), age: 0 });
  g.fillStyle = '#fff';
  for (const d of spray) { d.age++; d.vy += .14; d.x += d.vx; d.y += d.vy; g.globalAlpha = fade * Math.max(0, 1 - d.age / 36); g.beginPath(); g.arc(d.x, d.y, d.r, 0, 7); g.fill(); }
  spray = spray.filter((d) => d.age < 36);
  g.globalAlpha = 1;
  g.restore();
}
function frame(t) {
  const el = t - t0;
  g.clearRect(0, 0, W, H);
  const spawning = el < (cur === 10 || cur === 3 ? 3400 : 2600);
  const rate = [2, 3, 1, .1, 3, 2, 0, 1, 1, 2, .15, 0][cur];
  if (cur === 11) { drawWave(el); if (el < 3200 && cv?.isConnected) { raf = requestAnimationFrame(frame); } else stop(); return; }
  if (spawning && cur !== 6) for (let i = 0; i < Math.ceil(rate); i++) if (Math.random() < .5 * Math.min(1, rate)) parts.push(make(cur));
  if (cur === 6 && el < 50) for (let i = 0; i < 55; i++) parts.push(make(6));
  // a few twinkles always ride along with the leaves, like the video
  if (cur === 0 && spawning && Math.random() < .5) parts.push(make(1));
  for (const p of parts) {
    p.age++;
    if (p.age < 0) continue;
    if (p.k === 0) { p.vx *= .995; p.a += p.va; p.x += p.vx + Math.sin(p.age / 18) * .6; p.y += p.vy + Math.cos(p.age / 22) * .3; }
    else if (p.k === 6) { p.vy = Math.min(p.vy + .035, 1.1); p.vx *= .98; p.x += p.vx + Math.sin(p.age / 16 + p.s) * .7; p.y += p.vy; p.a += .05; }
    else if (p.k === 10) { p.x += p.vx + Math.sin(p.age / 40 + p.s) * .9; p.y += p.vy; p.a = Math.sin(p.age / 45 + p.s) * .7 + p.s; }
    else if (p.k === 3) { p.x += p.vx * .4 + Math.sin(p.age / 50 + p.s) * .5; p.y += p.vy; p.a += p.va; }
    else if (p.k === 5 || p.k === 8) { p.x += p.vx + Math.sin(p.age / 20) * .8; p.y += p.vy; p.a += p.va; }
    else { p.x += p.vx + (p.k === 2 || p.k === 7 ? Math.sin(p.age / 15) * .6 : 0); p.y += p.vy; p.a += p.k === 4 ? 0 : p.va * .3; }
    drawOne(p);
  }
  parts = parts.filter((p) => p.age < p.life && p.y < H + 60 && p.y > -80);
  if ((spawning || parts.length) && cv?.isConnected) raf = requestAnimationFrame(frame); else stop();
}

function stop() {
  cancelAnimationFrame(raf);
  cv?.remove();
  cv = null;
}

// Plays effect `id` over the first .pc card inside `box`. Does nothing for no effect or reduced motion.
export function playFx(box, id) {
  stop();
  const k = EFFECTS.findIndex(([e]) => e === id);
  const pc = box?.querySelector('.pc');
  if (k < 0 || !pc || quiet.matches) return;
  const w = pc.offsetWidth, h = pc.offsetHeight;
  if (!w || !h) return;
  const sc = Math.min(1, w / 340), m = 30 * sc, d = devicePixelRatio || 1;
  if (getComputedStyle(box).position === 'static') box.style.position = 'relative';
  cv = document.createElement('canvas');
  cv.className = 'card-fx';
  cv.setAttribute('aria-hidden', 'true');
  Object.assign(cv.style, { left: `${pc.offsetLeft - m}px`, top: `${pc.offsetTop - m}px`, width: `${w + 2 * m}px`, height: `${h + 2 * m}px` });
  cv.width = Math.round((w + 2 * m) * d);
  cv.height = Math.round((h + 2 * m) * d);
  box.append(cv);
  g = cv.getContext('2d');
  g.setTransform(d * sc, 0, 0, d * sc, 0, 0);
  W = (w + 2 * m) / sc;
  H = (h + 2 * m) / sc;
  R = (parseFloat(getComputedStyle(pc).borderTopLeftRadius) || 24) / sc;
  cur = k;
  parts = [];
  spray = [];
  t0 = performance.now();
  raf = requestAnimationFrame(frame);
}
