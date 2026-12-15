// Personality cards: how a card looks, the first-time reveal, Saud's card editor, and fitting a picture.

import { EFFECTS, playFx } from './card-fx.js';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (n) => Number(n).toLocaleString('ar-SA');
export const imgUrl = (id) => `/api/img/${encodeURIComponent(id)}`;
const first = (name) => Array.from(String(name || '؟').trim())[0] || '؟';

// The round picture: their photo, or their sticker/first letter on their color.
export function faceHtml(card, cls, fallbackColor) {
  if (card?.photo) return `<span class="${cls} has-photo" style="background-image:url('${imgUrl(card.photo)}')" aria-hidden="true"></span>`;
  return `<span class="${cls}" style="background:${esc(card?.color || fallbackColor || '#2563eb')}" aria-hidden="true">${esc(card?.emoji || first(card?.name))}</span>`;
}

// The small line above the name: the default, unless the card sets its own ('' hides it).
export const defaultTag = (c) => (c.owner ? 'المشرف 👑' : 'عضو في DISAUD');
const tagOf = (c) => (typeof c.tag === 'string' ? c.tag : defaultTag(c));

// Backgrounds for the lower part of the card: [id, name, CSS background, dark (light text)].
// The server keeps the same ids (src/majlis.js, BODY_BGS).
const tint = (p, base = '#fff') => `color-mix(in srgb, var(--c) ${p}%, ${base})`;
export const BODY_BGS = [
  ['white', 'أبيض', '#fff'],
  ['cream', 'كريمي', '#fff4d6'],
  ['tint', 'فاتح من لونه', tint(16)],
  ['tintdots', 'فاتح بنقاط', `radial-gradient(${tint(32, 'transparent')} 1.6px, transparent 2px) 0 0 / 14px 14px, ${tint(13)}`],
  ['tintgrad', 'لونه يتلاشى', `linear-gradient(180deg, ${tint(30)}, #fff)`],
  ['stripes', 'مخطط', `repeating-linear-gradient(-45deg, ${tint(11)} 0 12px, #fff 12px 24px)`],
  ['grid', 'ورق مربعات', 'linear-gradient(#2563eb22 1px, transparent 1px) 0 0 / 18px 18px, linear-gradient(90deg, #2563eb22 1px, transparent 1px) 0 0 / 18px 18px, #fff8e4'],
  ['lines', 'ورق دفتر', 'repeating-linear-gradient(#fffdf5 0 21px, #a9cbff 21px 22px)'],
  ['checker', 'شطرنج', 'repeating-conic-gradient(#efefef 0 25%, #fff 0 50%) 0 0 / 28px 28px'],
  ['pink', 'وردي', '#ffe0ec'],
  ['mint', 'نعناعي', '#d9f7e8'],
  ['sky', 'سماوي', '#dbeeff'],
  ['lemon', 'ليموني', '#fff7c2'],
  ['lavender', 'بنفسجي فاتح', '#ece3ff'],
  ['peach', 'خوخي', '#ffe3d1'],
  ['sunset', 'غروب', 'linear-gradient(160deg, #ffe3c2, #ffc6d9)'],
  ['ocean', 'بحر', 'linear-gradient(160deg, #d3f1ff, #d8fbe6)'],
  ['candy', 'حلاوة', 'linear-gradient(135deg, #ffd6e8, #e3d9ff, #d4f3ff)'],
  ['confetti', 'قصاصات', 'radial-gradient(#ff4f8b 2px, transparent 2.5px) 0 0 / 34px 34px, radial-gradient(#ffd54a 2px, transparent 2.5px) 17px 9px / 34px 34px, radial-gradient(#22c3a6 2px, transparent 2.5px) 8px 22px / 34px 34px, #fff'],
  ['dark', 'داكن', '#1f2027', true],
  ['night', 'ليل ونجوم', 'radial-gradient(#ffffff66 1px, transparent 1.5px) 0 0 / 22px 22px, radial-gradient(#ffffff33 1px, transparent 1.5px) 11px 13px / 22px 22px, linear-gradient(180deg, #141a35, #26174a)', true],
  ['deep', 'غامق من لونه', tint(45, '#111'), true],
  ['full', 'لونه كامل', 'var(--c)', true],
  ['blackgold', 'أسود وذهبي', 'linear-gradient(135deg, #15120a, #2e2510)', true],
];
const bgOf = (id) => BODY_BGS.find((b) => b[0] === id) || BODY_BGS[0];

