/* Journaling Bible — plain JS, no build step.
 *
 * Coordinates: every stroke point is stored in "page units": CSS pixels of the
 * fixed 840px-wide page, origin at the page's top-left corner. The page is
 * scaled to fit the screen with a CSS transform, so the stored numbers never
 * depend on screen size or orientation.
 */
'use strict';

const PAGE_W = 840;
const MIN_PAGE_H = 1180;
const LAYOUT_VERSION = 1;
const POETRY = new Set(['Job', 'Psalm', 'Proverbs', 'Ecclesiastes', 'Song of Solomon', 'Lamentations']);

const TOOLS = {
  pen: {
    colors: ['#2a251f', '#1f3d7a', '#9b2c2c', '#2f6b3f', '#6b4a9b'],
    sizes: [1, 2, 3.5, 6], // 1 = extra fine, for detail work when zoomed in
  },
  hl: {
    colors: ['#ffe066', '#b5e8a8', '#ffb8cc', '#aad6ff', '#ffcb8f'],
    sizes: [12, 20, 30],
  },
  wc: { // watercolour brush
    colors: ['#5b9bd5', '#e07a9a', '#7fb069', '#e3a63b', '#9a7fc9', '#a0785a'],
    sizes: [10, 18, 30, 50, 80],
  },
  eraser: { colors: [], sizes: [8, 16, 28] },
};

const HEX_RE = /^#[0-9a-f]{6}$/i;

// The full palette: 14 hues from deep to pale, plus browns and greys.
const PALETTE = (() => {
  const hues = [[0, 70], [14, 78], [28, 82], [40, 88], [52, 90], [75, 60], [110, 45], [150, 50],
    [175, 55], [195, 65], [212, 65], [232, 55], [262, 50], [290, 45], [325, 60], [345, 65]];
  const light = [22, 34, 46, 60, 74, 86];
  const rows = light.map((l) => hues.map(([h, sat]) => hsl(h, Math.min(100, sat * 1.2) * (l > 80 ? 0.9 : 1), l)));
  rows.push(['#3b2a1e', '#5a3d2b', '#7a5236', '#9a6b45', '#b8875c', '#d2a77e', '#e6c9a8', '#f1e3cf',
    '#1a1a1a', '#3d3d3d', '#5e5e5e', '#808080', '#a3a3a3', '#c4c4c4', '#dedede', '#ffffff']);
  return rows;
})();
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const f = (n) => { const k = (n + h / 30) % 12; const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0'); };
  return '#' + f(0) + f(8) + f(4);
}

const $ = (id) => document.getElementById(id);
const els = {
  toolbar: $('toolbar'), book: $('book'), chapter: $('chapter'), prev: $('prev'), next: $('next'),
  prev2: $('prev2'), next2: $('next2'), page: $('page'), wrap: $('sheet-wrap'),
  text: $('text'), hl: $('hl-layer'), ink: $('ink-layer'), colors: $('colors'),
  sizes: $('sizes'), undo: $('undo'), redo: $('redo'), clear: $('clear'),
  more: $('more'), menu: $('menu'), palette: $('palette'), pics: $('pic-layer'), sel: $('sel'), stickers: $('stickers'), exp: $('export'), imp: $('import'), loading: $('loading'),
};

let bible = null;          // { books: [{name, chapters: [[verse,...],...]}] }
let cur = { b: 0, c: 0 };  // indices
let strokes = [];          // strokes of the current page
let undoStack = [], redoStack = [];
let scale = 1, fitScale = 1, zoom = 1;
let pageH = MIN_PAGE_H;

const prefs = (() => {
  const saved = safeJSON(localStorage.getItem('jb.prefs'));
  const p = {
    tool: TOOLS[saved.tool] ? saved.tool : 'pen',
    color: Object.fromEntries(['pen', 'hl', 'wc'].map((k) => {
      const v = (saved.color || {})[k];   // older versions saved a swatch number
      return [k, typeof v === 'string' && HEX_RE.test(v) ? v : TOOLS[k].colors[v | 0] || TOOLS[k].colors[0]];
    })),
    recent: Object.assign({ pen: [], hl: [], wc: [] }, saved.recent),
    size: Object.assign({ pen: 2, hl: 1, wc: 1, eraser: 1 }, saved.size),
    v: 2,
  };
  if (saved.size && !saved.v && typeof saved.size.pen === 'number') p.size.pen++; // the extra-fine pen was added in front
  return p;
})();

function safeJSON(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
function savePrefs() { localStorage.setItem('jb.prefs', JSON.stringify(prefs)); }

/* ---------------- IndexedDB ---------------- */
let dbP = null;
function db() {
  if (!dbP) dbP = new Promise((res, rej) => {
    const r = indexedDB.open('journaling-bible', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('pages', { keyPath: 'key' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbP;
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('pages', mode);
    const req = fn(tx.objectStore('pages'));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error);
  });
}
// What gets saved for each mark on the page (drops the live SVG elements).
function cleanStroke(s) {
  if (s.tool === 'pic') return { tool: 'pic', kind: s.kind, src: s.src, x: s.x, y: s.y, w: s.w, h: s.h };
  return { tool: s.tool, color: s.color, size: s.size, pts: s.pts };
}
const pageKey = (b, c) => `${bible.books[b].name} ${c + 1}`;
const getPage = (key) => idb('readonly', (s) => s.get(key));
const getAllPages = () => idb('readonly', (s) => s.getAll());
function putPage(rec) { return idb('readwrite', (s) => s.put(rec)); }

let saveTimer = null, pendingRec = null;
function scheduleSave() {
  pendingRec = { key: pageKey(cur.b, cur.c), book: bible.books[cur.b].name, chapter: cur.c + 1,
    layout: LAYOUT_VERSION, updated: Date.now(),
    strokes: strokes.map(cleanStroke) };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 250);
}
function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  const rec = pendingRec; pendingRec = null;
  if (!rec) return Promise.resolve();
  const p = putPage(rec).catch((e) => alert('Could not save drawing: ' + e));
  p.then(() => scheduleSync(2000));
  return p;
}

/* ---------------- sync with the Mac mini ----------------
 * Every page is copied to the server (see journaling-bible-tools/serve.py).
 * Per page, the copy with the newest `updated` time wins, in both directions,
 * so a new iPad or a fresh install gets everything back automatically. */
let syncTimer = null, syncing = false, syncAgain = false;
const syncState = { ok: null, last: null, waiting: 0, error: '' };

function scheduleSync(ms) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, ms);
}
const apiUrl = (key) => 'api/pages/' + encodeURIComponent(key);
const cleanRec = (r) => ({ key: r.key, book: r.book, chapter: r.chapter, layout: r.layout, updated: r.updated,
  strokes: r.strokes.map(cleanStroke) });

