import { Reflower, ENGINE_VERSION, blockText } from './reflow.js';
import { db, loadSettings, saveSettings, fingerprint, requestPersist } from './store.js';

const BASE = new URL('./', import.meta.url);
const LIB = new URL('lib/pdfjs/', BASE).href;
// The app normally uses its own copy of PDF.js (so it works offline). Where
// that copy is missing, as in a claude.ai preview, it loads the very same
// version from a public CDN instead.
const CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/';
let pdfjsLib = null;
let fromCdn = false;
let libPromise = null;
function loadLib() {
  if (!libPromise) {
    libPromise = (async () => {
      let lastErr = null;
      for (const where of inFrame ? ['cdn', 'local'] : ['local', 'cdn']) {
        try {
          if (where === 'local') {
            pdfjsLib = await import(LIB + 'pdf.min.js');
            pdfjsLib.GlobalWorkerOptions.workerSrc = LIB + 'pdf.worker.min.js';
            fromCdn = false;
          } else {
            pdfjsLib = await import(CDN + 'legacy/build/pdf.min.mjs');
            // A worker has to start from the page's own origin: a tiny blob that imports the CDN copy.
            const src = `import ${JSON.stringify(CDN + 'legacy/build/pdf.worker.min.mjs')};`;
            pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })), { type: 'module' });
            fromCdn = true;
          }
          return pdfjsLib;
        } catch (e) { lastErr = e; }
      }
      libPromise = null;
      throw lastErr || new Error('PDF.js could not be loaded');
    })();
  }
  return libPromise;
}

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const ui = {
  library: $('#library'), reader: $('#reader'), file: $('#file'), recent: $('#recent'), empty: $('#empty'),
  install: $('#install'), flow: $('#flow'), pages: $('#pages'), topbar: $('#topbar'), title: $('#docTitle'),
  status: $('#docStatus'), prog: $('#prog i'), slider: $('#slider'), pageLbl: $('#pageLbl'), mText: $('#mText'),
  mPage: $('#mPage'), zoom: $('#zoom'), busy: $('#busy'), busyMsg: $('#busyMsg'), scrim: $('#scrim'),
  toast: $('#toast'), drop: $('#drop'),
};

const inFrame = (() => { try { return window.self !== window.top; } catch (e) { return true; } })();
const isAndroid = /Android/i.test(navigator.userAgent);
const isIOS = !isAndroid && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

let S = loadSettings();
let view = 'library';
let mode = 'text';
let cur = null; // the open document
let libScroll = 0;

// ------------------------------------------------------------- PDF loading

// Serves PDF.js its extra data. Character maps (needed for many Chinese,
// Japanese and Korean PDFs) come from one packed file.
let packPromise = null;
function cmapPack() {
  if (!packPromise) {
    packPromise = fetch(new URL('cmaps.pack', LIB))
      .then((r) => { if (!r.ok) throw new Error('cmaps ' + r.status); return r.arrayBuffer(); })
      .then((buf) => {
        const bytes = new Uint8Array(buf);
        const n = new DataView(buf).getUint32(0, true);
        const idx = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n)));
        for (const k in idx) idx[k][0] += 4 + n;
        return { idx, bytes };
      });
    packPromise.catch(() => { packPromise = null; });
  }
  return packPromise;
}
class AppDataFactory {
  constructor(urls) { this.urls = urls; }
  async fetch({ kind, filename }) {
    // A CDN-loaded preview cannot fetch extra data (the page may only load scripts
    // from there); PDF.js then falls back to system fonts and script decoders.
    if (fromCdn) throw new Error('Extra PDF data is not available in this preview');
    if (kind === 'cMapUrl') {
      const pack = await cmapPack();
      const e = pack.idx[filename];
      if (!e) throw new Error('Unknown CMap ' + filename);
      return pack.bytes.slice(e[0], e[0] + e[1]);
    }
    const base = this.urls[kind];
    if (!base) throw new Error('No URL for ' + kind);
    const res = await fetch(base + filename);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return new Uint8Array(await res.arrayBuffer());
  }
}

function loadPdf(data) {
  const root = fromCdn ? CDN : LIB;
  const task = pdfjsLib.getDocument({
    data,
    BinaryDataFactory: AppDataFactory,
    cMapUrl: root + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: root + 'standard_fonts/',
    wasmUrl: root + 'wasm/',
    useSystemFonts: true,
    enableXfa: false,
  });
  task.onPassword = (update, reason) => {
    hideBusy();
    askPassword(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD).then((pw) => {
      if (pw == null) { task.pwCancelled = true; task.destroy(); }
      else { showBusy('Opening…'); update(pw); }
    });
  };
  return task;
}

// ---------------------------------------------------------------- settings

const MARGINS = { s: 12, m: 22, l: 40 };
function applySettings() {
  const r = document.documentElement.style;
  r.setProperty('--fs', S.size + 'px');
  r.setProperty('--lh', String(S.lead));
  r.setProperty('--pad', (MARGINS[S.margin] || 22) + 'px');
  const b = document.body;
  b.dataset.font = S.font;
  b.dataset.rt = S.theme;
  b.classList.toggle('justify', !!S.justify);
  b.classList.toggle('nopn', !S.pageNums);
  b.classList.toggle('nofig', !S.figures);
  b.classList.toggle('rt-dark', S.theme === 'night' || S.theme === 'black');
  b.classList.toggle('rt-light', S.theme === 'paper' || S.theme === 'sepia');
  syncThemeColor();
}
function syncThemeColor() {
  const c = getComputedStyle(document.body).getPropertyValue(view === 'reader' ? '--rbg' : '--bg').trim();
  if (c) for (const m of document.querySelectorAll('meta[name=theme-color]')) m.content = c;
}

function initSettingsSheet() {
  const size = $('#size'), sizeVal = $('#sizeVal');
  const groups = [['#themes', 'theme', false], ['#fonts', 'font', false], ['#leads', 'lead', true], ['#margins', 'margin', false]];
  const sync = () => {
    size.value = S.size;
    sizeVal.textContent = S.size;
    for (const [id, key] of groups) {
      for (const btn of $(id).children) {
        const on = String(S[key]) === btn.dataset.v;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-pressed', on);
      }
    }
    $('#tJustify').checked = !!S.justify;
    $('#tPageNums').checked = !!S.pageNums;
    $('#tFigures').checked = !!S.figures;
    $('#tAwake').checked = !!S.awake;
  };
  const change = (patch) => {
    const anchor = captureAnchor();
    Object.assign(S, patch);
    saveSettings(S);
    applySettings();
    sync();
    restoreAnchor(anchor);
    if (patch.figures) observeFigures();
    if ('awake' in patch) updateWake();
  };
  size.addEventListener('input', () => change({ size: +size.value }));
  $('#sizeDown').onclick = () => change({ size: clamp(S.size - 1, 14, 44) });
  $('#sizeUp').onclick = () => change({ size: clamp(S.size + 1, 14, 44) });
  for (const [id, key, num] of groups) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) change({ [key]: num ? +b.dataset.v : b.dataset.v });
    });
  }
  $('#tJustify').onchange = (e) => change({ justify: e.target.checked });
  $('#tPageNums').onchange = (e) => change({ pageNums: e.target.checked });
  $('#tFigures').onchange = (e) => change({ figures: e.target.checked });
  $('#tAwake').onchange = (e) => change({ awake: e.target.checked });
  sync();
}

// ----------------------------------------------------------------- library