// A person's traits are stickers ("😴 نوّام"). The second slot of each entry picks the sticker colour.
export const STICKER_COLORS = ['#c7d2fe', '#fecdd3', '#fef08a', '#bbf7d0', '#fed7aa', '#e9d5ff'];
// Older cards kept a 0-100 bar value there; those just take the colours in turn.
const stickerColor = (v, i) => STICKER_COLORS[Number.isInteger(v) && v >= 0 && v < STICKER_COLORS.length ? v : i % STICKER_COLORS.length];

// Fonts for the name. Latin-only fonts fall back to Lalezar for Arabic letters.
export const NAME_FONTS = [
  ['lalezar', 'عادي', 'Lalezar'], ['pixel', 'بكسل (إنجليزي)', 'Pixelify Sans'], ['silk', 'بكسل صغير (إنجليزي)', 'Silkscreen'],
  ['arcade', 'أتاري (إنجليزي)', 'Press Start 2P'], ['gothic', 'قوطي (إنجليزي)', 'Grenze Gotisch'], ['fraktur', 'قوطي قديم (إنجليزي)', 'UnifrakturCook'],
  ['pirate', 'قراصنة (إنجليزي)', 'Pirata One'], ['rakkas', 'رقّاص (عربي)', 'Rakkas'], ['marhey', 'مرح (عربي)', 'Marhey'], ['ruqaa', 'رقعة (عربي)', 'Aref Ruqaa'],
];
// Name colour, colour of the writing below, and how thick the ring around the photo is (0 to 12, 7 is the usual).
const hex = (v) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : '');
const look = (c) => `${hex(c.nameColor2) ? `;--nc2:${c.nameColor2}` : ''}${hex(c.nameColor) ? `;--nc:${c.nameColor}` : ''}${hex(c.textColor) ? `;--tc:${c.textColor}` : ''}${c.frameW != null && c.frameW !== 7 ? `;--fw:${Math.max(0, Math.min(12, Number(c.frameW) || 0))}` : ''}`;

const fontOf = (c) => (c.nameFont && c.nameFont !== 'lalezar' && NAME_FONTS.some(([id]) => id === c.nameFont) ? ` nf-${c.nameFont}` : '');

export function cardHtml(c, size = 'lg') {
  const color = c.color || '#2563eb';
  // The banner gets the whole top of the card: nothing is written over it but the small tag.
  const banner = c.banner ? ` style="background-image:url('${imgUrl(c.banner)}')"` : '';
  const games = (c.games || []).map((g) => `<span>${esc(g)}</span>`).join('');
  const stats = (c.stats || []).map(([n, v], i) => `<span class="pc-st" style="--sb:${stickerColor(v, i)}">${esc(n)}</span>`).join('');
  const [bgId, , bg, dark] = bgOf(c.bodyBg);
  const img = c.bodyImg ? `;--bi:url('${imgUrl(c.bodyImg)}');--bo:${(Number(c.bodyFade ?? 40) || 40) / 100}` : '';
  return `<div class="pc pc-${size} cf-${esc(c.cardFrame || 'classic')} af-${esc(c.photoFrame || 'classic')} bg-${bgId}${dark ? ' dk' : ''}${fontOf(c)}${hex(c.nameColor2) ? ' ng' : ''}" style="--c:${esc(color)};--pbg:${bg}${img}${look(c)}">
    <div class="pc-top${c.banner ? ' bn' : ''}"${banner}>
      <div class="pct">${tagOf(c) ? `<small class="pc-tag">${esc(tagOf(c))}</small>` : ''}</div>
      <div class="pc-id">${faceHtml(c, 'pc-av')}
        <div class="pc-who"><b>${esc(c.name)}</b>${c.nick ? `<span class="nick">${esc(c.nick)}</span>` : ''}</div>
      </div>
    </div>
    ${c.role || c.quote || games || stats || c.bodyImg ? `<div class="pcb${c.bodyImg ? ' has-img' : ''}">
      ${c.quote ? `<p class="pc-quote">${esc(c.quote)}</p>` : ''}
      ${c.role ? `<p class="pc-role">🎭 ${esc(c.role)}</p>` : ''}
      ${games ? `<div class="pc-games">${games}</div>` : ''}
      ${stats ? `<div class="pc-stats">${stats}</div>` : ''}
    </div>` : ''}
  </div>`;
}