async function sync() {
  if (!bible || syncState.off) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  clearTimeout(syncTimer);
  let waiting = 0;
  try {
    await flushSave();
    const res = await fetch('api/pages', { cache: 'no-store' });
    if (res.status === 404 || res.status === 405) { syncState.off = true; return; } // no sync server here (e.g. the website)
    if (!res.ok) throw new Error('Mac mini replied ' + res.status);
    const remote = new Map((await res.json()).map((r) => [r.key, r.updated]));
    const local = new Map((await getAllPages()).map((r) => [r.key, r]));
    const curKey = pageKey(cur.b, cur.c);
    let reloadCurrent = false;

    // Pull pages that are newer on the Mac.
    for (const [key, updated] of remote) {
      const mine = local.get(key);
      if (mine && mine.updated >= updated) continue;
      const r = await fetch(apiUrl(key), { cache: 'no-store' });
      if (!r.ok) continue;
      const rec = await r.json();
      await putPage(rec);
      if (key === curKey) reloadCurrent = true;
    }
    // Push pages that are newer here.
    for (const [key, rec] of local) {
      if ((remote.get(key) || 0) >= rec.updated) continue;
      waiting++;
      const r = await fetch(apiUrl(key), {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cleanRec(rec)),
      });
      if (r.ok) { waiting--; continue; }
      if (r.status === 409) { // the Mac has a newer copy of this page
        await putPage(await r.json());
        if (key === curKey) reloadCurrent = true;
        waiting--;
        continue;
      }
      throw new Error('Mac mini replied ' + r.status);
    }
    if (reloadCurrent && !active && !pendingRec) {
      const rec = await getPage(curKey);
      strokes = (rec && rec.strokes) || [];
      undoStack = []; redoStack = [];
      renderAll(); updateHistoryButtons();
    }
    Object.assign(syncState, { ok: true, last: new Date(), waiting: 0, error: '' });
  } catch (e) {
    Object.assign(syncState, { ok: false, waiting, error: navigator.onLine === false ? 'offline' : e.message });
    scheduleSync(60000); // try again in a minute
  } finally {
    syncing = false;
    showSyncState();
    if (syncAgain) { syncAgain = false; scheduleSync(500); }
  }
}

function showSyncState() {
  const el = document.getElementById('sync-status');
  els.more.classList.toggle('unsynced', syncState.ok === false && !syncState.off);
  if (!el) return;
  el.hidden = !!syncState.off;
  if (syncState.ok === null) el.textContent = 'Checking the Mac mini…';
  else if (syncState.ok) el.textContent = 'All drawings are backed up to the Mac mini (last checked ' +
    syncState.last.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + ').';
  else el.textContent = 'Can\'t reach the Mac mini right now (' + syncState.error + '). Drawings are safe on this iPad and will be copied over when it\'s reachable.';
}

/* ---------------- text ---------------- */
function esc(s) {
  return s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
}

function renderText() {
  const book = bible.books[cur.b];
  const verses = book.chapters[cur.c];
  const parts = [];
  verses.forEach((v, i) => {
    if (!v) return; // verses omitted by the BSB (e.g. Matthew 17:21)
    parts.push(`<span class="verse"><span class="vn">${i + 1}</span>${esc(v)}</span>`);
  });
  els.text.className = POETRY.has(book.name) ? 'poetry' : '';
  els.text.innerHTML =
    `<h1>${esc(book.name)} <span class="num">${cur.c + 1}</span></h1>` +
    `<div class="sub">Chapter ${cur.c + 1} of ${book.chapters.length}</div>` +
    `<p>${parts.join(' ')}</p>`;
  // Printed-Bible running header and page number (decoration only, outside the text flow).
  const lastVerse = verses.length;
  $('runhead').innerHTML = `<span>${esc(book.name)} ${cur.c + 1}:1–${lastVerse}</span><span class="rh-right">Notes</span>`;
  $('folio').textContent = `${cur.c + 1}`;
}

function layoutPage() {
  pageH = Math.max(MIN_PAGE_H, Math.ceil(els.text.offsetHeight));
  // Journaling lines in the margin, placed on the baselines of the Bible text.
  const para = els.text.querySelector('p');
  if (para) {
    const probe = document.createElement('span');
    probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
    para.prepend(probe);
    const baseline = probe.offsetTop; // relative to #text, which starts at the page top
    probe.remove();
    $('margin-lines').style.top = (baseline + 4 - 30) + 'px';
  }
  els.page.style.height = pageH + 'px';
  els.hl.setAttribute('viewBox', `0 0 ${PAGE_W} ${pageH}`);
  els.ink.setAttribute('viewBox', `0 0 ${PAGE_W} ${pageH}`);
  els.pics.setAttribute('viewBox', `0 0 ${PAGE_W} ${pageH}`);
  fitToScreen();
}

function fitToScreen() {
  const vw = document.documentElement.clientWidth;
  const LEFT = 40;  // the page folded back on the left (decoration)
  const EDGE = 32;  // leather showing round the pages: about 1/4 inch on an iPad
  const avail = Math.min(vw, 1200) - 2 * EDGE - LEFT - 16;
  fitScale = Math.max(0.35, avail / PAGE_W);
  scale = fitScale * zoom;
  els.page.style.transform = `scale(${scale})`;
  els.page.style.setProperty('--inv', 1 / scale); // keeps picture handles finger-sized
  els.wrap.style.width = PAGE_W * scale + 'px';
  if (zoom > 1.001) { // zoomed in: the book is wider than the screen, so it scrolls sideways too
    $('viewport').style.width = Math.max(vw, PAGE_W * scale + LEFT + 2 * EDGE + 64) + 'px';
    els.wrap.style.marginLeft = LEFT + EDGE + 24 + 'px';
    els.wrap.style.left = '0px';
  } else {
    $('viewport').style.width = '';
    els.wrap.style.marginLeft = '';
    els.wrap.style.left = LEFT / 2 + 'px'; // keep the book centred
  }
  $('zoom-level').textContent = Math.round(zoom * 100) + '%';
  els.wrap.style.height = pageH * scale + 'px';
  sizeStitching();
  document.getElementById('bottom-nav').style.maxWidth = PAGE_W * fitScale + 'px';
}