const displayName = (d) => (d.name || 'Untitled').replace(/\.pdf$/i, '');
function fmtDate(t) {
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

async function renderLibrary() {
  const docs = ((await db.all('docs')) || []).filter(Boolean).sort((a, b) => (b.opened || 0) - (a.opened || 0));
  ui.recent.replaceChildren(...docs.map(docItem));
  ui.empty.hidden = docs.length > 0;
}

function docItem(d) {
  const li = el('li', 'doc');
  const open = el('button', 'doc-open');
  open.type = 'button';
  const thumb = el('span', 'doc-thumb');
  thumb.append(el('i'), el('i'), el('i'), el('i'));
  const main = el('span', 'doc-main');
  const pct = Math.round((d.progress || 0) * 100);
  const meta = [d.pages ? `${d.pages} page${d.pages === 1 ? '' : 's'}` : null, pct ? `${pct}% read` : 'Not started', fmtDate(d.opened)].filter(Boolean).join(' · ');
  const bar = el('span', 'doc-bar');
  const fill = el('i');
  fill.style.width = pct + '%';
  bar.append(fill);
  main.append(el('span', 'doc-title', displayName(d)), el('span', 'doc-meta', meta), bar);
  open.append(thumb, main);
  open.onclick = () => openDoc(d.id);
  const del = el('button', 'icon doc-del');
  del.type = 'button';
  del.setAttribute('aria-label', `Remove ${displayName(d)}`);
  del.innerHTML = '<svg><use href="#i-trash"/></svg>';
  del.onclick = async () => {
    const ok = await confirmDlg('Remove this PDF?', `“${displayName(d)}” and your place in it will be removed from this device.`, 'Remove');
    if (!ok) return;
    await Promise.all(['docs', 'files', 'cache', 'pos'].map((s) => db.del(s, d.id)));
    renderLibrary();
  };
  li.append(open, del);
  return li;
}

async function openFile(file) {
  if (!file) return;
  try {
    const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
    if (!String.fromCharCode.apply(null, head).includes('%PDF')) {
      await alertDlg('Not a PDF', 'That file does not look like a PDF. Choose a file ending in .pdf.');
      return;
    }
    showBusy('Opening…');
    const id = await fingerprint(file);
    const doc = (await db.get('docs', id)) || { id, name: file.name || 'Document.pdf', size: file.size, added: Date.now(), pages: 0, progress: 0 };
    doc.opened = Date.now();
    const blob = new Blob([file], { type: 'application/pdf' });
    if (!(await db.get('files', id))) await db.putFile(id, blob);
    await db.put('docs', id, doc);
    requestPersist();
    await openDoc(id, blob);
  } catch (e) {
    console.error(e);
    hideBusy();
    alertDlg('Could not open this PDF', (e && e.message) || String(e));
  }
}

// ------------------------------------------------------------------ reader

async function openDoc(id, blob) {
  closeDoc();
  const doc = await db.get('docs', id);
  if (!doc) return;
  blob = blob || (await db.get('files', id));
  if (!blob) {
    toast('This PDF is no longer stored here. Please open it again.');
    renderLibrary();
    return;
  }
  const c = { id, doc, blocks: [], sizes: [], markers: new Map(), markerEls: [], urls: [], figSeen: [], n: 0, complete: false, zoom: 1, page: 1 };
  cur = c;
  showReader(doc);
  showBusy('Opening…');
  let pdf;
  try {
    const data = blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer()) : new Uint8Array(blob);
    try { await loadLib(); } catch (e) { const err = e instanceof Error ? e : new Error(String(e)); err.libFailed = true; throw err; }
    if (cur !== c) return;
    c.task = loadPdf(data);
    pdf = await c.task.promise;
  } catch (e) {
    if (cur !== c) return;
    hideBusy();
    if (c.task && c.task.pwCancelled) { leaveReader(true); return; }
    if (e && e.libFailed) {
      await alertDlg('Could not start the PDF reader', 'Part of the app could not be loaded. Check your internet connection and try again.');
      leaveReader(true);
      return;
    }
    const locked = e && e.name === 'PasswordException';
    await alertDlg(locked ? 'PDF is locked' : 'Could not open this PDF', locked ? 'This PDF needs a password to open.' : 'The file may be damaged, or it may not be a complete PDF.');
    leaveReader(true);
    return;
  }
  if (cur !== c) { pdf.destroy(); return; }
  c.pdf = pdf;
  c.n = pdf.numPages;
  // The PDF's own language, when it states one, gives correct hyphenation.
  pdf.getMetadata().then((m) => { const L = m && m.info && m.info.Language; if (L && cur === c) ui.flow.lang = String(L); }).catch(() => {});
  doc.pages = c.n;
  doc.opened = Date.now();
  db.put('docs', id, doc);
  ui.slider.max = c.n;
  ui.slider.value = 1;
  ui.slider.disabled = c.n < 2;
  updatePageLabel(1);
  const [cache, pos] = await Promise.all([db.get('cache', id), db.get('pos', id)]);
  if (cur !== c) return;
  hideBusy();
  if (cache && cache.v === ENGINE_VERSION && cache.n === c.n && Array.isArray(cache.blocks)) {
    c.sizes = cache.sizes || [];
    appendBlocks(cache.blocks, 0);
    c.complete = true;
    scanNote(c);
    restorePos(pos);
  } else {
    c.restore = pos && pos.p > 1 ? pos : null;
    processDoc(c);
  }
  loadOutline(c);
  updateWake();
}

async function processDoc(c) {
  setStatus('Preparing text…');
  const r = new Reflower(c.pdf, pdfjsLib, {
    onBlocks: (blocks, from) => {
      if (cur !== c) return;
      appendBlocks(blocks, from);
      if (c.restore && !c.userMoved && c.markers.has(c.restore.p)) { const p = c.restore.p; c.restore = null; goToPage(p); }
      if (c.pendingPage && c.markers.has(c.pendingPage)) { const p = c.pendingPage; c.pendingPage = null; goToPage(p); }
      scanNote(c);
    },
    onProgress: (p, n) => {
      if (cur !== c) return;
      setStatus(p < n ? `Preparing page ${p} of ${n}…` : '');
    },
    onPage: (p, w, h) => { c.sizes[p] = [w, h]; },
  });
  c.reflower = r;
  let result = null;
  try {
    result = await r.run();
  } catch (e) {
    console.error(e);
    if (cur === c) { setStatus(''); toast('Some pages could not be turned into text.'); }
  }
  if (!result || cur !== c) return;
  c.complete = true;
  setStatus('');
  if (c.pendingPage) { const p = c.pendingPage; c.pendingPage = null; goToPage(p); }
  updateProgressUI();
  db.put('cache', c.id, result);
}

function scanNote(c) {
  if (c.noted) return;
  const imgs = c.blocks.filter((b) => b && b.t === 'img').length;
  const text = c.blocks.some((b) => b && (b.t === 'p' || b.t === 'h'));
  if (imgs >= Math.min(3, c.n) && !text) {
    c.noted = true;
    const n = el('p', 'scan-note', 'This PDF is made of scanned pictures of pages, so it has no text that can be resized. The pages are shown as pictures here. Tap a page, or switch to Page view, to zoom in.');
    ui.flow.prepend(n);
  }
}

function setStatus(t) { ui.status.textContent = t; }