// First time someone opens their link.
export function showReveal(card, onDone) {
  $('revealCard').innerHTML = cardHtml(card, 'lg');
  $('reveal').hidden = false;
  $('revealGo').focus();
  setTimeout(() => playFx($('revealCard'), card.effect), 500);
  $('revealGo').onclick = () => {
    $('reveal').hidden = true;
    onDone?.();
  };
}

// ---------------------------------------------------------------------------
// Fitting a picture: drag to move, slider to zoom. Resolves to a Blob, or null if cancelled.
// ---------------------------------------------------------------------------
const SHAPES = {
  photo: { title: 'صورة البروفايل', box: [300, 300], out: [512, 512], round: true },
  banner: { title: 'البنر', box: [360, 150], out: [1200, 500], round: false },
  bodyImg: { title: 'خلفية البطاقة', box: [360, 240], out: [1080, 720], round: false },
};

const loadImage = (file) => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('not an image')); };
  img.src = url;
});
const toBlob = (canvas, type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q));

export function pickPicture() {
  return new Promise((resolve) => {
    const input = $('cropFile');
    input.value = '';
    input.onchange = () => resolve(input.files[0] || null);
    input.click();
  });
}

export async function cropPicture(file, kind) {
  const shape = SHAPES[kind];
  let img;
  try { img = await loadImage(file); } catch { return null; }
  const [bw, bh] = shape.box;
  const canvas = $('cropCanvas');
  const dpr = devicePixelRatio || 1;
  canvas.width = bw * dpr;
  canvas.height = bh * dpr;
  canvas.style.width = `${bw}px`;
  canvas.style.height = `${bh}px`;
  $('cropBox').style.width = `${bw}px`;
  $('cropBox').style.height = `${bh}px`;
  $('cropRing').hidden = !shape.round;
  $('cropTitle').textContent = shape.title;
  const zoom = $('cropZoom');
  zoom.value = 100;
  // The picture covers the frame at zoom 100; x/y is where its center sits, in frame pixels.
  const base = Math.max(bw / img.naturalWidth, bh / img.naturalHeight);
  const st = { x: bw / 2, y: bh / 2 };
  const scale = () => base * (Number(zoom.value) / 100);
  const clamp = () => {
    const w = img.naturalWidth * scale();
    const h = img.naturalHeight * scale();
    st.x = Math.min(w / 2, Math.max(bw - w / 2, st.x));
    st.y = Math.min(h / 2, Math.max(bh - h / 2, st.y));
  };
  const draw = (ctx, k) => {
    const s = scale() * k;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, st.x * k - (img.naturalWidth * s) / 2, st.y * k - (img.naturalHeight * s) / 2, img.naturalWidth * s, img.naturalHeight * s);
  };
  const ctx = canvas.getContext('2d');
  const redraw = () => { clamp(); draw(ctx, dpr); };
  redraw();

  let drag = null;
  canvas.onpointerdown = (e) => { drag = { px: e.clientX, py: e.clientY, x: st.x, y: st.y }; canvas.setPointerCapture(e.pointerId); };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    // The page is right-to-left, but dragging follows the hand.
    st.x = drag.x + (e.clientX - drag.px);
    st.y = drag.y + (e.clientY - drag.py);
    redraw();
  };
  canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom.value = Math.max(100, Math.min(400, Number(zoom.value) - Math.sign(e.deltaY) * 10));
    redraw();
  };
  zoom.oninput = redraw;

  const dlg = $('cropDlg');
  dlg.showModal();
  const ok = await new Promise((resolve) => {
    $('cropOk').onclick = () => resolve(true);
    $('cropCancel').onclick = () => resolve(false);
    dlg.oncancel = (e) => { e.preventDefault(); resolve(false); };
  });
  dlg.close();
  URL.revokeObjectURL(img.src);
  if (!ok) return null;
  const [ow, oh] = shape.out;
  const out = document.createElement('canvas');
  out.width = ow;
  out.height = oh;
  draw(out.getContext('2d'), ow / bw);
  let blob = await toBlob(out, 'image/webp', 0.88);
  if (!blob || blob.type !== 'image/webp') blob = await toBlob(out, 'image/jpeg', 0.88);
  return blob;
}