// The stitched seam round the leather cover, sized to the cover each time it changes.
function sizeStitching() {
  const cover = $('cover'), svg = $('stitch');
  const w = cover.offsetWidth, h = cover.offsetHeight;
  if (!w || !h) return;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const set = (cls, inset, dy) => {
    const r = svg.querySelector('.' + cls);
    r.setAttribute('x', inset); r.setAttribute('y', inset + dy);
    r.setAttribute('width', w - 2 * inset); r.setAttribute('height', h - 2 * inset);
    r.setAttribute('rx', Math.max(4, 30 - inset)); r.setAttribute('ry', Math.max(4, 30 - inset));
  };
  set('deboss', 19, 0);
  set('channel', 11, 0.6);
  set('thread-shadow', 11, 1);
  set('thread', 11, 0);
}

/* ---------------- stroke rendering ---------------- */
const SVGNS = 'http://www.w3.org/2000/svg';
const r1 = (n) => Math.round(n * 10) / 10;

function penWidths(s) {
  const p = s.pts, out = [];
  let w = null;
  for (let i = 2; i < p.length; i += 3) {
    const wc = s.tool === 'wc';
    const target = s.size * (wc ? 0.45 + 0.8 * p[i] : 0.3 + 1.1 * p[i]);
    const k = wc ? 0.85 : 0.65; // the brush changes width more slowly than the pen
    w = w === null ? target : w * k + target * (1 - k);
    out.push(w);
  }
  return out;
}

// Filled outline for a pressure-sensitive pen stroke.
function penPath(s) {
  const p = s.pts, n = p.length / 3;
  const W = penWidths(s);
  const X = (i) => p[i * 3], Y = (i) => p[i * 3 + 1];
  if (n === 1) {
    const r = Math.max(0.6, W[0] / 2);
    return `M${r1(X(0) - r)} ${r1(Y(0))}a${r1(r)} ${r1(r)} 0 1 0 ${r1(2 * r)} 0a${r1(r)} ${r1(r)} 0 1 0 ${r1(-2 * r)} 0Z`;
  }
  const L = [], R = [];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    let dx = X(b) - X(a), dy = Y(b) - Y(a);
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len, r = Math.max(0.4, W[i] / 2);
    L.push([X(i) + nx * r, Y(i) + ny * r]);
    R.push([X(i) - nx * r, Y(i) - ny * r]);
  }
  const side = (pts) => {
    let d = '';
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
      d += `Q${r1(pts[i][0])} ${r1(pts[i][1])} ${r1(mx)} ${r1(my)}`;
    }
    const last = pts[pts.length - 1];
    return d + `L${r1(last[0])} ${r1(last[1])}`;
  };
  const rEnd = r1(Math.max(0.4, W[n - 1] / 2)), rStart = r1(Math.max(0.4, W[0] / 2));
  const Rrev = R.slice().reverse();
  return `M${r1(L[0][0])} ${r1(L[0][1])}` + side(L) +
    `A${rEnd} ${rEnd} 0 0 0 ${r1(Rrev[0][0])} ${r1(Rrev[0][1])}` + side(Rrev) +
    `A${rStart} ${rStart} 0 0 0 ${r1(L[0][0])} ${r1(L[0][1])}Z`;
}

// Centre-line path for the highlighter (constant width, like a real one).
function linePath(s) {
  const p = s.pts;
  if (p.length === 3) return `M${p[0]} ${p[1]}l0.01 0`;
  let d = `M${p[0]} ${p[1]}`;
  for (let i = 3; i < p.length - 3; i += 3) {
    const mx = (p[i] + p[i + 3]) / 2, my = (p[i + 1] + p[i + 4]) / 2;
    d += `Q${p[i]} ${p[i + 1]} ${r1(mx)} ${r1(my)}`;
  }
  return d + `L${p[p.length - 3]} ${p[p.length - 2]}`;
}

// Watercolour strokes are a <g> holding the brush shape plus an invisible box
// that gives the soft-edge filter room to spread past the stroke.
function makeWash(s, live) {
  const g = document.createElementNS(SVGNS, 'g');
  const pad = document.createElementNS(SVGNS, 'rect');
  pad.setAttribute('fill', 'none');
  const path = document.createElementNS(SVGNS, 'path');
  path.setAttribute('fill', s.color);
  g.append(pad, path);
  g.setAttribute('opacity', '0.6');
  s._el = g; s._path = path; s._pad = pad;
  updateEl(s, live);
  return g;
}
function updateEl(s, live) {
  if (s.tool !== 'wc') { s._el.setAttribute('d', s.tool === 'hl' ? linePath(s) : penPath(s)); return; }
  s._path.setAttribute('d', penPath(s));
  const p = s.pts, m = s.size * 1.5 + 14;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
  s._pad.setAttribute('x', r1(x0 - m)); s._pad.setAttribute('y', r1(y0 - m));
  s._pad.setAttribute('width', r1(x1 - x0 + 2 * m)); s._pad.setAttribute('height', r1(y1 - y0 + 2 * m));
  s._el.setAttribute('filter', live ? 'url(#wc-live)' : 'url(#wc)');
}

// Photos get a thin white border and a soft shadow; stickers are drawn as they are.
function makePic(s) {
  const g = document.createElementNS(SVGNS, 'g');
  if (s.kind === 'photo') {
    const f = document.createElementNS(SVGNS, 'rect');
    f.setAttribute('class', 'pic-frame');
    g.appendChild(f);
  }
  const img = document.createElementNS(SVGNS, 'image');
  img.setAttribute('href', s.src);
  img.setAttribute('preserveAspectRatio', 'none');
  g.appendChild(img);
  g.classList.add('pic');
  g._stroke = s;
  s._el = g;
  placePic(s);
  return g;
}
function placePic(s) {
  const img = s._el.querySelector('image'), f = s._el.querySelector('rect');
  img.setAttribute('x', s.x); img.setAttribute('y', s.y);
  img.setAttribute('width', s.w); img.setAttribute('height', s.h);
  if (f) {
    const b = Math.max(4, Math.round(s.w * 0.03));
    f.setAttribute('x', s.x - b); f.setAttribute('y', s.y - b);
    f.setAttribute('width', s.w + 2 * b); f.setAttribute('height', s.h + 2 * b);
  }
}