// Blocks -> page elements. Text from the engine carries marks:
// \u0001..\u0002 superscript, \u0003..\u0004 subscript, and on/off switches for
// bold (\u0005/\u0006), italic (\u0011/\u0012), small text (\u000e/\u000f) and
// small-capital tags (\u000b/\u000c).
const MARK_RE = /\u0001([^\u0002]*)\u0002|\u0003([^\u0004]*)\u0004|([\u0005\u0006\u0011\u0012\u000e\u000f\u000b\u000c])/g;
const SWITCH = { '\u0005': ['b', true], '\u0006': ['b', false], '\u0011': ['i', true], '\u0012': ['i', false], '\u000e': ['small', true], '\u000f': ['small', false], '\u000b': ['tag', true], '\u000c': ['tag', false] };
const unmark = (t) => t.replace(/\u0001[^\u0002]*\u0002|\u0003[^\u0004]*\u0004/g, '').replace(/[\u0005\u0006\u0011\u0012\u000e\u000f\u000b\u000c]/g, '');
const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g;
function appendRich(node, s, st = {}) {
  const put = (text) => {
    if (!text) return;
    if (!st.inLink && URL_RE.test(text)) {
      // Web addresses open in the browser.
      URL_RE.lastIndex = 0;
      let i = 0, m;
      while ((m = URL_RE.exec(text))) {
        put2(text.slice(i, m.index));
        const a = el('a');
        a.href = m[0];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        st.inLink = true;
        const keep = node;
        node = a;
        put2(m[0]);
        node = keep;
        st.inLink = false;
        node.append(a);
        i = URL_RE.lastIndex;
      }
      put2(text.slice(i));
      return;
    }
    put2(text);
  };
  const put2 = (text) => {
    if (!text) return;
    let n = document.createTextNode(text);
    const wrap = (e) => { e.append(n); n = e; };
    if (st.tag) wrap(el('span', 'tag')); else if (st.small) wrap(el('small'));
    if (st.i) wrap(el('em'));
    if (st.b && !st.noBold) wrap(el('strong'));
    node.append(n);
  };
  let i = 0, m;
  MARK_RE.lastIndex = 0;
  while ((m = MARK_RE.exec(s))) {
    put(s.slice(i, m.index));
    if (m[3]) { const [k, v] = SWITCH[m[3]]; st[k] = v; }
    else node.append(el(m[1] != null ? 'sup' : 'sub', '', m[1] != null ? m[1] : m[2]));
    i = MARK_RE.lastIndex;
  }
  put(s.slice(i));
  return st;
}
function regMarker(c, p, node) {
  node.dataset.p = p;
  if (!c.markers.has(p)) c.markers.set(p, node);
  c.markerEls.push(node);
}
function fillSegs(node, segs, c, st = {}) {
  for (const s of segs || []) {
    if (typeof s === 'number') {
      const m = el('span', 'pm', String(s));
      m.setAttribute('aria-label', `Page ${s}`);
      regMarker(c, s, m);
      node.append(' ', m, ' ');
    } else appendRich(node, s, st);
  }
}
const KANA = /[\u3040-\u30ff]/, HANGUL = /[\uac00-\ud7af]/, HAN = /[\u4e00-\u9fff]/;
function langOf(text) {
  const t = text.slice(0, 200);
  if (KANA.test(t)) return 'ja';
  if (HANGUL.test(t)) return 'ko';
  if (HAN.test(t)) return 'zh';
  return '';
}
function renderBlock(b, i, c) {
  let n;
  switch (b.t) {
    case 'pb':
      n = el('div', 'pb', String(b.p));
      n.setAttribute('aria-label', `Page ${b.p}`);
      regMarker(c, b.p, n);
      break;
    case 'h':
      n = el('h' + Math.min(4, (b.l || 3) + 1));
      fillSegs(n, b.s, c, { noBold: true });
      n.dir = 'auto';
      break;
    case 'p':
      n = el('p', b.k || '');
      fillSegs(n, b.s, c, { noBold: b.k === 'lbl' });
      n.dir = 'auto';
      break;
    case 'tb': {
      n = el('div', 'tbw');
      const t = el('table');
      // A contents table (an entry and its page number per row) jumps to the page when tapped.
      const num = (x) => /^\d{1,4}$/.test(unmark(x).trim());
      const toc = b.rows.length >= 3 && b.rows.every((r) => r.length === 2) && b.rows.filter((r) => num(r[1])).length >= 0.7 * b.rows.length;
      // A first row entirely in bold is the header row.
      const head = !toc && b.rows.length >= 2 && b.rows[0].every((x) => /^\u0005[^\u0006]*\u0006$/.test(x.trim()));
      // Wide tables with long text are stacked row by row on phones (see styles.css),
      // each cell under its column's name.
      const data = b.rows.slice(head ? 1 : 0);
      const cols = Math.max(...b.rows.map((r) => r.length));
      const longCell = data.some((r) => r.some((x) => unmark(x).length > 40));
      const longFirst = data.reduce((sum, r) => sum + unmark(r[0] || '').length, 0) / Math.max(1, data.length) > 22;
      const stack = !toc && ((cols >= 3 && longCell) || (cols === 2 && longFirst));
      const labels = head ? b.rows[0].map((x) => unmark(x).trim()) : null;
      b.rows.forEach((row, ri) => {
        const tr = el('tr');
        if (head && ri === 0) tr.className = 'hd';
        row.forEach((cell, ci) => {
          const td = el(head && ri === 0 ? 'th' : 'td');
          appendRich(td, cell, { noBold: head && ri === 0 });
          if (stack && labels && ri > 0 && labels[ci]) td.dataset.l = labels[ci];
          tr.append(td);
        });
        if (toc && num(row[1])) tr.dataset.go = unmark(row[1]).trim();
        t.append(tr);
      });
      if (toc) n.classList.add('contents');
      if (stack) n.classList.add('stack');
      n.append(t);
      n.dir = 'auto';
      break;
    }
    case 'fig':
      n = el('figure', 'fig');
      n.dataset.p = b.p;
      n.dataset.r = b.r.join(',');
      break;
    case 'img': {
      n = el('figure', 'pageimg');
      n.dataset.p = b.p;
      const sz = c.sizes[b.p];
      if (sz) n.style.setProperty('--ar', (sz[0] / sz[1]).toFixed(4));
      n.append(el('div', 'ph'));
      break;
    }
    default:
      return null;
  }
  n.dataset.b = i;
  if (b.s || b.rows) { const lang = langOf(n.textContent); if (lang) n.lang = lang; }
  return n;
}
function appendBlocks(blocks, from) {
  const c = cur;
  const frag = document.createDocumentFragment();
  const watch = [];
  blocks.forEach((b, k) => {
    const i = from + k;
    c.blocks[i] = b;
    const n = renderBlock(b, i, c);
    if (!n) return;
    frag.append(n);
    if (b.t === 'img' || b.t === 'fig') watch.push(n);
  });
  ui.flow.append(frag);
  for (const n of watch) if (n.classList.contains('pageimg') || S.figures) figObs.observe(n);
  updateProgressUI();
}

// Pictures: rendered from the PDF only when they come near the screen.
const figObs = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { figObs.unobserve(e.target); queueRender(e.target); }
}, { rootMargin: '150% 0px 150% 0px' });
function observeFigures() {
  for (const n of ui.flow.querySelectorAll('.fig:not(.ready):not(.done)')) figObs.observe(n);
}
const renderQ = [];
let rendering = false;
function queueRender(n) { renderQ.push(n); pump(); }
async function pump() {
  if (rendering) return;
  rendering = true;
  while (renderQ.length) {
    const n = renderQ.shift();
    if (!n.isConnected || !cur || !cur.pdf) continue;
    try { await renderFigure(n, cur); } catch (e) { console.warn('figure', e); n.classList.add('done'); }
  }
  rendering = false;
}

function inkBox(ctx, w, h, minInk = 6) {
  const d = ctx.getImageData(0, 0, w, h).data;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 250000)));
  let x0 = w, y0 = h, x1 = -1, y1 = -1, ink = 0, n = 0;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      n++;
      if (d[i] < 232 || d[i + 1] < 232 || d[i + 2] < 232) {
        ink++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (ink < Math.max(minInk, n * (minInk < 6 ? 0.0005 : 0.002))) return null;
  return { x0, y0, x1: Math.min(w, x1 + step), y1: Math.min(h, y1 + step) };
}