// ---------------------------------------------------------------------------
// Saud's card editor
// ---------------------------------------------------------------------------
const blank = () => ({ name: '', tag: null, photoFrame: 'classic', cardFrame: 'classic', nick: '', role: '', quote: '', emoji: '', color: '#2563eb', games: [], stats: [], photo: null, banner: null, bodyBg: 'white', bodyImg: null, bodyFade: 40, nameColor: '', nameColor2: '', nameFont: 'lalezar', textColor: '', effect: '', frameW: 7 });
const COLORS = ['#7a3ff0', '#2563eb', '#0f9b8e', '#8e3b8a', '#16a34a', '#b3261e', '#c2410c', '#db2777'];

export class CardEditor {
  constructor({ send, upload, toast, confirm: ask = (t) => confirm(t) }) {
    Object.assign(this, { send, upload, toast, ask });
    this.accounts = [];
    this.legacy = [];
    this.group = null; // the group link's code, or null when there is none
    this.sel = null; // account id, or null for a new one
    this.draft = blank();
    this.from = null;
    this.dirty = false;
    this.bind();
  }

  setData({ accounts, legacy, group }) {
    this.accounts = accounts || [];
    this.legacy = legacy || [];
    this.group = group || null;
    if (this.sel && !this.accounts.find((a) => a.id === this.sel)) this.select(null);
    if ($('adminDlg').open) this.render();
  }

  open() {
    const dlg = $('adminDlg');
    if (!dlg.open) dlg.showModal();
    if (!this.sel && !this.dirty) {
      const firstFriend = this.accounts.find((a) => !a.owner) || this.accounts[0];
      if (firstFriend) return this.select(firstFriend.id);
    }
    this.render();
  }

  close() {
    if (this.dirty && !this.ask('فيه تغييرات ما حفظتها. تطلع بدونها؟')) return;
    this.dirty = false;
    $('adminDlg').close();
  }

  select(id) {
    if (this.dirty && !this.ask('فيه تغييرات ما حفظتها. تتركها؟')) return;
    this.sel = id;
    this.from = null;
    const acc = id && this.accounts.find((a) => a.id === id);
    this.draft = acc ? {
      name: acc.name, tag: acc.tag, owner: acc.owner, photoFrame: acc.photoFrame, cardFrame: acc.cardFrame, nick: acc.nick, role: acc.role, quote: acc.quote, emoji: acc.emoji, color: acc.color || '#2563eb',
      games: [...acc.games], stats: acc.stats.map((x) => [...x]), photo: acc.photo, banner: acc.banner,
      bodyBg: acc.bodyBg || 'white', bodyImg: acc.bodyImg || null, bodyFade: acc.bodyFade ?? 40,
      nameColor: acc.nameColor || '', nameColor2: acc.nameColor2 || '', nameFont: acc.nameFont || 'lalezar', textColor: acc.textColor || '', frameW: acc.frameW ?? 7,
    } : { ...blank(), color: COLORS[this.accounts.length % COLORS.length] };
    this.dirty = false;
    this.fill();
    this.render();
    // On a phone the editor is below the list.
    if (matchMedia('(max-width: 1000px)').matches && $('adminDlg').open) $('admEd').scrollIntoView({ block: 'start' });
    if (!acc) $('fName').focus({ preventScroll: true });
  }