function makeEl(s, live) {
  if (s.tool === 'pic') return makePic(s);
  if (s.tool === 'wc') return makeWash(s, live);
  const el = document.createElementNS(SVGNS, 'path');
  if (s.tool === 'hl') {
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', s.color);
    el.setAttribute('stroke-width', s.size);
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    el.setAttribute('opacity', '0.6');
    el.setAttribute('d', linePath(s));
  } else {
    el.setAttribute('fill', s.color);
    el.setAttribute('d', penPath(s));
  }
  s._el = el;
  return el;
}
const layerFor = (s) => (s.tool === 'pen' ? els.ink : s.tool === 'pic' ? els.pics : els.hl); // highlighter + watercolour sit behind the text

function renderAll() {
  els.hl.replaceChildren();
  els.ink.replaceChildren();
  els.pics.replaceChildren();
  for (const s of strokes) layerFor(s).appendChild(s._el || makeEl(s));
  showSel();
}

/* ---------------- history ---------------- */
function commit(action) {
  undoStack.push(action);
  redoStack = [];
  updateHistoryButtons();
  scheduleSave();
}
function apply(action, reverse) {
  if (action.t === 'add') {
    if (reverse) strokes = strokes.filter((s) => s !== action.stroke);
    else strokes.push(action.stroke);
  } else if (action.t === 'erase' || action.t === 'clear') {
    // action.items: [{stroke, index}] in ascending index order
    if (reverse) for (const it of action.items) strokes.splice(it.index, 0, it.stroke);
    else { const gone = new Set(action.items.map((i) => i.stroke)); strokes = strokes.filter((s) => !gone.has(s)); }
  } else if (action.t === 'edit') { // a picture moved or resized
    Object.assign(action.stroke, reverse ? action.before : action.after);
    placePic(action.stroke);
  }
  renderAll();
}
function undo() { const a = undoStack.pop(); if (!a) return; apply(a, true); redoStack.push(a); updateHistoryButtons(); scheduleSave(); }
function redo() { const a = redoStack.pop(); if (!a) return; apply(a, false); undoStack.push(a); updateHistoryButtons(); scheduleSave(); }
function updateHistoryButtons() {
  els.undo.disabled = !undoStack.length;
  els.redo.disabled = !redoStack.length;
  els.clear.disabled = !strokes.length;
}

/* ---------------- drawing input ---------------- */
let active = null; // { id, stroke, el } or { id, eraser: true, items: [] }

function toPage(e, rect) {
  const r = rect || els.page.getBoundingClientRect();
  return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale];
}
function canDraw(e) { return e.pointerType === 'pen' || e.pointerType === 'mouse'; }
function pressureOf(e) {
  if (e.pointerType !== 'pen') return 0.5;
  return Math.min(1, Math.max(0.05, e.pressure || 0.05));
}

els.page.addEventListener('pointerdown', (e) => {
  if (!canDraw(e) || active) return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  closeMenu();
  if (selected) { selected = null; showSel(); }
  try { els.page.setPointerCapture(e.pointerId); } catch {}
  const [x, y] = toPage(e);
  if (prefs.tool === 'eraser') {
    active = { id: e.pointerId, eraser: true, hits: new Map(), last: [x, y], rect: els.page.getBoundingClientRect() };
    eraseAt(x, y);
    return;
  }
  const t = TOOLS[prefs.tool];
  const stroke = {
    tool: prefs.tool,
    color: prefs.color[prefs.tool] || t.colors[0],
    size: t.sizes[prefs.size[prefs.tool]] || t.sizes[1],
    pts: [r1(x), r1(y), Math.round(pressureOf(e) * 100) / 100],
  };
  active = { id: e.pointerId, stroke, rect: els.page.getBoundingClientRect(), w: null, last: null };
  liveBegin(active);
  liveDraw(active, x, y, stroke.pts[2]);
});

els.page.addEventListener('pointermove', (e) => {
  if (!active || e.pointerId !== active.id) return;
  e.preventDefault();
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  const list = evs.length ? evs : [e];
  for (const ev of list) {
    const [x, y] = toPage(ev, active.rect);
    if (active.eraser) { eraseLine(active.last, [x, y]); active.last = [x, y]; continue; }
    const p = active.stroke.pts, n = p.length;
    if (Math.hypot(x - p[n - 3], y - p[n - 2]) < 0.8) continue;
    const pr = Math.round(pressureOf(ev) * 100) / 100;
    p.push(r1(x), r1(y), pr);
    liveDraw(active, x, y, pr);
  }
});

function endStroke(e) {
  if (!active || e.pointerId !== active.id) return;
  const a = active; active = null;
  if (a.eraser) {
    if (a.hits.size) {
      const items = [...a.hits.values()].sort((x, y) => x.index - y.index);
      strokes = strokes.filter((s) => !a.hits.has(s));
      commit({ t: 'erase', items });
    }
    return;
  }
  const s = a.stroke;
  layerFor(s).appendChild(makeEl(s, false));
  liveClear();
  strokes.push(s);
  commit({ t: 'add', stroke: s });
}
els.page.addEventListener('pointerup', endStroke);
els.page.addEventListener('pointercancel', endStroke);

/* Live ink: while the Pencil is down, the stroke is painted straight onto a
 * screen-sized canvas floating over the page, a few segments at a time. Nothing
 * under it has to be redrawn, so the ink keeps up with the Pencil. When the
 * Pencil lifts, the finished stroke is added to the page as before. */
const live = document.createElement('canvas');
live.id = 'live-ink';
document.body.appendChild(live);
const lctx = live.getContext('2d');
function liveBegin(a) {
  const dpr = devicePixelRatio || 1, W = innerWidth, H = innerHeight;
  if (live.width !== Math.round(W * dpr) || live.height !== Math.round(H * dpr)) {
    live.width = Math.round(W * dpr); live.height = Math.round(H * dpr);
    live.style.width = W + 'px'; live.style.height = H + 'px';
  }
  lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  lctx.clearRect(0, 0, W, H);
  const t = a.stroke.tool;
  lctx.strokeStyle = lctx.fillStyle = a.stroke.color;
  lctx.lineCap = 'round'; lctx.lineJoin = 'round';
  live.style.opacity = t === 'pen' ? 1 : 0.6;
  live.style.mixBlendMode = t === 'pen' ? 'normal' : 'multiply';
  live.style.filter = t === 'wc' ? `blur(${(1.4 * scale).toFixed(2)}px)` : 'none';
}
function liveDraw(a, x, y, pr) {
  const s = a.stroke, wc = s.tool === 'wc';
  let w;
  if (s.tool === 'hl') w = s.size;
  else { // same pressure smoothing as penWidths()
    const target = s.size * (wc ? 0.45 + 0.8 * pr : 0.3 + 1.1 * pr), k = wc ? 0.85 : 0.65;
    w = a.w = a.w === null ? target : a.w * k + target * (1 - k);
  }
  const cx = a.rect.left + x * scale, cy = a.rect.top + y * scale;
  lctx.lineWidth = Math.max(0.5, w * scale);
  lctx.beginPath();
  if (a.last) { lctx.moveTo(a.last[0], a.last[1]); lctx.lineTo(cx, cy); }
  else { lctx.moveTo(cx, cy); lctx.lineTo(cx + 0.01, cy); } // a dot
  lctx.stroke();
  a.last = [cx, cy];
}
function liveClear() { lctx.clearRect(0, 0, live.width, live.height); }