// The written area of a scanned page: rows and columns with enough dark
// pixels, measured against the paper's own colour (scans are rarely white).
function contentBox(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h).data;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 400000)));
  const cols = Math.ceil(w / step), rows = Math.ceil(h / step);
  const lum = new Uint8Array(cols * rows), hist = new Uint32Array(256);
  for (let y = 0, r = 0; r < rows; y += step, r++) {
    for (let x = 0, c = 0; c < cols; x += step, c++) {
      const i = (y * w + x) * 4;
      const v = (d[i] * 54 + d[i + 1] * 183 + d[i + 2] * 19) >> 8;
      lum[r * cols + c] = v;
      hist[v]++;
    }
  }
  let acc = 0, paper = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= cols * rows * 0.3) { paper = v; break; } }
  const thr = Math.max(40, paper - 60);
  const rowHits = new Uint32Array(rows), colHits = new Uint32Array(cols);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (lum[r * cols + c] < thr) { rowHits[r]++; colHits[c]++; }
  const rowMin = Math.max(2, cols * 0.004), colMin = Math.max(2, rows * 0.004);
  let r0 = 0, r1 = rows - 1, c0 = 0, c1 = cols - 1;
  while (r0 < rows && rowHits[r0] < rowMin) r0++;
  while (r1 > r0 && rowHits[r1] < rowMin) r1--;
  while (c0 < cols && colHits[c0] < colMin) c0++;
  while (c1 > c0 && colHits[c1] < colMin) c1--;
  if (r0 >= r1 || c0 >= c1) return null;
  return { x0: c0 * step, y0: r0 * step, x1: Math.min(w, (c1 + 1) * step), y1: Math.min(h, (r1 + 1) * step) };
}

// A tiny picture fingerprint: 16x16 grey cells, each darker or lighter than average.
function fingerprintCanvas(canvas) {
  const s = document.createElement('canvas');
  s.width = s.height = 16;
  const x = s.getContext('2d', { willReadFrequently: true });
  x.drawImage(canvas, 0, 0, 16, 16);
  const d = x.getImageData(0, 0, 16, 16).data;
  const g = new Float32Array(256);
  let mean = 0;
  for (let i = 0; i < 256; i++) { g[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11; mean += g[i] / 256; }
  const bits = new Uint8Array(32);
  for (let i = 0; i < 256; i++) if (g[i] < mean) bits[i >> 3] |= 1 << (i & 7);
  return bits;
}
function bitDiff(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) for (let v = a[i] ^ b[i]; v; v &= v - 1) n++;
  return n;
}
// The same picture at the same spot on several pages is decoration (a logo,
// an ornament), so it is shown only the first time.
function isRepeat(c, p, r, canvas) {
  const fp = fingerprintCanvas(canvas);
  const same = c.figSeen.some((e) => e.p !== p && e.r.every((v, k) => Math.abs(v - r[k]) < 0.01) && bitDiff(e.fp, fp) <= 6);
  c.figSeen.push({ p, r, fp });
  return same;
}

function cropCanvas(src, x0, y0, x1, y1) {
  const out = document.createElement('canvas');
  out.width = x1 - x0;
  out.height = y1 - y0;
  out.getContext('2d', { alpha: false }).drawImage(src, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  src.width = src.height = 0;
  return out;
}

function canvasToImg(canvas, type, cssW, c) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) { resolve(null); return; }
      const url = URL.createObjectURL(blob);
      c.urls.push(url);
      const img = new Image();
      img.decoding = 'async';
      img.alt = '';
      img.src = url;
      img.style.width = cssW + 'px';
      img.style.maxWidth = '100%';
      img.width = canvas.width;
      img.height = canvas.height;
      canvas.width = canvas.height = 0;
      resolve(img);
    }, type, 0.88);
  });
}

// Only pictures near the screen keep their image; the rest become same-size
// placeholders and are drawn again when the reader scrolls back to them.
const LIVE_MAX = 14;
const live = new Set();
function keepImg(n) {
  live.add(n);
  if (live.size <= LIVE_MAX) return;
  const mid = window.innerHeight / 2;
  const far = [...live].filter((e) => e !== n).map((e) => {
    if (!e.isConnected) return { e, d: Infinity };
    const r = e.getBoundingClientRect();
    return { e, d: Math.min(Math.abs(r.top - mid), Math.abs(r.bottom - mid)) };
  }).sort((a, b) => b.d - a.d);
  for (const { e } of far.slice(0, live.size - LIVE_MAX)) releaseImg(e);
}
function releaseImg(n) {
  live.delete(n);
  const img = n.querySelector('img');
  if (!img || !n.isConnected) return;
  const ph = el('div', 'ph');
  ph.style.width = img.style.width;
  ph.style.aspectRatio = n.dataset.ar;
  URL.revokeObjectURL(img.src);
  if (cur) cur.urls = cur.urls.filter((u) => u !== img.src);
  n.replaceChildren(ph);
  n.classList.remove('done');
  figObs.observe(n);
}

async function renderFigure(n, c) {
  const p = +n.dataset.p;
  const full = n.classList.contains('pageimg');
  const page = await c.pdf.getPage(p);
  const vp1 = page.getViewport({ scale: 1 });
  if (!c.sizes[p]) c.sizes[p] = [vp1.width, vp1.height];
  let r = full ? [0, 0, 1, 1] : n.dataset.r.split(',').map(Number);
  const avail = ui.flow.clientWidth - 2 * (MARGINS[S.margin] || 22) || 340;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  if (!full) {
    // A quick low-resolution look: is anything drawn here, and where?
    const rw0 = (r[2] - r[0]) * vp1.width, rh0 = (r[3] - r[1]) * vp1.height;
    const ps = Math.min(1, 240 / Math.max(rw0, rh0));
    const pc = document.createElement('canvas');
    pc.width = Math.max(1, Math.ceil(rw0 * ps));
    pc.height = Math.max(1, Math.ceil(rh0 * ps));
    const pctx = pc.getContext('2d', { alpha: false, willReadFrequently: true });
    await page.render({ canvasContext: pctx, canvas: pc, viewport: page.getViewport({ scale: ps }), transform: [1, 0, 0, 1, -r[0] * vp1.width * ps, -r[1] * vp1.height * ps] }).promise;
    const pb = inkBox(pctx, pc.width, pc.height, 4);
    const pw = pc.width, ph = pc.height;
    pc.width = pc.height = 0;
    if (cur !== c || !n.isConnected) return;
    if (!pb || (pb.x1 - pb.x0) / ps < 10 || (pb.y1 - pb.y0) / ps < 10) { n.classList.add('done'); n.remove(); return; }
    const m = 3;
    r = [
      r[0] + Math.max(0, pb.x0 - m) / ps / vp1.width, r[1] + Math.max(0, pb.y0 - m) / ps / vp1.height,
      r[0] + Math.min(pw, pb.x1 + m) / ps / vp1.width, r[1] + Math.min(ph, pb.y1 + m) / ps / vp1.height,
    ];
  }
  const rw = (r[2] - r[0]) * vp1.width, rh = (r[3] - r[1]) * vp1.height;
  // Pages fill the column; a figure is shown at most about twice its size on the page.
  const target = full ? avail : Math.min(avail, rw * 2.2);
  let scale = Math.min(6, ((full ? 1.35 : 1.1) * target * dpr) / rw);
  const maxPx = full ? 7e6 : 6e6;
  if (rw * rh * scale * scale > maxPx) scale = Math.sqrt(maxPx / (rw * rh));
  const vp = page.getViewport({ scale });
  const cw = Math.max(1, Math.round(rw * scale)), ch = Math.max(1, Math.round(rh * scale));
  let canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  await page.render({ canvasContext: ctx, canvas, viewport: vp, transform: [1, 0, 0, 1, -r[0] * vp.width, -r[1] * vp.height] }).promise;
  if (cur !== c || !n.isConnected) return;
  let cssW = avail;
  if (full) {
    // Trim the empty margins of a scanned page so its text shows larger.
    const box = contentBox(ctx, cw, ch);
    if (box) {
      const pad = Math.round(0.015 * cw);
      const x0 = Math.max(0, box.x0 - pad), y0 = Math.max(0, box.y0 - pad);
      const x1 = Math.min(cw, box.x1 + pad), y1 = Math.min(ch, box.y1 + pad);
      if (x1 - x0 < 0.94 * cw || y1 - y0 < 0.94 * ch) canvas = cropCanvas(canvas, x0, y0, x1, y1);
    }
  } else {
    const box = inkBox(ctx, cw, ch);
    const minSide = 10 * scale; // smaller than ~10pt: a stray mark, not a picture
    if (!box || box.x1 - box.x0 < minSide || box.y1 - box.y0 < minSide) { canvas.width = canvas.height = 0; n.classList.add('done'); n.remove(); return; }
    const pad = Math.round(4 * scale);
    canvas = cropCanvas(canvas, Math.max(0, box.x0 - pad), Math.max(0, box.y0 - pad), Math.min(cw, box.x1 + pad), Math.min(ch, box.y1 + pad));
    if (!n.classList.contains('ready') && isRepeat(c, p, r, canvas)) { canvas.width = canvas.height = 0; n.classList.add('done'); n.remove(); return; }
    cssW = Math.min(avail, (canvas.width / scale) * 2.2);
  }
  n.dataset.ar = (canvas.width / canvas.height).toFixed(5);
  const img = await canvasToImg(canvas, full ? 'image/jpeg' : 'image/png', cssW, c);
  if (!img || cur !== c || !n.isConnected) return;
  img.onclick = () => openPageView(p);
  const above = n.getBoundingClientRect().bottom <= topLine() && mode === 'text';
  const h0 = n.offsetHeight;
  n.replaceChildren(img);
  n.classList.add('ready', 'done');
  if (full) n.style.removeProperty('--ar');
  if (above) scrollToY(window.scrollY + n.offsetHeight - h0);
  keepImg(n);
}