  fill() {
    const d = this.draft;
    $('fName').value = d.name;
    $('fNick').value = d.nick;
    $('fTag').value = tagOf(d);
    $('fPhotoFrame').value = d.photoFrame || 'classic';
    $('fCardFrame').value = d.cardFrame || 'classic';
    $('fRole').value = d.role;
    $('fQuote').value = d.quote;
    $('fEmoji').value = d.emoji;
    $('fColor').value = d.color || '#2563eb';
    $('fNameColor').value = d.nameColor || '#ffffff';
    $('fTextColor').value = d.textColor || '#141414';
    $('fNameColorReset').hidden = !d.nameColor;
    $('fNameColor2').value = d.nameColor2 || '#ff4f8b';
    $('fNameColor2Reset').hidden = !d.nameColor2;
    if (!$('fNameFont').options.length) $('fNameFont').innerHTML = NAME_FONTS.map(([id, label, fam]) => `<option value="${id}" style="font-family:'${fam}'">${label}</option>`).join('');
    $('fNameFont').value = d.nameFont || 'lalezar';
    $('fTextColorReset').hidden = !d.textColor;
    $('fFrameW').value = d.frameW ?? 7;
    $('fFrameWVal').textContent = num(d.frameW ?? 7);
    if (!$('fEffect').options.length) $('fEffect').innerHTML = `<option value="">بدون تأثير</option>${EFFECTS.map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}`;
    $('fEffect').value = d.effect || '';
    $('fEffectPlay').disabled = !d.effect;
  }

  change() {
    this.dirty = true;
    this.render();
  }