// Stop the Pencil from scrolling the page (fingers still scroll).
function blockStylusTouch(e) {
  for (const t of e.changedTouches) if (t.touchType === 'stylus') { e.preventDefault(); return; }
}
els.page.addEventListener('touchstart', blockStylusTouch, { passive: false });
els.page.addEventListener('touchmove', blockStylusTouch, { passive: false });

/* eraser: removes whole strokes it touches */
function bbox(s) {
  if (s._bb) return s._bb;
  const p = s.pts; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < p.length; i += 3) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
  return (s._bb = [x0, y0, x1, y1]);
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function eraseLine(a, b) {
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 3));
  for (let i = 1; i <= steps; i++) eraseAt(a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps);
}
function eraseAt(x, y) {
  const rad = TOOLS.eraser.sizes[prefs.size.eraser] || 16;
  for (let i = strokes.length - 1; i >= 0; i--) {
    const s = strokes[i];
    if (active.hits.has(s) || s.tool === 'pic') continue;
    const pad = rad + s.size * (s.tool === 'wc' ? 0.65 : 0.5), bb = bbox(s);
    if (x < bb[0] - pad || x > bb[2] + pad || y < bb[1] - pad || y > bb[3] + pad) continue;
    const p = s.pts;
    let hit = p.length === 3 && Math.hypot(x - p[0], y - p[1]) <= pad;
    for (let j = 3; !hit && j < p.length; j += 3) {
      if (segDist(x, y, p[j - 3], p[j - 2], p[j], p[j + 1]) <= pad) hit = true;
    }
    if (hit) {
      active.hits.set(s, { stroke: s, index: i }); // strokes array is untouched until the gesture ends
      s._el && s._el.remove();
    }
  }
}

/* ---------------- toolbar ---------------- */
function buildToolbar() {
  document.querySelectorAll('.tool').forEach((b) =>
    b.classList.toggle('on', b.dataset.tool === prefs.tool));
  const t = TOOLS[prefs.tool];
  const cur = prefs.color[prefs.tool];
  const quick = t.colors.includes(cur) || !cur ? t.colors : [cur, ...t.colors.slice(0, -1)];
  els.colors.replaceChildren(...quick.map((c) => swatch(c, c === cur, () => pickColor(c))));
  if (t.colors.length) {
    const more = document.createElement('button');
    more.className = 'swatch rainbow' + (els.palette.hidden ? '' : ' on');
    more.id = 'palette-btn';
    more.setAttribute('aria-label', 'More colours');
    more.innerHTML = '<span></span>';
    more.onclick = (e) => { e.stopPropagation(); togglePalette(); };
    els.colors.appendChild(more);
  }
  els.colors.style.display = t.colors.length ? '' : 'none';
  els.sizes.replaceChildren(...t.sizes.map((sz, i) => {
    const b = document.createElement('button');
    b.className = 'size' + (i === prefs.size[prefs.tool] ? ' on' : '');
    b.setAttribute('aria-label', (prefs.tool === 'pen' ? ['Extra fine', 'Thin', 'Medium', 'Thick'] : ['Thin', 'Medium', 'Thick', 'Extra thick', 'Huge'])[i]);
    const d = prefs.tool === 'pen' ? [3, 5, 8, 12][i] : prefs.tool === 'wc' ? [6, 11, 16, 22, 28][i] : 6 + i * 6;
    const col = prefs.tool === 'eraser' ? 'transparent' : prefs.color[prefs.tool];
    const border = prefs.tool === 'eraser' ? 'box-shadow: inset 0 0 0 1.5px #8a8174;' : '';
    b.innerHTML = `<span style="width:${d}px;height:${d}px;background:${col};${border}"></span>`;
    b.onclick = () => { prefs.size[prefs.tool] = i; savePrefs(); buildToolbar(); };
    return b;
  }));
}
document.querySelectorAll('.tool').forEach((b) => b.addEventListener('click', () => {
  prefs.tool = b.dataset.tool; savePrefs();
  if (!TOOLS[prefs.tool].colors.length) els.palette.hidden = true;
  buildToolbar();
  if (!els.palette.hidden) buildPalette();
}));

function swatch(c, on, onclick) {
  const b = document.createElement('button');
  b.className = 'swatch' + (on ? ' on' : '');
  b.setAttribute('aria-label', 'Colour ' + c);
  b.innerHTML = `<span style="background:${c}"></span>`;
  b.onclick = onclick;
  return b;
}
function pickColor(c, { keepOpen = false } = {}) {
  const k = prefs.tool;
  prefs.color[k] = c;
  if (!TOOLS[k].colors.includes(c)) prefs.recent[k] = [c, ...prefs.recent[k].filter((x) => x !== c)].slice(0, 8);
  savePrefs();
  if (!keepOpen) els.palette.hidden = true;
  buildToolbar();
  if (!els.palette.hidden) buildPalette();
}
function togglePalette() {
  els.palette.hidden = !els.palette.hidden;
  if (!els.palette.hidden) { closeMenu(); els.stickers.hidden = true; buildPalette(); }
  buildToolbar();
}
function buildPalette() {
  const k = prefs.tool, cur = prefs.color[k];
  const name = { pen: 'Pen', hl: 'Highlighter', wc: 'Watercolour' }[k];
  const head = document.createElement('p');
  head.className = 'pal-title';
  head.textContent = name + ' colours';
  const grid = document.createElement('div');
  grid.className = 'pal-grid';
  PALETTE.flat().forEach((c) => grid.appendChild(swatch(c, c === cur, () => pickColor(c))));
  const parts = [head, grid];
  if (prefs.recent[k].length) {
    const lab = document.createElement('p'); lab.className = 'pal-label'; lab.textContent = 'Recent';
    const row = document.createElement('div'); row.className = 'pal-row';
    prefs.recent[k].forEach((c) => row.appendChild(swatch(c, c === cur, () => pickColor(c))));
    parts.push(lab, row);
  }
  const custom = document.createElement('label');
  custom.className = 'menu-btn pal-custom';
  custom.innerHTML = `<span class="pal-wheel"></span>Pick any colour…<input type="color" value="${cur}">`;
  const input = custom.querySelector('input');
  input.oninput = () => { prefs.color[k] = input.value; savePrefs(); buildToolbar(); };
  input.onchange = () => pickColor(input.value.toLowerCase(), { keepOpen: true });
  parts.push(custom);
  els.palette.replaceChildren(...parts);
}
document.addEventListener('click', (e) => {
  if (!els.palette.hidden && !els.palette.contains(e.target) && !e.target.closest('#palette-btn')) {
    els.palette.hidden = true; buildToolbar();
  }
});
els.undo.onclick = undo;
els.redo.onclick = redo;
els.clear.onclick = () => {
  if (!strokes.length) return;
  const name = `${bible.books[cur.b].name} ${cur.c + 1}`;
  if (!confirm(`Clear all writing, highlights and pictures on ${name}?\n\nYou can still press Undo straight afterwards.`)) return;
  const items = strokes.map((stroke, index) => ({ stroke, index }));
  strokes = [];
  renderAll();
  commit({ t: 'clear', items });
};