// ---------------------------------------------------------- position, UI

function topLine() { return (ui.topbar.offsetHeight || 56) + 6; }
let quietUntil = 0;
function scrollToY(y) {
  quietUntil = performance.now() + 150;
  window.scrollTo(0, Math.max(0, y));
}

function blockNodeAt(i) {
  let node = ui.flow.children[i];
  while (node && node.dataset.b == null) node = node.nextElementSibling;
  return node;
}
function firstVisible() {
  const kids = ui.flow.children, y = topLine();
  let lo = 0, hi = kids.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (kids[mid].getBoundingClientRect().bottom > y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}
function currentPage() {
  const arr = cur ? cur.markerEls : [];
  if (!arr.length) return 1;
  const y = topLine() + window.innerHeight * 0.25;
  let lo = 0, hi = arr.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].getBoundingClientRect().top <= y) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return +arr[ans].dataset.p || 1;
}
function captureAnchor() {
  if (view !== 'reader' || mode !== 'text' || !cur) return null;
  const node = blockNodeAt(Math.max(0, firstVisible()));
  if (!node) return null;
  const r = node.getBoundingClientRect();
  return { node, f: r.height ? (topLine() - r.top) / r.height : 0 };
}
function restoreAnchor(a) {
  if (!a || !a.node.isConnected) return;
  const r = a.node.getBoundingClientRect();
  scrollToY(window.scrollY + r.top + a.f * r.height - topLine());
}

let sliderDrag = false;
function updatePageLabel(p) { ui.pageLbl.textContent = `${p} / ${cur ? cur.n || 1 : 1}`; }
function updateProgressUI() {
  const c = cur;
  if (!c || !c.n) return;
  let p, frac;
  if (mode === 'text') {
    p = currentPage();
    const h = document.documentElement.scrollHeight - window.innerHeight;
    frac = c.complete ? (h > 0 ? clamp(window.scrollY / h, 0, 1) : 1) : (p - 1) / Math.max(1, c.n - 1);
  } else {
    p = pageViewCurrent();
    frac = c.n > 1 ? (p - 1) / (c.n - 1) : 1;
  }
  c.page = p;
  c.frac = frac;
  ui.prog.style.width = (frac * 100).toFixed(2) + '%';
  if (!sliderDrag) { ui.slider.value = p; updatePageLabel(p); }
}

let saveT = null;
function schedulePosSave() { clearTimeout(saveT); saveT = setTimeout(savePos, 600); }
function savePos() {
  clearTimeout(saveT);
  const c = cur;
  if (!c || !c.pdf || view !== 'reader') return;
  let pos = { v: ENGINE_VERSION, b: null, f: 0, p: c.page || 1, t: Date.now() };
  if (mode === 'text') {
    const node = blockNodeAt(Math.max(0, firstVisible()));
    if (node) {
      const r = node.getBoundingClientRect();
      pos.b = +node.dataset.b;
      pos.f = r.height ? clamp((topLine() - r.top) / r.height, 0, 1) : 0;
    }
  }
  db.put('pos', c.id, pos);
  c.doc.progress = c.frac || 0;
  c.doc.page = pos.p;
  db.put('docs', c.id, c.doc);
}
function restorePos(pos) {
  if (!pos) { scrollToY(0); updateProgressUI(); return; }
  if (pos.v === ENGINE_VERSION && pos.b != null) {
    const node = ui.flow.querySelector(`[data-b="${pos.b}"]`);
    if (node) {
      const r = node.getBoundingClientRect();
      scrollToY(window.scrollY + r.top + (pos.f || 0) * r.height - topLine());
      updateProgressUI();
      return;
    }
  }
  if (pos.p) goToPage(pos.p);
}

// Printed page numbers (as in a contents page) map to PDF pages through the
// PDF's page labels when it has them; otherwise they are taken as they are.
async function goToPrinted(num) {
  const c = cur;
  if (!c || !c.pdf) return;
  if (c.labels === undefined) { try { c.labels = await c.pdf.getPageLabels(); } catch (e) { c.labels = null; } }
  const k = c.labels ? c.labels.indexOf(String(num)) : -1;
  goToPage(k >= 0 ? k + 1 : num);
}

function goToPage(p) {
  const c = cur;
  if (!c || !c.n) return;
  p = clamp(Math.round(p), 1, c.n);
  if (mode === 'page') { scrollPageView(p); return; }
  let node = c.markers.get(p);
  for (let q = p + 1; !node && q <= c.n; q++) node = c.markers.get(q);
  if (!node && !c.complete) {
    c.pendingPage = p;
    toast(`Page ${p} is still being prepared. It will open in a moment.`);
    return;
  }
  if (!node) node = c.markerEls[c.markerEls.length - 1];
  if (!node) return;
  const r = node.getBoundingClientRect();
  const inline = node.classList.contains('pm');
  scrollToY(window.scrollY + r.top - topLine() - (inline ? S.size * S.lead : 0));
  updateProgressUI();
  schedulePosSave();
}

let lastY = 0, ticking = false;
function onScroll() {
  if (view !== 'reader' || mode !== 'text' || ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const y = window.scrollY, dy = y - lastY;
    const quiet = performance.now() < quietUntil;
    if (!openSheetEl && !quiet) {
      if (y < 30) setImmersive(false);
      else if (dy > 10) setImmersive(true);
      else if (dy < -14) setImmersive(false);
    }
    lastY = y;
    if (cur && !quiet && Math.abs(dy) > 0 && y > 150) cur.userMoved = true;
    updateProgressUI();
    schedulePosSave();
  });
}
function setImmersive(on) { document.body.classList.toggle('immersive', !!on && view === 'reader'); }

// ------------------------------------------------------------- page view