  render() {
    const d = this.draft;
    const acc = this.sel && this.accounts.find((a) => a.id === this.sel);
    $('admCount').textContent = `الشلة · ${num(this.accounts.length)}`;
    $('admRows').innerHTML = this.accounts.map((a) => `<button type="button" class="adm-row${a.id === this.sel ? ' on' : ''}" data-acc="${esc(a.id)}">
      ${faceHtml(a, 'adm-av')}<span class="who"><b>${esc(a.name)}${a.owner ? ' 👑' : ''}</b><small>${esc(a.nick || '')}</small></span>
      <em class="${a.seen ? 'in' : ''}">${a.owner ? 'أنت' : a.seen ? '✓ دخل' : 'ما دخل للحين'}</em></button>`).join('');
    $('admAdd').classList.toggle('on', !this.sel);
    $('admTitle').textContent = acc ? `بطاقة ${acc.name}` : 'واحد جديد';
    $('admSaved').textContent = this.dirty ? 'ما انحفظ' : acc ? '✓ محفوظ' : '';
    $('admSaved').classList.toggle('dirty', this.dirty);
    $('admSave').textContent = acc ? 'حفظ' : 'أضفه';
    $('admDelete').hidden = !acc || acc.owner;

    // People who used the site before accounts: picking one keeps their private chats.
    const legacy = !acc ? this.legacy : [];
    $('admLegacy').hidden = !legacy.length;
    $('admLegacy').innerHTML = legacy.length ? `<small>دخلوا الموقع قبل (اختر واحد عشان تبقى رسايله الخاصة):</small>
      ${legacy.map((p) => `<button type="button" class="${p.id === this.from ? 'on' : ''}" data-legacy="${esc(p.id)}">${esc(p.name)}</button>`).join('')}` : '';

    $('upPhoto').outerHTML = d.photo
      ? `<span id="upPhoto" class="up-ph has-photo" style="background-image:url('${imgUrl(d.photo)}')"></span>`
      : `<span id="upPhoto" class="up-ph drop">${esc(d.emoji || '📷')}</span>`;
    $('upBanner').outerHTML = d.banner
      ? `<span id="upBanner" class="up-bn" style="background-image:url('${imgUrl(d.banner)}')"></span>`
      : '<span id="upBanner" class="up-bn drop">🖼</span>';
    $('upPhotoPick').textContent = d.photo ? '📷 غيّر' : '📷 اختر صورة';
    $('upBannerPick').textContent = d.banner ? '🖼 غيّر' : '🖼 اختر صورة';
    $('upPhotoDel').hidden = !d.photo;
    $('upBannerDel').hidden = !d.banner;
    $('upBody').outerHTML = d.bodyImg
      ? `<span id="upBody" class="up-bn" style="background-image:url('${imgUrl(d.bodyImg)}')"></span>`
      : '<span id="upBody" class="up-bn drop">🏞</span>';
    $('upBodyPick').textContent = d.bodyImg ? '🏞 غيّر' : '🏞 اختر صورة';
    $('upBodyDel').hidden = !d.bodyImg;
    $('fBodyFadeRow').hidden = !d.bodyImg;
    $('fBodyFade').value = d.bodyFade ?? 40;
    $('fBodyFadeVal').textContent = `${num(d.bodyFade ?? 40)}٪`;
    $('fBg').innerHTML = BODY_BGS.map(([id, name, bg, dark]) => `<button type="button" data-bg="${id}" class="${(d.bodyBg || 'white') === id ? 'on' : ''}${dark ? ' dk' : ''}"
      style="--c:${esc(d.color || '#2563eb')};--pbg:${bg}" title="${esc(name)}"><i></i><span>${esc(name)}</span></button>`).join('');

    $('fGames').innerHTML = d.games.map((g, i) => `<span>${esc(g)} <button type="button" data-game-del="${i}" aria-label="شيل">✕</button></span>`).join('')
      + (d.games.length < 6 ? '<input id="fGameNew" maxlength="24" placeholder="+ أضف (Enter)">' : '');
    $('fStats').innerHTML = d.stats.map(([n, v], i) => `<div class="adm-srow">
      <input data-stat-name="${i}" maxlength="16" value="${esc(n)}" placeholder="مثلاً: 😴 نوّام">
      <span class="adm-sc">${STICKER_COLORS.map((c, k) => `<button type="button" data-stat-color="${i}" data-k="${k}" style="--sb:${c}" class="${stickerColor(v, i) === c ? 'on' : ''}" aria-label="لون ${k + 1}"></button>`).join('')}</span>
      <button type="button" data-stat-del="${i}" aria-label="شيل">✕</button></div>`).join('');
    $('addStat').hidden = d.stats.length >= 5;

    $('admPreview').innerHTML = cardHtml({ ...d, name: d.name || 'الاسم', owner: acc?.owner }, 'lg');
    // The group link: one link for everyone.
    $('admGroupOn').hidden = !this.group;
    $('admGroupMake').hidden = Boolean(this.group);
    if (this.group) {
      const url = `${location.origin}/شلة/${this.group}`;
      $('admGroupUrl').textContent = `${location.host}/\u2068شلة\u2069/${this.group}`;
      $('admGroupUrl').dataset.url = url;
      $('admGroupWa').href = `https://wa.me/?text=${encodeURIComponent(`ادخلوا DISAUD من هنا، وكل واحد يختار اسمه 👇\n${url}`)}`;
    }

    $('admLink').hidden = !acc;
    if (acc) {
      const url = `${location.origin}/دخول/${acc.token}`;
      $('admLinkTitle').textContent = acc.owner ? 'رابطك (لأجهزتك الثانية)' : `رابط ${acc.name} الخاص`;
      // The Arabic word is isolated so the link reads left to right.
      $('admLinkUrl').textContent = `${location.host}/\u2068دخول\u2069/${acc.token}`;
      $('admLinkUrl').dataset.url = url;
      $('admWa').href = `https://wa.me/?text=${encodeURIComponent(url)}`;
      $('admRelink').hidden = acc.owner;
      $('admSeen').textContent = acc.owner ? '' : acc.seen ? `✓ فتحه ${new Date(acc.seen).toLocaleDateString('ar-SA', { day: 'numeric', month: 'long' })}` : '⏳ ما فتحه للحين · المفاجأة ما انكشفت';
      $('admSeen').classList.toggle('in', Boolean(acc.seen));
    }
  }

  async pick(kind) {
    const file = await pickPicture();
    if (!file) return;
    const blob = await cropPicture(file, kind);
    if (!blob) return;
    try {
      const id = await this.upload(blob);
      this.draft[kind] = id;
      this.change();
    } catch {
      this.toast('ما قدرت أرفع الصورة. جرّب صورة ثانية.', { error: true });
    }
  }