/* ---------------- navigation ---------------- */
function fillPickers() {
  els.book.replaceChildren(...bible.books.map((b, i) => new Option(b.name === 'Psalm' ? 'Psalms' : b.name, i)));
}
function fillChapters() {
  const n = bible.books[cur.b].chapters.length;
  els.chapter.replaceChildren(...Array.from({ length: n }, (_, i) => new Option(i + 1, i)));
}

let loadToken = 0, turnDir = 0;
async function go(b, c, { keepScroll = false } = {}) {
  flushSave();
  const token = ++loadToken;
  cur = { b, c };
  localStorage.setItem('jb.last', JSON.stringify({ book: bible.books[b].name, chapter: c + 1 }));
  els.book.value = b;
  fillChapters();
  els.chapter.value = c;
  els.prev.disabled = els.prev2.disabled = b === 0 && c === 0;
  const lastB = bible.books.length - 1;
  els.next.disabled = els.next2.disabled = b === lastB && c === bible.books[lastB].chapters.length - 1;

  strokes = []; undoStack = []; redoStack = []; selected = null;
  renderText();
  renderAll();
  layoutPage();
  if (!keepScroll) window.scrollTo(0, 0);
  if (turnDir) { // gentle page-turn when moving between chapters
    els.wrap.classList.remove('turn-next', 'turn-prev');
    void els.wrap.offsetWidth;
    els.wrap.classList.add(turnDir > 0 ? 'turn-next' : 'turn-prev');
    turnDir = 0;
  }
  updateHistoryButtons();

  let rec = null;
  try { rec = await getPage(pageKey(b, c)); } catch (e) { console.error(e); }
  if (token !== loadToken) return;
  strokes = (rec && rec.strokes) || [];
  renderAll();
  updateHistoryButtons();
}
function step(dir) {
  let { b, c } = cur;
  c += dir;
  if (c < 0) { if (b === 0) return; b--; c = bible.books[b].chapters.length - 1; }
  else if (c >= bible.books[b].chapters.length) { if (b === bible.books.length - 1) return; b++; c = 0; }
  turnDir = dir;
  go(b, c);
}
els.prev.onclick = els.prev2.onclick = () => step(-1);
els.next.onclick = els.next2.onclick = () => step(1);
els.book.onchange = () => go(+els.book.value, 0);
els.chapter.onchange = () => go(cur.b, +els.chapter.value);

/* ---------------- backup menu ---------------- */
function closeMenu() { els.menu.hidden = true; }
els.more.onclick = (e) => { e.stopPropagation(); els.menu.hidden = !els.menu.hidden; if (!els.menu.hidden) { els.palette.hidden = true; els.stickers.hidden = true; buildToolbar(); showSyncState(); sync(); } };
document.addEventListener('click', (e) => { if (!els.menu.contains(e.target) && e.target !== els.more) closeMenu(); });