function openPageView(p) {
  if (!cur) return;
  setMode('page');
  scrollPageView(p);
}
function setMode(m) {
  const c = cur;
  if (!c || m === mode) return;
  const p = c.page || 1;
  if (m === 'page') {
    savePos();
    mode = 'page';
    buildPages(c);
    ui.flow.hidden = true;
    ui.pages.hidden = false;
    ui.zoom.hidden = false;
    scrollPageView(p);
  } else {
    mode = 'text';
    ui.pages.hidden = true;
    ui.flow.hidden = false;
    ui.zoom.hidden = true;
    goToPage(p);
  }
  ui.mText.classList.toggle('on', mode === 'text');
  ui.mPage.classList.toggle('on', mode === 'page');
  ui.mText.setAttribute('aria-pressed', mode === 'text');
  ui.mPage.setAttribute('aria-pressed', mode === 'page');
  setImmersive(false);
  updateProgressUI();
}
function buildPages(c) {
  if (c.pageEls) return;
  const inner = el('div', 'pages-in');
  const s1 = c.sizes[1];
  const ar0 = s1 ? s1[0] / s1[1] : 0.7727;
  c.pageEls = [];
  for (let p = 1; p <= c.n; p++) {
    const d = el('div', 'pg');
    d.dataset.p = p;
    const sz = c.sizes[p];
    d.style.setProperty('--ar', (sz ? sz[0] / sz[1] : ar0).toFixed(4));
    d.append(el('span', 'no', String(p)));
    inner.append(d);
    c.pageEls[p] = d;
  }
  inner.style.setProperty('--z', c.zoom);
  ui.pages.replaceChildren(inner);
  c.rendered = new Set();
  c.pageObs = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) queuePage(c, +e.target.dataset.p);
  }, { root: ui.pages, rootMargin: '120% 0px' });
  for (let p = 1; p <= c.n; p++) c.pageObs.observe(c.pageEls[p]);
}
const pageQ = [];
let pageBusy = false;
function queuePage(c, p) {
  if (c.rendered.has(p) || pageQ.includes(p)) return;
  pageQ.push(p);
  pumpPages(c);
}
async function pumpPages(c) {
  if (pageBusy) return;
  pageBusy = true;
  while (pageQ.length && cur === c) {
    const here = c.page || 1;
    pageQ.sort((a, b) => Math.abs(a - here) - Math.abs(b - here));
    const p = pageQ.shift();
    if (c.rendered.has(p)) continue;
    try { await renderPage(c, p); } catch (e) { console.warn('page', p, e); }
  }
  pageBusy = false;
}
async function renderPage(c, p) {
  const d = c.pageEls[p];
  const page = await c.pdf.getPage(p);
  const vp1 = page.getViewport({ scale: 1 });
  if (!c.sizes[p]) c.sizes[p] = [vp1.width, vp1.height];
  d.style.setProperty('--ar', (vp1.width / vp1.height).toFixed(4));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  let scale = ((d.clientWidth || 360) * dpr) / vp1.width;
  const maxPx = c.zoom > 1 ? 6e6 : 4e6;
  if (vp1.width * vp1.height * scale * scale > maxPx) scale = Math.sqrt(maxPx / (vp1.width * vp1.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), canvas, viewport: vp }).promise;
  if (cur !== c || !c.pageEls) return;
  const old = d.querySelector('canvas');
  if (old) { old.width = old.height = 0; old.remove(); }
  d.append(canvas);
  c.rendered.add(p);
  // Keep memory low: drop pictures of pages far from the reader.
  if (c.rendered.size > 6) {
    const here = c.page || p;
    const far = [...c.rendered].sort((a, b) => Math.abs(b - here) - Math.abs(a - here));
    for (const q of far.slice(0, c.rendered.size - 6)) {
      const cv = c.pageEls[q].querySelector('canvas');
      if (cv) { cv.width = cv.height = 0; cv.remove(); }
      c.rendered.delete(q);
      c.pageObs.unobserve(c.pageEls[q]);
      c.pageObs.observe(c.pageEls[q]);
    }
  }
}
function pageViewCurrent() {
  const c = cur;
  if (!c || !c.pageEls) return 1;
  const mid = window.innerHeight * 0.4;
  let lo = 1, hi = c.n, ans = 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (c.pageEls[m].getBoundingClientRect().top <= mid) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}
function scrollPageView(p) {
  const c = cur;
  if (!c || !c.pageEls) return;
  const d = c.pageEls[clamp(p, 1, c.n)];
  quietUntil = performance.now() + 150;
  ui.pages.scrollTop = d.offsetTop - topLine() - 6;
  c.page = p;
  updateProgressUI();
}
function setZoom(z) {
  const c = cur;
  if (!c || !c.pageEls) return;
  const p = pageViewCurrent();
  c.zoom = z;
  ui.pages.firstElementChild.style.setProperty('--z', z);
  for (const q of c.rendered) { const cv = c.pageEls[q].querySelector('canvas'); if (cv) { cv.width = cv.height = 0; cv.remove(); } }
  c.rendered.clear();
  pageQ.length = 0;
  scrollPageView(p);
  quietUntil = performance.now() + 150;
  ui.pages.scrollLeft = (ui.pages.scrollWidth - ui.pages.clientWidth) / 2;
  for (let q = 1; q <= c.n; q++) { c.pageObs.unobserve(c.pageEls[q]); c.pageObs.observe(c.pageEls[q]); }
}
const ZOOMS = [1, 1.5, 2, 3];
let pageTick = false, pageLastY = 0;
function onPagesScroll() {
  if (pageTick) return;
  pageTick = true;
  requestAnimationFrame(() => {
    pageTick = false;
    const y = ui.pages.scrollTop, dy = y - pageLastY;
    if (!openSheetEl && performance.now() >= quietUntil) { if (dy > 10) setImmersive(true); else if (dy < -14) setImmersive(false); }
    pageLastY = y;
    updateProgressUI();
    schedulePosSave();
  });
}

// ----------------------------------------------------------- contents

async function loadOutline(c) {
  try {
    const items = await c.pdf.getOutline();
    if (cur !== c || !items || !items.length) return;
    let count = 0;
    const resolve = async (list, depth) => {
      const out = [];
      for (const it of list) {
        if (++count > 1500) break;
        let page = null;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await c.pdf.getDestination(dest);
          if (Array.isArray(dest) && dest[0] != null) {
            if (typeof dest[0] === 'object') page = (await c.pdf.getPageIndex(dest[0])) + 1;
            else if (Number.isInteger(dest[0])) page = dest[0] + 1;
          }
        } catch (e) { /* unresolved destination */ }
        out.push({ title: (it.title || '').trim(), page, depth, kids: depth < 3 && it.items && it.items.length ? await resolve(it.items, depth + 1) : [] });
      }
      return out;
    };
    c.outline = await resolve(items, 0);
  } catch (e) { /* no outline */ }
}
function tocItems(c) {
  const items = [];
  if (c.outline && c.outline.length) {
    const walk = (list) => { for (const it of list) { items.push(it); walk(it.kids); } };
    walk(c.outline);
    return items;
  }
  c.blocks.forEach((b, i) => {
    if (b && b.t === 'h') items.push({ title: blockText(b).slice(0, 160), page: b.p, depth: Math.max(0, (b.l || 3) - 1), b: i });
  });
  return items;
}
const norm = (t) => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function openToc() {
  const c = cur;
  if (!c) return;
  const nav = $('#tocList');
  nav.replaceChildren();
  const items = tocItems(c);
  if (!items.length) nav.append(el('p', 'none', c.complete ? 'This PDF has no contents list, and no headings were found.' : 'No headings found yet. The rest of the PDF is still being prepared.'));
  const here = c.page || 1;
  let hereEl = null;
  for (const it of items) {
    const a = el('a', 'd' + Math.min(3, it.depth));
    a.href = '#';
    a.append(el('span', 't', it.title || 'Untitled'), el('span', 'n', it.page ? String(it.page) : ''));
    a.onclick = (e) => { e.preventDefault(); closeSheet(); setTimeout(() => jumpTo(it), 60); };
    nav.append(a);
    if (it.page && it.page <= here) hereEl = a;
  }
  openSheet('#sheetToc');
  if (hereEl) { hereEl.classList.add('here'); hereEl.scrollIntoView({ block: 'center' }); }
}
function jumpTo(it) {
  const c = cur;
  if (!c) return;
  if (mode === 'page') { if (it.page) scrollPageView(it.page); return; }
  let idx = it.b != null ? it.b : -1;
  if (idx < 0 && it.page) {
    const key = norm(it.title).slice(0, 24);
    if (key) idx = c.blocks.findIndex((b) => b && b.t === 'h' && Math.abs(b.p - it.page) <= 1 && norm(blockText(b)).startsWith(key));
  }
  const node = idx >= 0 ? ui.flow.querySelector(`[data-b="${idx}"]`) : null;
  if (node) {
    scrollToY(window.scrollY + node.getBoundingClientRect().top - topLine() - 8);
    updateProgressUI();
    schedulePosSave();
  } else if (it.page) goToPage(it.page);
}