  save() {
    const d = this.draft;
    d.name = $('fName').value.trim();
    if (!d.name) { $('fName').focus(); return this.toast('اكتب اسمه أول.', { error: true }); }
    this.send({ t: 'acct', op: 'save', id: this.sel, from: this.sel ? null : this.from, card: d });
    $('admSave').disabled = true;
  }

  onSaved(m) {
    $('admSave').disabled = false;
    this.dirty = false;
    this.sel = m.id;
    this.from = null;
    if (m.fresh) this.toast('انضاف! أرسل له رابطه 👇');
    this.render();
  }

  onError(m) {
    $('admSave').disabled = false;
    this.toast(m.code === 'too_many' ? 'وصلت للحد (١٠٠ حساب).' : 'اكتب اسمه أول.', { error: true });
  }

  bind() {
    $('adminClose').onclick = () => this.close();
    $('adminDlg').addEventListener('cancel', (e) => { e.preventDefault(); this.close(); });
    $('admAdd').onclick = () => this.select(null);
    $('admRows').onclick = (e) => {
      const b = e.target.closest('[data-acc]');
      if (b) this.select(b.dataset.acc);
    };
    $('admLegacy').onclick = (e) => {
      const b = e.target.closest('[data-legacy]');
      if (!b) return;
      this.from = this.from === b.dataset.legacy ? null : b.dataset.legacy;
      if (this.from && !$('fName').value.trim()) {
        $('fName').value = this.draft.name = this.legacy.find((p) => p.id === this.from)?.name || '';
      }
      this.change();
    };
    const field = (id, key) => $(id).addEventListener('input', (e) => { this.draft[key] = e.target.value; this.change(); });
    field('fName', 'name');
    field('fNick', 'nick');
    field('fTag', 'tag');
    field('fPhotoFrame', 'photoFrame');
    field('fCardFrame', 'cardFrame');
    field('fRole', 'role');
    field('fQuote', 'quote');
    field('fEmoji', 'emoji');
    field('fColor', 'color');
    field('fNameFont', 'nameFont');
    field('fEffect', 'effect');
    // picking an effect shows it straight away on the preview
    $('fEffect').addEventListener('change', () => { $('fEffectPlay').disabled = !this.draft.effect; setTimeout(() => playFx($('admPreview'), this.draft.effect), 60); });
    $('fEffectPlay').addEventListener('click', () => playFx($('admPreview'), this.draft.effect));
    $('fGames').addEventListener('keydown', (e) => {
      if (e.target.id !== 'fGameNew' || e.key !== 'Enter') return;
      e.preventDefault();
      const v = e.target.value.trim();
      if (!v) return;
      this.draft.games.push(v);
      this.change();
      $('fGameNew')?.focus();
    });
    $('fGames').addEventListener('click', (e) => {
      const b = e.target.closest('[data-game-del]');
      if (!b) return;
      this.draft.games.splice(Number(b.dataset.gameDel), 1);
      this.change();
    });
    $('fStats').addEventListener('input', (e) => {
      const t = e.target;
      if (t.dataset.statName != null) {
        this.draft.stats[Number(t.dataset.statName)][0] = t.value;
        this.dirty = true;
        // Re-rendering would steal the cursor; update the preview and the "not saved" label only.
        $('admPreview').innerHTML = cardHtml({ ...this.draft, name: this.draft.name || 'الاسم' }, 'lg');
        $('admSaved').textContent = 'ما انحفظ';
        $('admSaved').classList.add('dirty');
      }
    });
    $('fStats').addEventListener('click', (e) => {
      const sc = e.target.closest('[data-stat-color]');
      if (sc) { this.draft.stats[Number(sc.dataset.statColor)][1] = Number(sc.dataset.k); this.change(); return; }
      const b = e.target.closest('[data-stat-del]');
      if (!b) return;
      this.draft.stats.splice(Number(b.dataset.statDel), 1);
      this.change();
    });
    $('addStat').onclick = () => {
      this.draft.stats.push(['', this.draft.stats.length % STICKER_COLORS.length]);
      this.change();
      $('fStats').querySelector(`[data-stat-name="${this.draft.stats.length - 1}"]`)?.focus();
    };
    $('upPhotoPick').onclick = () => this.pick('photo');
    $('upBannerPick').onclick = () => this.pick('banner');
    $('upPhotoDel').onclick = () => { this.draft.photo = null; this.change(); };
    $('upBannerDel').onclick = () => { this.draft.banner = null; this.change(); };
    $('upBodyPick').onclick = () => this.pick('bodyImg');
    $('upBodyDel').onclick = () => { this.draft.bodyImg = null; this.change(); };
    $('fBg').addEventListener('click', (e) => {
      const b = e.target.closest('[data-bg]');
      if (!b) return;
      this.draft.bodyBg = b.dataset.bg;
      this.change();
    });
    // Sliding only redraws the preview, so the slider keeps working under the finger.
    this.preview = () => {
      this.dirty = true;
      $('admPreview').innerHTML = cardHtml({ ...this.draft, name: this.draft.name || 'الاسم' }, 'lg');
      $('admSaved').textContent = 'ما انحفظ';
      $('admSaved').classList.add('dirty');
    };
    $('fBodyFade').addEventListener('input', (e) => {
      this.draft.bodyFade = Number(e.target.value);
      this.dirty = true;
      $('fBodyFadeVal').textContent = `${num(e.target.value)}٪`;
      $('admPreview').innerHTML = cardHtml({ ...this.draft, name: this.draft.name || 'الاسم' }, 'lg');
      $('admSaved').textContent = 'ما انحفظ';
      $('admSaved').classList.add('dirty');
    });
    // Colours of the writing: the reset button goes back to how the card looks by itself.
    for (const [id, key] of [['fNameColor', 'nameColor'], ['fNameColor2', 'nameColor2'], ['fTextColor', 'textColor']]) {
      $(id).addEventListener('input', (e) => { this.draft[key] = e.target.value; $(`${id}Reset`).hidden = false; this.preview(); });
      $(`${id}Reset`).onclick = () => { this.draft[key] = ''; this.fill(); this.change(); };
    }
    $('fFrameW').addEventListener('input', (e) => {
      this.draft.frameW = Number(e.target.value);
      $('fFrameWVal').textContent = num(e.target.value);
      this.preview();
    });
    $('admSave').onclick = () => this.save();
    $('admDelete').onclick = () => {
      const acc = this.accounts.find((a) => a.id === this.sel);
      if (!acc || !this.ask(`تحذف حساب ${acc.name}؟ رابطه يوقف ويطلع من الموقع.`)) return;
      this.dirty = false;
      this.send({ t: 'acct', op: 'delete', id: acc.id });
      this.sel = null;
    };
    $('admCopy').onclick = async () => {
      try { await navigator.clipboard.writeText($('admLinkUrl').dataset.url); this.toast('انتسخ الرابط ✓'); } catch { this.toast('ما قدرت أنسخ. انسخه بيدك.', { error: true }); }
    };
    $('admGroupCopy').onclick = async () => {
      try { await navigator.clipboard.writeText($('admGroupUrl').dataset.url); this.toast('انتسخ رابط الشلة ✓'); } catch { this.toast('ما قدرت أنسخ. انسخه بيدك.', { error: true }); }
    };
    $('admGroupMake').onclick = () => this.send({ t: 'acct', op: 'group-new' });
    $('admGroupNew').onclick = () => {
      if (!this.ask('تسوي رابط شلة جديد؟ القديم يوقف (اللي دخلوا قبل يبقون داخلين).')) return;
      this.send({ t: 'acct', op: 'group-new' });
    };
    $('admGroupOff').onclick = () => {
      if (!this.ask('توقف رابط الشلة؟ اللي دخلوا قبل يبقون داخلين، بس محد يقدر يدخل منه بعدها.')) return;
      this.send({ t: 'acct', op: 'group-off' });
    };
    $('admRelink').onclick = () => {
      const acc = this.accounts.find((a) => a.id === this.sel);
      if (!acc || !this.ask(`تسوي رابط جديد لـ ${acc.name}؟ الرابط القديم يوقف، وأي جهاز دخل فيه يطلع.`)) return;
      this.send({ t: 'acct', op: 'relink', id: acc.id });
    };
  }
}