els.exp.onclick = async () => {
  flushSave();
  const pages = (await getAllPages()).filter((p) => p.strokes && p.strokes.length);
  const clean = pages.map((p) => ({ ...p, strokes: p.strokes.map(cleanStroke) }));
  const blob = new Blob([JSON.stringify({ app: 'journaling-bible', version: 1, exported: new Date().toISOString(), pages: clean })], { type: 'application/json' });
  const name = `journaling-bible-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); closeMenu(); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  closeMenu();
};
els.imp.onchange = async () => {
  const f = els.imp.files[0]; els.imp.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'journaling-bible' || !Array.isArray(data.pages)) throw new Error('This is not a Journaling Bible backup.');
    if (!confirm(`Restore ${data.pages.length} page(s) from this backup? Pages in the backup will replace the same pages here.`)) return;
    const now = Date.now();
    for (const p of data.pages) await putPage({ ...p, updated: now }); // newest, so it syncs to the Mac too
    scheduleSync(200);
    closeMenu();
    go(cur.b, cur.c, { keepScroll: true });
    alert('Backup restored.');
  } catch (e) { alert('Could not restore: ' + e.message); }
};

/* ---------------- pictures and stickers ----------------
 * A picture is saved like a stroke: { tool:'pic', kind:'photo'|'sticker', src, x, y, w, h }
 * in page units. Tap one with a finger to select it; then drag it (finger or Pencil),
 * use the corner to resize, or × to remove it. */
let selected = null;
const STICKERS = ['✝️', '🕊️', '🙏', '📖', '❤️', '💛', '💜', '🤍', '✨', '⭐', '☀️', '🌙', '🌈', '☁️', '🔥', '💧',
  '🌊', '⛰️', '🌸', '🌷', '🌹', '🌻', '🌼', '💐', '🌿', '🍃', '🌾', '🌳', '🍇', '🍞', '🐑', '🦁',
  '🐟', '🦋', '🐝', '🕯️', '👑', '🗝️', '⚓', '🎵', '💡', '🎀', '🫶', '🌍'];

function showSel() {
  if (selected && !strokes.includes(selected)) selected = null;
  els.sel.hidden = !selected;
  if (!selected) return;
  Object.assign(els.sel.style, { left: selected.x + 'px', top: selected.y + 'px', width: selected.w + 'px', height: selected.h + 'px' });
}
function selectPic(s) { selected = s; closePopovers(); showSel(); }

// Finger tap on a picture selects it (a finger drag still scrolls).
let tapStart = null;
els.pics.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  const g = e.target.closest('.pic');
  if (g) tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now(), s: g._stroke };
});
els.pics.addEventListener('pointerup', (e) => {
  const t = tapStart; tapStart = null;
  if (!t || t.id !== e.pointerId) return;
  if (Date.now() - t.t < 500 && Math.hypot(e.clientX - t.x, e.clientY - t.y) < 12) selectPic(t.s);
});
els.pics.addEventListener('pointercancel', () => { tapStart = null; });
// Tapping anywhere else lets go of the picture.
document.addEventListener('pointerdown', (e) => {
  if (selected && !els.sel.contains(e.target) && !e.target.closest('.pic')) { selected = null; showSel(); }
});

let drag = null;
els.sel.addEventListener('pointerdown', (e) => {
  if (!selected || drag) return;
  e.stopPropagation(); e.preventDefault();
  const s = selected, part = e.target.closest('[data-part]')?.dataset.part || 'move';
  if (part === 'delete') {
    const index = strokes.indexOf(s);
    strokes.splice(index, 1); selected = null;
    renderAll(); commit({ t: 'erase', items: [{ stroke: s, index }] });
    return;
  }
  try { els.sel.setPointerCapture(e.pointerId); } catch {}
  const [x, y] = toPage(e);
  drag = { id: e.pointerId, part, x, y, before: { x: s.x, y: s.y, w: s.w, h: s.h } };
});
els.sel.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  e.preventDefault();
  const s = selected, b = drag.before, [x, y] = toPage(e);
  if (drag.part === 'resize') {
    const w = Math.max(40, Math.min(PAGE_W, b.w + (x - drag.x)));
    s.w = r1(w); s.h = r1(w * b.h / b.w);
  } else {
    s.x = r1(Math.min(PAGE_W - 30, Math.max(30 - s.w, b.x + x - drag.x)));
    s.y = r1(Math.min(pageH - 30, Math.max(30 - s.h, b.y + y - drag.y)));
  }
  placePic(s); showSel();
});
function endDrag(e) {
  if (!drag || e.pointerId !== drag.id) return;
  const s = selected, before = drag.before; drag = null;
  const after = { x: s.x, y: s.y, w: s.w, h: s.h };
  if (after.x !== before.x || after.y !== before.y || after.w !== before.w) commit({ t: 'edit', stroke: s, before, after });
}
els.sel.addEventListener('pointerup', endDrag);
els.sel.addEventListener('pointercancel', endDrag);

// New pictures go in the notes margin, in the middle of what's on screen.
function addPic(kind, src, natW, natH) {
  const w = kind === 'photo' ? 260 : 90;
  const h = r1(w * natH / natW);
  const r = els.page.getBoundingClientRect();
  const midY = (innerHeight / 2 - r.top) / scale;
  const s = { tool: 'pic', kind, src, x: 540 + Math.max(0, (260 - w) / 2), w, h,
    y: r1(Math.min(pageH - h - 20, Math.max(20, midY - h / 2))) };
  makePic(s);
  strokes.push(s);
  renderAll();
  commit({ t: 'add', stroke: s });
  selectPic(s);
}
function stickerSrc(emoji) {
  const c = document.createElement('canvas'); c.width = c.height = 240;
  const x = c.getContext('2d');
  x.font = '190px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(emoji, 120, 132);
  return c.toDataURL('image/png');
}
async function loadPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    const clear = /png|gif|webp/.test(file.type); // keep see-through backgrounds (downloaded stickers)
    addPic(clear ? 'sticker' : 'photo', c.toDataURL(clear ? 'image/png' : 'image/jpeg', 0.85), w, h);
  } catch { alert('Sorry, that picture could not be opened.'); }
  finally { URL.revokeObjectURL(url); }
}
function buildStickers() {
  const grid = document.createElement('div');
  grid.className = 'stk-grid';
  for (const em of STICKERS) {
    const b = document.createElement('button');
    b.className = 'stk'; b.textContent = em; b.setAttribute('aria-label', 'Sticker ' + em);
    b.onclick = () => { els.stickers.hidden = true; const src = stickerSrc(em); addPic('sticker', src, 240, 240); };
    grid.appendChild(b);
  }
  const photo = document.createElement('label');
  photo.className = 'menu-btn pal-custom';
  photo.innerHTML = '<span class="pal-photo">🖼️</span>Add a photo or picture…<input type="file" accept="image/*">';
  const input = photo.querySelector('input');
  input.onchange = () => { const f = input.files[0]; input.value = ''; els.stickers.hidden = true; if (f) loadPhoto(f); };
  const head = document.createElement('p'); head.className = 'pal-title'; head.textContent = 'Stickers & photos';
  const tip = document.createElement('p'); tip.className = 'pal-label';
  tip.textContent = 'Tap a picture on the page with your finger to move it, resize it from the corner, or remove it with ×.';
  els.stickers.replaceChildren(head, photo, grid, tip);
}
function closePopovers() {
  closeMenu();
  els.stickers.hidden = true;
  if (!els.palette.hidden) { els.palette.hidden = true; buildToolbar(); }
}
$('add-pic').onclick = (e) => {
  e.stopPropagation();
  const open = els.stickers.hidden;
  closePopovers();
  if (open) { buildStickers(); els.stickers.hidden = false; }
};
document.addEventListener('click', (e) => {
  if (!els.stickers.hidden && !els.stickers.contains(e.target) && !e.target.closest('#add-pic')) els.stickers.hidden = true;
});

/* ---------------- cover colour ---------------- */
const COVERS = {
  brown:    { name: 'Brown',    c: ['#7a5233', '#5e3d24', '#4d311c'], thread: '#e9d3a4' },
  tan:      { name: 'Tan',      c: ['#b88a5c', '#9a6d43', '#835a35'], thread: '#f6ead2' },
  black:    { name: 'Black',    c: ['#3a3532', '#262220', '#1b1816'], thread: '#d8c7a6' },
  navy:     { name: 'Navy',     c: ['#2f4766', '#22354f', '#18273b'], thread: '#e6dcc4' },
  burgundy: { name: 'Burgundy', c: ['#7a2b33', '#5e1f26', '#48171c'], thread: '#ecd6b0' },
  green:    { name: 'Forest',   c: ['#3f5f44', '#2e4733', '#223626'], thread: '#e8dbb8' },
  teal:     { name: 'Teal',     c: ['#2f6a6e', '#225155', '#193e41'], thread: '#efe3c8' },
  plum:     { name: 'Plum',     c: ['#64405f', '#4b2f47', '#3a2336'], thread: '#eddcc8' },
  rose:     { name: 'Rose',     c: ['#c48a8c', '#a86d70', '#90585c'], thread: '#fbefe6' },
  lavender: { name: 'Lavender', c: ['#9a8bb8', '#7f6f9e', '#695b87'], thread: '#f7f1fb' },
  sage:     { name: 'Sage',     c: ['#93a587', '#77896c', '#627258'], thread: '#f6f2e4' },
  grey:     { name: 'Grey',     c: ['#7d7b78', '#62605d', '#4e4c4a'], thread: '#ece6da' },
};
function applyCover(key) {
  const v = COVERS[key] || COVERS.brown, st = document.documentElement.style;
  st.setProperty('--leather-1', v.c[0]); st.setProperty('--leather-2', v.c[1]); st.setProperty('--leather-3', v.c[2]);
  st.setProperty('--thread', v.thread);
  document.querySelectorAll('#cover-colors .swatch').forEach((b) => b.classList.toggle('on', b.dataset.cover === key));
}
(() => {
  const box = $('cover-colors');
  box.replaceChildren(...Object.entries(COVERS).map(([k, v]) => {
    const b = swatch(v.c[1], false, () => { localStorage.setItem('jb.cover', k); applyCover(k); });
    b.dataset.cover = k; b.setAttribute('aria-label', v.name + ' cover'); b.title = v.name;
    return b;
  }));
  applyCover(COVERS[localStorage.getItem('jb.cover')] ? localStorage.getItem('jb.cover') : 'brown');
})();

/* ---------------- zoom ----------------
 * Two fingers pinch to zoom and drag to move around; one finger still scrolls.
 * Zoom only changes how big the page is drawn, never the page itself, so
 * drawings stay lined up with the words at every zoom. */
const ZOOM_MAX = 5, ZOOM_STEPS = [1, 1.5, 2, 3, 4, 5];
// Change the zoom keeping the page point under (cx, cy) on screen where it is.
function zoomAround(z, cx, cy, px, py) {
  if (px === undefined) { const r = els.page.getBoundingClientRect(); px = (cx - r.left) / scale; py = (cy - r.top) / scale; }
  zoom = Math.min(ZOOM_MAX, Math.max(1, z));
  fitToScreen();
  const r = els.page.getBoundingClientRect();
  window.scrollBy(r.left + px * scale - cx, r.top + py * scale - cy);
}
const mid = () => [innerWidth / 2, (innerHeight + els.toolbar.offsetHeight) / 2];
$('zoom-in').onclick = () => zoomAround(ZOOM_STEPS.find((z) => z > zoom + 0.01) || ZOOM_MAX, ...mid());
$('zoom-out').onclick = () => zoomAround([...ZOOM_STEPS].reverse().find((z) => z < zoom - 0.01) || 1, ...mid());
$('zoom-level').onclick = () => zoomAround(1, ...mid());

let pinch = null;
const fingers = (e) => { const t = [...e.touches].filter((x) => x.touchType !== 'stylus'); return t.length === 2 ? t : null; };
const centre = (t) => [(t[0].clientX + t[1].clientX) / 2, (t[0].clientY + t[1].clientY) / 2];
const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) || 1;
document.addEventListener('touchstart', (e) => {
  const t = fingers(e);
  if (!t || active || drag) return;
  e.preventDefault();
  const m = centre(t), pr = els.page.getBoundingClientRect(), wr = els.wrap.getBoundingClientRect();
  pinch = { d0: spread(t), m0: m, m, k: 1, z0: zoom, wrap: wr,
    px: (m[0] - pr.left) / scale, py: (m[1] - pr.top) / scale };
  els.wrap.style.transformOrigin = '0 0';
  els.wrap.style.willChange = 'transform';
}, { passive: false });
document.addEventListener('touchmove', (e) => {
  if (!pinch) return;
  e.preventDefault();
  const t = fingers(e);
  if (!t) return;
  const p = pinch;
  p.m = centre(t);
  p.k = Math.min(ZOOM_MAX / p.z0, Math.max(1 / p.z0, spread(t) / p.d0));
  // quick preview while the fingers move; the page is redrawn sharply when they lift
  const tx = p.m[0] - p.m0[0] + (p.m0[0] - p.wrap.left) * (1 - p.k);
  const ty = p.m[1] - p.m0[1] + (p.m0[1] - p.wrap.top) * (1 - p.k);
  els.wrap.style.transform = `translate(${tx}px, ${ty}px) scale(${p.k})`;
}, { passive: false });
function endPinch(e) {
  if (!pinch || fingers(e)) return;
  const p = pinch; pinch = null;
  els.wrap.style.transform = ''; els.wrap.style.willChange = '';
  zoomAround(p.z0 * p.k, p.m[0], p.m[1], p.px, p.py);
}
document.addEventListener('touchend', endPinch);
document.addEventListener('touchcancel', endPinch);
// Safari's own page zoom would also enlarge the toolbar, so it is turned off.
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(ev, (e) => e.preventDefault());

// The toolbar stays put at the top, even when the zoomed page scrolls sideways.
new ResizeObserver(() => { document.body.style.paddingTop = els.toolbar.offsetHeight + 'px'; }).observe(els.toolbar);

/* ---------------- startup ---------------- */
window.addEventListener('resize', () => bible && fitToScreen());
document.addEventListener('visibilitychange', () => { if (document.hidden) flushSave(); else scheduleSync(300); });
window.addEventListener('online', () => scheduleSync(300));
window.addEventListener('pagehide', flushSave);

async function start() {
  buildToolbar();
  updateHistoryButtons();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
  try {
    const res = await fetch('data/bsb.json');
    if (!res.ok) throw new Error(res.status + ' ' + res.statusText);
    bible = await res.json();
  } catch (e) {
    els.loading.textContent = 'Could not load the Bible text (' + e.message + ').';
    return;
  }
  fillPickers();
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  const last = safeJSON(localStorage.getItem('jb.last'));
  let b = bible.books.findIndex((x) => x.name === last.book);
  let c = (last.chapter || 1) - 1;
  if (b < 0) { b = 0; c = 0; }
  c = Math.min(Math.max(0, c), bible.books[b].chapters.length - 1);
  await go(b, c);
  els.loading.hidden = true;
  sync();
}
start();