// ------------------------------------------------------------- search

let find = { q: '', hits: [], i: -1 };
function runFind(q) {
  q = q.trim().toLowerCase();
  find = { q, hits: [], i: -1 };
  clearHighlight();
  const count = $('#findCount');
  if (!q || !cur) { count.textContent = ''; return; }
  if (mode !== 'text') setMode('text');
  const nodes = ui.flow.querySelectorAll('p[data-b], h2[data-b], h3[data-b], h4[data-b], .tbw[data-b]');
  const startNode = blockNodeAt(Math.max(0, firstVisible()));
  let startHit = -1;
  for (const n of nodes) {
    const t = n.textContent.toLowerCase();
    let at = t.indexOf(q);
    if (at >= 0 && startHit < 0 && (!startNode || n === startNode || (startNode.compareDocumentPosition(n) & 4))) startHit = find.hits.length;
    while (at >= 0 && find.hits.length < 5000) {
      find.hits.push({ n, at });
      at = t.indexOf(q, at + q.length);
    }
  }
  if (!find.hits.length) { count.textContent = cur.complete ? 'None' : 'None yet'; return; }
  find.i = startHit >= 0 ? startHit : 0;
  showHit();
}
function stepFind(d) {
  if (!find.hits.length) { runFind($('#findInput').value); return; }
  find.i = (find.i + d + find.hits.length) % find.hits.length;
  showHit();
}
function textRange(node, at, len) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  let pos = 0, start = null, t;
  while ((t = walker.nextNode())) {
    const L = t.nodeValue.length;
    if (!start && at < pos + L) start = [t, at - pos];
    if (start && at + len <= pos + L) {
      const r = document.createRange();
      r.setStart(start[0], start[1]);
      r.setEnd(t, at + len - pos);
      return r;
    }
    pos += L;
  }
  return null;
}
function showHit() {
  const h = find.hits[find.i];
  $('#findCount').textContent = `${find.i + 1} of ${find.hits.length}`;
  if (!h || !h.n.isConnected) return;
  const range = textRange(h.n, h.at, find.q.length);
  if (!range) return;
  if (window.CSS && CSS.highlights && window.Highlight) CSS.highlights.set('find', new Highlight(range));
  else { const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range); }
  const r = range.getBoundingClientRect();
  scrollToY(window.scrollY + r.top - window.innerHeight * 0.35);
  updateProgressUI();
}
function clearHighlight() {
  if (window.CSS && CSS.highlights) CSS.highlights.delete('find');
}

// ------------------------------------------------------- sheets, history

let openSheetEl = null;
function openSheet(sel) {
  if (openSheetEl) hideSheet();
  openSheetEl = $(sel);
  openSheetEl.hidden = false;
  ui.scrim.hidden = sel === '#sheetFind';
  setImmersive(false);
  pushHistory({ sheet: sel });
}
function hideSheet() {
  if (!openSheetEl) return;
  if (openSheetEl.id === 'sheetFind') clearHighlight();
  openSheetEl.hidden = true;
  ui.scrim.hidden = true;
  openSheetEl = null;
}
function closeSheet() {
  if (!openSheetEl) return;
  if (history.state && history.state.sheet) history.back();
  else hideSheet();
}

function showReader(doc) {
  libScroll = window.scrollY;
  view = 'reader';
  mode = 'text';
  ui.library.hidden = true;
  ui.reader.hidden = false;
  ui.flow.hidden = false;
  ui.pages.hidden = true;
  ui.zoom.hidden = true;
  ui.mText.classList.add('on');
  ui.mPage.classList.remove('on');
  document.body.classList.add('reading');
  ui.title.textContent = displayName(doc);
  document.title = displayName(doc) + ' · Reflow';
  ui.prog.style.width = '0%';
  ui.slider.value = 1;
  ui.slider.max = 1;
  ui.pageLbl.textContent = '';
  ui.flow.removeAttribute('lang');
  setStatus('');
  window.scrollTo(0, 0);
  lastY = 0;
  if (!history.state || history.state.v !== 'reader') pushHistory({ v: 'reader' }, '#reader');
  syncThemeColor();
}
function leaveReader(viaUI) {
  if (viaUI && history.state && history.state.v === 'reader') { history.back(); return; }
  savePos();
  closeDoc();
  view = 'library';
  hideBusy();
  ui.reader.hidden = true;
  ui.library.hidden = false;
  document.body.classList.remove('reading', 'immersive');
  document.title = 'Reflow PDF reader';
  renderLibrary();
  window.scrollTo(0, libScroll || 0);
  syncThemeColor();
  updateWake();
}
function pushHistory(state, hash) {
  try {
    if (hash) history.pushState(state, '', hash);
    else history.pushState(state, '');
  } catch (e) { /* history not available here */ }
}
function closeDoc() {
  const c = cur;
  if (!c) return;
  cur = null;
  if (c.reflower) c.reflower.cancel();
  if (c.pageObs) c.pageObs.disconnect();
  figObs.disconnect();
  live.clear();
  renderQ.length = 0;
  pageQ.length = 0;
  try { if (c.pdf) c.pdf.destroy(); else if (c.task) c.task.destroy(); } catch (e) { /* already closed */ }
  for (const u of c.urls) URL.revokeObjectURL(u);
  ui.flow.replaceChildren();
  ui.pages.replaceChildren();
  clearHighlight();
  find = { q: '', hits: [], i: -1 };
}

window.addEventListener('popstate', () => {
  if (!$('#dialog').hidden) return;
  if (openSheetEl) { hideSheet(); return; }
  if (view === 'reader') leaveReader(false);
});

// ------------------------------------------------------ dialogs, toasts

function dialog({ title, msg, ok = 'OK', cancel = 'Cancel', input = false }) {
  return new Promise((resolve) => {
    const d = $('#dialog'), form = $('#dlgForm'), inp = $('#dlgInput'), cBtn = $('#dlgCancel');
    $('#dlgTitle').textContent = title;
    $('#dlgMsg').textContent = msg || '';
    $('#dlgMsg').hidden = !msg;
    inp.hidden = !input;
    inp.value = '';
    $('#dlgOk').textContent = ok;
    cBtn.hidden = !cancel;
    cBtn.textContent = cancel || '';
    d.hidden = false;
    setTimeout(() => (input ? inp : $('#dlgOk')).focus(), 30);
    const done = (v) => { d.hidden = true; form.onsubmit = null; cBtn.onclick = null; resolve(v); };
    form.onsubmit = (e) => { e.preventDefault(); done(input ? inp.value : true); };
    cBtn.onclick = () => done(input ? null : false);
  });
}
const alertDlg = (title, msg) => dialog({ title, msg, cancel: null });
const confirmDlg = (title, msg, ok) => dialog({ title, msg, ok });
const askPassword = (wrong) => dialog({ title: wrong ? 'Wrong password' : 'This PDF is locked', msg: wrong ? 'That password did not work. Try again.' : 'Enter its password to open it.', ok: 'Open', input: true });

let toastT = null;
function toast(msg, ms = 2800) {
  ui.toast.textContent = msg;
  ui.toast.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { ui.toast.hidden = true; }, ms);
}
function showBusy(msg) { ui.busyMsg.textContent = msg; ui.busy.hidden = false; }
function hideBusy() { ui.busy.hidden = true; }

// ----------------------------------------------------- screen wake lock

let wakeLock = null;
async function updateWake() {
  const want = S.awake && view === 'reader' && document.visibilityState === 'visible';
  try {
    if (want && !wakeLock && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!want && wakeLock) {
      const w = wakeLock;
      wakeLock = null;
      await w.release();
    }
  } catch (e) { wakeLock = null; }
}

// ------------------------------------------------ install, offline, share

let installPrompt = null;
function setupInstall() {
  if (standalone || inFrame) return;
  const box = ui.install;
  if (isIOS) {
    box.innerHTML = '<svg><use href="#i-share"/></svg><p><b>Add it to your Home Screen.</b> In Safari, tap the Share button, then “Add to Home Screen”. It then opens like an app and works offline.</p>';
    box.hidden = false;
  } else if (isAndroid) {
    setTimeout(() => {
      if (installPrompt || !box.hidden) return;
      box.innerHTML = '<svg><use href="#i-open"/></svg><p><b>Install it as an app.</b> In Chrome, tap the ⋮ menu, then “Install app” or “Add to Home screen”.</p>';
      box.hidden = false;
    }, 2500);
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installPrompt = e;
    box.innerHTML = '<svg><use href="#i-open"/></svg><p><b>Install Reflow</b> as an app on this device. It works offline.</p>';
    const b = el('button', 'btn primary', 'Install');
    b.onclick = async () => {
      box.hidden = true;
      try { await installPrompt.prompt(); } catch (err) { /* dismissed */ }
      installPrompt = null;
    };
    box.append(b);
    box.hidden = false;
  });
  window.addEventListener('appinstalled', () => { box.hidden = true; });
}

function registerSW() {
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  // On a local test server the offline cache would hide edits, so it is opt-in there (?sw).
  if (!('serviceWorker' in navigator) || inFrame) return;
  if (local ? !/[?&]sw\b/.test(location.search) : location.protocol !== 'https:') return;
  const had = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (had) toast('Reflow was updated. Close and reopen it to use the new version.', 5000);
  });
}

// PDFs shared to the installed app (Android "Share" menu) wait in a cache.
async function checkInbox() {
  if (inFrame || !('caches' in window)) return;
  try {
    const cache = await caches.open('reflow-inbox');
    const keys = await cache.keys();
    let first = null;
    for (const req of keys) {
      const res = await cache.match(req);
      await cache.delete(req);
      if (!res) continue;
      const blob = await res.blob();
      const name = decodeURIComponent(res.headers.get('x-name') || 'Shared.pdf');
      const file = new File([blob], name, { type: 'application/pdf' });
      if (!first) first = file;
      else {
        const id = await fingerprint(file);
        if (!(await db.get('docs', id))) {
          await db.putFile(id, new Blob([file], { type: 'application/pdf' }));
          await db.put('docs', id, { id, name, size: file.size, added: Date.now(), opened: Date.now() - 1, pages: 0, progress: 0 });
        }
      }
    }
    if (first) openFile(first);
  } catch (e) { /* no inbox */ }
}

// ----------------------------------------------------------------- events

function bind() {
  ui.file.addEventListener('change', () => {
    const f = ui.file.files && ui.file.files[0];
    ui.file.value = '';
    if (f) openFile(f);
  });
  $('#back').onclick = () => leaveReader(true);
  $('#btnAa').onclick = () => openSheet('#sheetAa');
  $('#btnToc').onclick = openToc;
  $('#btnFind').onclick = () => {
    if (mode !== 'text') setMode('text');
    openSheet('#sheetFind');
    const inp = $('#findInput');
    inp.focus();
    inp.select();
  };
  ui.scrim.onclick = closeSheet;
  for (const b of document.querySelectorAll('.sheet .close')) b.onclick = closeSheet;
  let findT = null;
  $('#findForm').onsubmit = (e) => {
    e.preventDefault();
    clearTimeout(findT);
    const q = $('#findInput').value.trim().toLowerCase();
    if (q && q === find.q) stepFind(1); else runFind(q);
    $('#findInput').blur();
  };
  $('#findInput').addEventListener('input', (e) => {
    clearTimeout(findT);
    findT = setTimeout(() => { if (e.target.value.trim().toLowerCase() !== find.q) runFind(e.target.value); }, 350);
  });
  $('#findNext').onclick = () => stepFind(1);
  $('#findPrev').onclick = () => stepFind(-1);
  ui.mText.onclick = () => setMode('text');
  ui.mPage.onclick = () => setMode('page');
  $('#zIn').onclick = () => { const c = cur; if (c) setZoom(ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(c.zoom) + 1)]); };
  $('#zOut').onclick = () => { const c = cur; if (c) setZoom(ZOOMS[Math.max(0, ZOOMS.indexOf(c.zoom) - 1)]); };
  ui.slider.addEventListener('input', () => { sliderDrag = true; ui.pageLbl.textContent = `${ui.slider.value} / ${cur ? cur.n : 1}`; });
  ui.slider.addEventListener('change', () => { sliderDrag = false; goToPage(+ui.slider.value); });
  window.addEventListener('scroll', onScroll, { passive: true });
  ui.pages.addEventListener('scroll', onPagesScroll, { passive: true });
  ui.flow.addEventListener('click', (e) => {
    const go = e.target.closest('tr[data-go]');
    if (go) { goToPrinted(+go.dataset.go); return; }
    if (e.target.closest('a, button, img, .tbw')) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    setImmersive(!document.body.classList.contains('immersive'));
  });
  ui.pages.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setImmersive(!document.body.classList.contains('immersive'));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#dialog').hidden) $('#dlgCancel').click();
      else if (openSheetEl) closeSheet();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f' && view === 'reader') { e.preventDefault(); $('#btnFind').click(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') savePos();
    updateWake();
  });
  window.addEventListener('pagehide', savePos);
  let resizeT = null, anchor = null;
  window.addEventListener('resize', () => {
    if (!anchor) anchor = captureAnchor();
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { restoreAnchor(anchor); anchor = null; updateProgressUI(); }, 200);
  });
  // Drag and drop (computers)
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; ui.drop.hidden = false; e.preventDefault(); } });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) ui.drop.hidden = true; });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    ui.drop.hidden = true;
    const f = [...e.dataTransfer.files].find((x) => /pdf/i.test(x.type) || /\.pdf$/i.test(x.name));
    if (f) openFile(f); else toast('Drop a PDF file to open it.');
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', syncThemeColor);
}

// ------------------------------------------------------------------- start

// Sheets and the reader use history entries so the phone's Back gesture closes
// them; the app keeps the scroll position itself.
try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch (e) { /* not allowed here */ }
applySettings();
initSettingsSheet();
bind();
if (location.hash === '#reader' || location.hash === '#shared') {
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
}
renderLibrary();
setupInstall();
registerSW();
checkInbox();
loadLib().catch(() => {}); // warm up, so the first PDF opens sooner

// Small hook used by automated tests.
window.reflowApp = { openFile, goToPage, setMode, get state() { return cur; } };
