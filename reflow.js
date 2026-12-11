// Reflow engine: turns the text of PDF pages into reader-friendly blocks.
//
// Pipeline per page:
//   PDF.js text items -> lines (stream order, or geometric order when the
//   stream is scrambled) -> frames (columns / text blocks) -> page analysis.
// Pages are finalized with a look-ahead window so repeated running headers,
// footers and page numbers can be recognised and dropped, then lines are
// stitched into paragraphs that may flow across columns and pages.
//
// Output blocks (compact, cached as JSON):
//   {t:'pb', p}                         page boundary marker
//   {t:'h',  l:1|2|3, s:[...], p}       heading
//   {t:'p',  s:[...], p, k?}            paragraph; k: 'li' | 'lic' | 'fn' | 'sm' | 'cap' | 'lbl' | 'lead' | 'quote'
//   {t:'tb', rows:[[cell...]...], p}    table-like rows
//   {t:'fig', p, r:[x0,y0,x1,y1]}       possible figure region (0..1 of page)
//   {t:'img', p}                        page shown as a picture (no text)
// Segments in s are strings, or numbers that mark where a new page begins.
// Inside strings, \u0001..\u0002 wraps superscript and \u0003..\u0004 subscript;
// \u0005/\u0006 turn bold on/off, \u0011/\u0012 italic, \u000e/\u000f small
// text and \u000b/\u000c a small capitals tag.

export const ENGINE_VERSION = 10;

const CJK_RE = /[⺀-⿿　-〿぀-ヿ㄀-ㆿㇰ-ㇿ㐀-䶿一-鿿豈-﫿︰-﹏＀-￯]/;
const LIST_RE = /^(?:[•·▪▫◦‣⁃●○■□►▶▸➢➤✓✔✗✘*\-–]\s|\(?\d{1,3}[.)]\s|\(?[a-z]\)\s|\([a-zA-Z]\)\s|\(?[ivx]{1,4}[.)]\s)/;
const END_RE = /[.!?。！？…:：][\s"'”’)\]»」』）]*$/;
const CAPTION_RE = /^(fig(ure)?|table|tab|chart|plate|图|表)\.?\s*[\dIVX]/i;
const PAGE_NUM_RE = /^(?:[-–—~|•·\[(]\s*)?(?:page|pg\.?|p\.|seite|página|pagina|第)?\s*(?:#|[ivxlcdm]{1,7})\s*(?:(?:of|\/|de|von|sur|共)\s*#\s*)?(?:页|頁|page)?\s*(?:[-–—~|•·\])]\s*)?$/i;

const ITEM_RE = /^[A-Z]{1,3}\d{1,3}[a-z]?\b/; // question codes such as A8, L13
const NOTE_RE = /^\s*(\u0001|[\d*†‡§¶]{1,3}[.)]?\s)/;
const STYLE_RE = /[\u0005\u0006\u0011\u0012\u000e\u000f\u000b\u000c]/g;
const isCJK = (ch) => !!ch && CJK_RE.test(ch);
const plain = (t) => t.replace(/\u0001[^\u0002]*\u0002|\u0003[^\u0004]*\u0004/g, '').replace(STYLE_RE, '');
const unstyled = (t) => t.replace(STYLE_RE, '');
const endsSentence = (t) => END_RE.test(plain(t).trim());
const startsLower = (t) => /^[\s"'“‘(\[]*\p{Ll}/u.test(t);

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const median = (arr) => quantile(arr.slice().sort((a, b) => a - b), 0.5);

// ---------------------------------------------------------------- extraction

const NO_STYLE = { b: false, i: false };
// Bold and italic come from the fonts, which PDF.js hands over only after it
// has prepared a page for drawing: that is done once, on the first page that
// uses a font not seen before.
async function learnFonts(page, tc, fonts) {
  const fresh = [...new Set(tc.items.map((it) => it.fontName))].filter((f) => f && !fonts.has(f));
  if (!fresh.length) return;
  try { await page.getOperatorList(); } catch (e) { /* no drawing data */ }
  for (const f of fresh) {
    let st = NO_STYLE;
    try {
      if (page.commonObjs.has(f)) {
        const o = page.commonObjs.get(f);
        const name = String(o.name || '');
        st = { b: !!(o.bold || o.black) || /bold|black|heavy|semibold|demi/i.test(name), i: !!o.italic || /italic|oblique/i.test(name) };
      }
    } catch (e) { /* treat as plain */ }
    fonts.set(f, st);
  }
}

export async function extractPage(page, Util, fonts) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  if (fonts) await learnFonts(page, tc, fonts);
  const items = [];
  const seen = new Set();
  let o = 0;
  for (const it of tc.items) {
    const s = it.str;
    if (typeof s !== 'string' || !s.trim()) continue;
    const m = Util.transform(vp.transform, it.transform);
    const fs = Math.hypot(m[2], m[3]);
    if (!(fs >= 1) || fs > 500) continue;
    // Keep upright horizontal text only (skip rotated stamps, margin notes).
    if (m[0] <= 0 || Math.abs(m[1]) > 0.08 * m[0]) continue;
    const x = m[4], y = m[5], w = Math.max(0, it.width);
    if (x > vp.width + 2 || x + w < -2 || y < -2 || y - fs > vp.height + 2) continue;
    // Drop duplicate draws (fake bold, shadows).
    const rx = Math.round(x), ry = Math.round(y);
    const k = s + '\u0000' + ry + ',';
    if (seen.has(k + rx) || seen.has(k + (rx - 1)) || seen.has(k + (rx + 1))) continue;
    seen.add(k + rx);
    const st = (fonts && fonts.get(it.fontName)) || NO_STYLE;
    items.push({ s, x, y, w, fs, f: it.fontName, r: it.dir === 'rtl', o: o++, b: st.b, i: st.i });
  }
  return { W: vp.width, H: vp.height, items };
}

// --------------------------------------------------------------------- lines

function newLine(it) {
  return { items: [it], y: it.y, fs: it.fs, x0: it.x, x1: it.x + it.w, chars: it.s.length, rtl: it.r };
}

function addToLine(L, it) {
  L.items.push(it);
  L.x0 = Math.min(L.x0, it.x);
  L.x1 = Math.max(L.x1, it.x + it.w);
  L.chars += it.s.length;
  // A line that began with a small marker (footnote number) takes the
  // baseline of the first full-size text.
  if (it.fs > 1.12 * L.fs && L.chars - it.s.length <= 4) { L.fs = it.fs; L.y = it.y; }
}

function sameRow(L, it) {
  const fs = L.fs, big = Math.max(fs, it.fs);
  const dy = it.y - L.y;
  if (Math.abs(dy) <= 0.3 * big) return true;
  if (it.fs < 0.9 * fs) return dy > -0.75 * fs && dy < 0.45 * fs; // super/subscript
  if (fs < 0.9 * it.fs && L.chars <= 4) return -dy > -0.75 * it.fs && -dy < 0.45 * it.fs;
  return false;
}

// Stream order: PDF.js items usually arrive in reading order.
function streamLines(items) {
  const lines = [];
  let L = null;
  for (const it of items) {
    if (L && sameRow(L, it)) {
      const big = Math.max(L.fs, it.fs);
      const gapR = it.x - L.x1, gapL = L.x0 - (it.x + it.w);
      let ok;
      if (gapR <= 1.0 * big && gapL <= 1.0 * big) ok = true; // touching / overlapping
      else if (gapR > 0) ok = !L.rtl || gapR <= 2 * big;      // further right on the same baseline
      else ok = L.rtl || L.chars <= 6 || L.items.every((x) => /^[\s.·…\d]*$/.test(x.s)); // further left: RTL, or a page number / leader drawn first
      if (ok) { addToLine(L, it); continue; }
    }
    L = newLine(it);
    lines.push(L);
  }
  return lines;
}

// Geometric order for pages whose drawing order is scrambled.
function geometricLines(items) {
  const its = items.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  const frags = [];
  for (const it of its) {
    let target = null;
    for (let k = frags.length - 1; k >= 0; k--) {
      const F = frags[k];
      if (it.y - F.y > 2.5 * Math.max(F.fs, it.fs)) break;
      if (!sameRow(F, it)) continue;
      const big = Math.max(F.fs, it.fs);
      const gap = Math.max(it.x - F.x1, F.x0 - (it.x + it.w));
      if (gap <= 1.5 * big) { target = F; break; }
    }
    if (target) addToLine(target, it); else frags.push(newLine(it));
  }
  return frags;
}

const OPEN = { b: '\u0005', i: '\u0011', small: '\u000e', tag: '\u000b' };
const CLOSE = { b: '\u0006', i: '\u0012', small: '\u000f', tag: '\u000c' };
const LEADER_RE = /(?:\s*[.·]){4,}\s*|(?:\s*…){2,}\s*/;

// Joins a line's pieces into text: spaces or column gaps (tabs) between them,
// style marks around bold, italic, small and tag runs. Dot leaders (as in a
// contents page) become column gaps. Returns the text, its tab count and the
// position of each column segment.
function joinItems(its, fs, rtl) {
  const parts = [];
  for (const it of its) {
    const m = LEADER_RE.exec(it.s);
    if (!m) { parts.push(it); continue; }
    const n = it.s.length || 1, a = it.s.slice(0, m.index), b = it.s.slice(m.index + m[0].length);
    if (a.trim()) parts.push({ ...it, s: a, w: (it.w * a.length) / n });
    parts.push({ ...it, s: '', leader: true });
    if (b.trim()) parts.push({ ...it, s: b, x: it.x + (it.w * (m.index + m[0].length)) / n, w: (it.w * b.length) / n });
  }
  let out = '', prev = null, tabs = 0, seg = null;
  const segs = [];
  const st = { b: false, i: false, small: false, tag: false };
  const closeAll = () => { let c = ''; for (const k of ['tag', 'small', 'i', 'b']) if (st[k]) { c += CLOSE[k]; st[k] = false; } return c; };
  const gapTab = () => { out = out.replace(/\s+$/, '') + closeAll() + '\t'; tabs++; seg = null; };
  for (const it of parts) {
    if (it.leader) { if (prev && !out.endsWith('\t')) { gapTab(); prev = null; } continue; }
    let s = it.s;
    if (prev) {
      const gap = rtl ? prev.x - (it.x + it.w) : it.x - (prev.x + prev.w);
      const last = plain(out).slice(-1), first = s[0];
      const cjk = isCJK(last) && isCJK(first);
      if (!cjk && (gap > 1.2 * fs || (gap > 0.8 * fs && (prev.f !== it.f || prev.b !== it.b)))) { gapTab(); s = s.replace(/^\s+/, ''); }
      else if (!/\s$/.test(out) && !/^\s/.test(s) && !out.endsWith('\t')) {
        if (cjk ? gap > 1.0 * fs : gap > 0.15 * fs) out += ' ';
      }
    } else if (out.endsWith('\t')) s = s.replace(/^\s+/, '');
    if (!seg) { seg = { x0: it.x, x1: it.x + it.w }; segs.push(seg); } else { seg.x0 = Math.min(seg.x0, it.x); seg.x1 = Math.max(seg.x1, it.x + it.w); }
    const want = { b: !!it.b && !it.sup && !it.sub, i: !!it.i, small: !!it.small, tag: !!it.tag };
    for (const k of ['b', 'i', 'small', 'tag']) if (want[k] !== st[k]) { out += want[k] ? OPEN[k] : CLOSE[k]; st[k] = want[k]; }
    if (it.sup) s = '\u0001' + s.trim() + '\u0002';
    else if (it.sub) s = '\u0003' + s.trim() + '\u0004';
    out += s;
    prev = it;
  }
  out += closeAll();
  const text = out.replace(/[  ]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  const texts = text.split('\t');
  return {
    text, tabs: texts.length - 1,
    segs: texts.map((t, k) => ({ x0: segs[k] ? segs[k].x0 : NaN, x1: segs[k] ? segs[k].x1 : NaN, text: t.trim() })),
  };
}

function finishLine(L) {
  const its = L.items;
  const fsChars = new Map();
  let fs = L.fs, best = -1, chars = 0, rtlChars = 0;
  for (const it of its) {
    const k = Math.round(it.fs * 4) / 4;
    const c = (fsChars.get(k) || 0) + it.s.trim().length * k; // bigger text wins a tie
    fsChars.set(k, c);
    if (c > best) { best = c; fs = k; }
    chars += it.s.trim().length;
    if (it.r) rtlChars += it.s.length;
  }
  const main = its.filter((it) => it.fs >= 0.9 * fs);
  const ys = main.map((it) => it.y).sort((a, b) => a - b);
  const y = ys.length ? ys[ys.length >> 1] : L.y;
  const rtl = rtlChars * 2 > chars;
  if (!rtl) splitAroundMarks(its, fs);
  its.sort(rtl ? (a, b) => (b.x + b.w) - (a.x + a.w) : (a, b) => a.x - b.x);
  const fontChars = new Map();
  let font = null, fc = -1, o = Infinity;
  let boldChars = 0, italicChars = 0;
  for (const it of its) {
    it.sup = it.sub = it.tag = it.small = false;
    const t = it.s.trim();
    if (it.fs < 0.85 * fs && t.length <= 12) {
      if (it.y < y - 0.18 * fs) it.sup = true;
      else if (it.y > y + 0.12 * fs) it.sub = true;
    }
    if (!it.sup && !it.sub && it.fs < 0.85 * fs) {
      if (/[A-Z]{3}/.test(t) && !/\p{Ll}/u.test(t)) it.tag = true; // e.g. STRAIGHTFORWARD
      else it.small = true;
    }
    if (it.b) boldChars += t.length;
    if (it.i) italicChars += t.length;
    if (it.fs >= 0.9 * fs) {
      const c = (fontChars.get(it.f) || 0) + it.s.length;
      fontChars.set(it.f, c);
      if (c > fc) { fc = c; font = it.f; }
    }
    if (it.o < o) o = it.o;
  }
  let x0 = Infinity, x1 = -Infinity;
  for (const it of its) { x0 = Math.min(x0, it.x); x1 = Math.max(x1, it.x + it.w); }
  const { text, tabs, segs } = joinItems(its, fs, rtl);
  for (const sg of segs) { if (!(sg.x0 >= -1e9)) { sg.x0 = x0; sg.x1 = x1; } }
  const firstIt = its[0], lastIt = its[its.length - 1];
  return {
    text, tabs, segs, x0, x1, y, top: y - 0.85 * fs, bottom: y + 0.25 * fs, fs, font, chars, rtl, o,
    bold: boldChars >= 0.6 * chars, italic: italicChars >= 0.6 * chars,
    boldStart: !!firstIt.b, boldEnd: !!lastIt.b, fsStart: firstIt.fs, fsEnd: lastIt.fs,
  };
}

// A small mark drawn on top of a run of words (a footnote number added after
// the line was drawn) is moved to its spot inside that run.
function splitAroundMarks(its, fs) {
  for (const m of its.slice()) {
    if (!(m.fs < 0.85 * fs) || m.s.trim().length > 4) continue;
    const i = its.findIndex((h) => h !== m && h.fs >= 0.9 * fs && h.s.length > 1 && h.w > 0 &&
      m.x > h.x + 0.3 * fs && m.x < h.x + h.w - 0.3 * fs);
    if (i < 0) continue;
    const h = its[i], n = h.s.length;
    let k = Math.round(((m.x - h.x) / h.w) * n);
    let best = -1;
    for (let d = 0; d <= 3 && best < 0; d++) {
      for (const j of [k - d, k + d]) {
        if (j > 0 && j < n && /\s/.test(h.s[j]) && !/\s/.test(h.s[j - 1])) { best = j; break; }
      }
    }
    if (best > 0) k = best;
    if (k <= 0 || k >= n) continue;
    const w1 = best > 0 ? Math.max(0, m.x - h.x) : h.w * (k / n), x2 = Math.max(h.x + w1, m.x + 0.01);
    its.splice(i, 1, { ...h, s: h.s.slice(0, k), w: w1 }, { ...h, s: h.s.slice(k), x: x2, w: Math.max(0, h.x + h.w - x2) });
  }
}

// Late-drawn tiny pieces (footnote marks, accents) belong to an earlier line.
function reattachTiny(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const L = raw[i];
    if (L.chars <= 3 && i > 0 && L.y < raw[i - 1].y - 0.5 * L.fs) {
      const host = out.find((H) =>
        H.chars > 3 && L.y > H.y - 1.0 * H.fs && L.y < H.y + 0.5 * H.fs &&
        L.x0 > H.x0 - H.fs && L.x1 < H.x1 + 1.5 * H.fs);
      if (host) { for (const it of L.items) addToLine(host, it); continue; }
    }
    out.push(L);
  }
  return out;
}

function backwardJumps(lines) {
  let back = 0, n = 0;
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1], b = lines[i];
    if (a.chars < 2 || b.chars < 2) continue;
    n++;
    const ov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    if (b.y < a.y - 0.6 * Math.max(a.fs, b.fs) && ov > 0) back++;
  }
  return { back, n };
}

// Recursive XY-cut: split by the widest blank horizontal or vertical band.
function xyCut(boxes, depth = 0) {
  if (boxes.length <= 1 || depth > 200) return boxes;
  const fs = median(boxes.map((b) => b.fs)) || 10;
  const byY = boxes.slice().sort((a, b) => a.top - b.top);
  let bestH = null, end = byY[0].bottom;
  for (let i = 1; i < byY.length; i++) {
    const b = byY[i];
    if (b.top > end) { const g = b.top - end; if (!bestH || g > bestH.g) bestH = { g, at: (end + b.top) / 2 }; }
    end = Math.max(end, b.bottom);
  }
  const byX = boxes.slice().sort((a, b) => a.x0 - b.x0);
  let bestV = null, endX = byX[0].x1;
  for (let i = 1; i < byX.length; i++) {
    const b = byX[i];
    if (b.x0 > endX) { const g = b.x0 - endX; if (!bestV || g > bestV.g) bestV = { g, at: (endX + b.x0) / 2 }; }
    endX = Math.max(endX, b.x1);
  }
  let cut = null;
  if (bestV && bestV.g >= 0.8 * fs && (!bestH || bestV.g >= bestH.g || bestH.g < 0.9 * fs)) cut = 'v';
  else if (bestH) cut = 'h';
  else if (bestV) cut = 'v';
  if (!cut) return byY;
  let A, B;
  if (cut === 'h') { A = boxes.filter((b) => b.top < bestH.at); B = boxes.filter((b) => b.top >= bestH.at); }
  else {
    const rtl = boxes.filter((b) => b.rtl).length * 2 > boxes.length;
    A = boxes.filter((b) => b.x0 < bestV.at); B = boxes.filter((b) => b.x0 >= bestV.at);
    if (rtl) [A, B] = [B, A];
  }
  if (!A.length || !B.length) return byY;
  return xyCut(A, depth + 1).concat(xyCut(B, depth + 1));
}

// ------------------------------------------------------------------- tables

// Tables drawn cell by cell (usual in generated PDFs) arrive as separate
// lines: a cell's lines one under another, then the next cell starting back
// up at the row's top. Rows of cells are rebuilt from that pattern; a table
// needs at least two neighbouring rows, and a cell at most 12 lines.
function growRow(lines, i) {
  const L = lines[i], fs = L.fs;
  const cells = L.segs.map((g) => ({ x0: g.x0, x1: g.x1, parts: [g.text], lastY: L.y, n: 1 }));
  let cur = cells[cells.length - 1];
  const row = { cells, y: L.y, lines: [L], end: i + 1 };
  for (let j = i + 1; j < lines.length && row.lines.length < 40; j++) {
    const M = lines[j];
    if (Math.abs(M.fs - fs) > 0.25 * fs) break;
    const right = Math.max(...cells.map((c) => c.x1));
    if (Math.abs(M.y - row.y) < 0.35 * fs && M.x0 >= right - 0.3 * fs) {
      for (const g of M.segs) cells.push({ x0: g.x0, x1: g.x1, parts: [g.text], lastY: M.y, n: 1 });
      cur = cells[cells.length - 1];
    } else if (M.segs.length === 1 && Math.abs(M.x0 - cur.x0) < 0.8 * fs && M.y - cur.lastY > 0.5 * fs &&
      M.y - cur.lastY < 1.7 * fs && !LIST_RE.test(plain(M.text))) {
      cur.parts.push(M.text);
      cur.lastY = M.y;
      if (++cur.n > 12) return null;
    } else break;
    row.lines.push(M);
    row.end = j + 1;
  }
  return cells.length >= 2 ? row : null;
}

function rowLine(r) {
  const ls = r.lines, first = ls[0];
  const cells = r.cells.slice().sort((a, b) => a.x0 - b.x0);
  const texts = cells.map((c) => c.parts.reduce((acc, t) => joinLines(acc, t), '').replace(/\t/g, ' '));
  return {
    ...first,
    text: texts.join('\t'), tabs: texts.length - 1, cells: texts,
    segs: cells.map((c, k) => ({ x0: c.x0, x1: c.x1, text: texts[k] })),
    x0: Math.min(...ls.map((l) => l.x0)), x1: Math.max(...ls.map((l) => l.x1)),
    top: Math.min(...ls.map((l) => l.top)), bottom: Math.max(...ls.map((l) => l.bottom)),
    chars: ls.reduce((n, l) => n + l.chars, 0), cellRow: true,
  };
}

function assembleRows(lines) {
  const found = [];
  for (let i = 0; i < lines.length;) {
    const r = lines[i].cellRow ? null : growRow(lines, i);
    if (r) { found.push(r); i = r.end; } else { found.push(lines[i]); i++; }
  }
  const box = (r) => ({ top: Math.min(...r.lines.map((l) => l.top)), bottom: Math.max(...r.lines.map((l) => l.bottom)), fs: r.lines[0].fs });
  const near = (x, y) => {
    if (!y || !y.cells || !y.lines) return false;
    const a = box(x), b = box(y);
    return (b.top > a.top ? b.top - a.bottom : a.top - b.bottom) < 2.5 * Math.max(a.fs, b.fs);
  };
  const out = [];
  found.forEach((x, k) => {
    if (!x.cells || !x.lines) { out.push(x); return; }
    if (near(x, found[k - 1]) || near(x, found[k + 1])) out.push(rowLine(x));
    else out.push(...x.lines);
  });
  return out;
}

// --------------------------------------------------------------------- frames

function assignFrames(lines) {
  const frames = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const b = lines[i], a = lines[i - 1];
    let brk = !a;
    if (a) {
      const fsM = Math.max(a.fs, b.fs);
      const ov = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
      if (b.y < a.y - 0.5 * Math.min(a.fs, b.fs)) brk = true;
      else if (ov <= 0) brk = true;
      else if (b.top - a.bottom > 2.2 * fsM) brk = true;
      else if (cur.lines.length >= 2) {
        const R = cur.maxR, Lf = cur.minL;
        if (b.x1 > R + 3 * b.fs && Math.abs(b.x0 - Lf) < 3 * b.fs) brk = true; // column got wider
        else if (b.x1 < R - 3 * b.fs) {
          // Column got narrower? Needs three following lines that agree.
          const nx = lines.slice(i + 1, i + 4);
          const w0 = R - Lf;
          if (nx.length === 3 && nx.every((c, k) =>
            c.x1 < R - 3 * c.fs && (c.x1 - c.x0) > 0.35 * w0 &&
            Math.abs(c.x1 - nx[0].x1) < 1.0 * c.fs && c.y > (k ? nx[k - 1].y : b.y))) brk = true;
        }
      }
    }
    if (brk) { cur = { lines: [], minL: Infinity, maxR: -Infinity }; frames.push(cur); }
    cur.lines.push(b);
    b.fr = frames.length - 1;
    cur.minL = Math.min(cur.minL, b.x0);
    cur.maxR = Math.max(cur.maxR, b.x1);
  }
  for (const F of frames) {
    const n = F.lines.length;
    const x0s = F.lines.map((l) => l.x0).sort((a, b) => a - b);
    const x1s = F.lines.map((l) => l.x1).sort((a, b) => a - b);
    F.left = n >= 6 ? quantile(x0s, 0.1) : x0s[0];
    F.right = n >= 6 ? quantile(x1s, 0.9) : x1s[n - 1];
    const fs = median(F.lines.map((l) => l.fs));
    F.reliable = n >= 3 && F.right - F.left > 10 * fs;
  }
  // Small frames borrow edges from a reliable frame with the same left edge.
  for (const F of frames) {
    if (F.reliable) continue;
    const fs = F.lines[0].fs;
    const ref = frames.find((G) => G.reliable && Math.abs(G.left - F.left) < 2.5 * fs && G.right >= F.right - fs);
    if (ref) { F.right = Math.max(F.right, ref.right); F.left = Math.min(F.left, ref.left); }
    else {
      let r = F.right;
      for (const G of frames) for (const l of G.lines) if (Math.abs(l.x0 - F.left) < 2 * fs && Math.abs(l.fs - fs) < 0.2 * fs) r = Math.max(r, l.x1);
      F.right = r;
    }
  }
  for (const l of lines) {
    const F = frames[l.fr];
    l.fl = F.left; l.frr = F.right;
    l.frm = Math.max(F.maxR, F.right); l.frn = Math.min(F.minL, F.left);
  }
  return frames;
}

// ------------------------------------------------------------- page analysis

function analyzePage(raw, p) {
  const { W, H, items } = raw;
  let lines = reattachTiny(streamLines(items)).map(finishLine);
  const { back, n } = backwardJumps(lines);
  let geometric = false;
  if (back >= 3 && back > 0.2 * n) {
    lines = xyCut(reattachTiny(geometricLines(items)).map(finishLine));
    geometric = true;
  }
  lines = assembleRows(lines.filter((l) => l.text.length));
  for (const l of lines) l.page = p;
  const frames = assignFrames(lines);
  // Header / footer candidates (outermost lines in the top / bottom zones).
  const byTop = lines.slice().sort((a, b) => a.top - b.top);
  const cands = [];
  const sig = (t) => plain(t).toLowerCase()
    .replace(/\d+/g, '#').replace(/\b[ivxlcdm]{1,7}\b/g, '#').replace(/\s+/g, ' ').trim();
  const segSigs = (t) => t.split('\t').map(sig).filter((x) => x.length >= 20);
  // A running head or footer is set apart from the text by a clear gap: only
  // the lines beyond the first such gap at the top (or the last at the bottom)
  // can be one, so a heading or label that merely starts a page is kept.
  const add = (l, zone) => cands.push({ l, sig: sig(l.text), segs: segSigs(l.text), rel: (zone === 't' ? l.top : l.bottom) / H, zone });
  const top = byTop.filter((l) => l.top < 0.14 * H).slice(0, 4);
  for (let k = 0; k < top.length; k++) {
    const l = top[k], next = byTop[byTop.indexOf(l) + 1];
    if (!next || next.top - l.bottom >= 1.2 * l.fs) { for (const m of top.slice(0, k + 1)) if (!m.cellRow) add(m, 't'); break; }
  }
  const bot = byTop.filter((l) => l.bottom > 0.86 * H).slice(-4);
  for (let k = bot.length - 1; k >= 0; k--) {
    const l = bot[k], prev = byTop[byTop.indexOf(l) - 1];
    if (!prev || l.top - prev.bottom >= 1.2 * l.fs) { for (const m of bot.slice(k)) if (!m.cellRow && !cands.some((c) => c.l === m)) add(m, 'b'); break; }
  }
  return { p, W, H, lines, frames, cands, geometric };
}

// --------------------------------------------------------------- the engine

export class Reflower {
  constructor(pdf, pdfjs, { onBlocks, onProgress, onPage } = {}) {
    this.pdf = pdf;
    this.Util = pdfjs.Util;
    this.N = pdf.numPages;
    this.onBlocks = onBlocks || (() => {});
    this.onProgress = onProgress || (() => {});
    this.onPage = onPage || (() => {});
    this.WIN = 5;
    this.pages = new Array(this.N + 1);
    this.sizes = new Array(this.N + 1);
    this.blocks = [];
    this.sent = 0;
    this.done = 0;
    this.open = null;
    this.pending = [];
    this.markerFor = null;
    this.st = { fsChars: new Map(), fontChars: new Map(), pitch: new Map(), slack: [], indHit: 0, indAll: 0 };
    this.cancelled = false;
    this.fonts = new Map();
  }

  cancel() { this.cancelled = true; }

  async run() {
    const { N } = this;
    let lastFlush = performance.now();
    for (let p = 1; p <= N; p++) {
      if (this.cancelled) return null;
      let raw;
      try {
        const page = await this.pdf.getPage(p);
        raw = await extractPage(page, this.Util, this.fonts);
        page.cleanup();
      } catch (e) {
        raw = { W: 612, H: 792, items: [], error: true };
      }
      this.sizes[p] = [raw.W, raw.H];
      this.onPage(p, raw.W, raw.H);
      const A = analyzePage(raw, p);
      this.pages[p] = A;
      this.learn(A);
      while (this.done < N && (this.done + 1 + this.WIN <= p || p === N)) this.finalize(++this.done);
      this.onProgress(p, N);
      const now = performance.now();
      if (now - lastFlush > 120 || p === N) {
        this.flushOut();
        lastFlush = now;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    this.closeOpen();
    this.flushPending();
    this.flushOut();
    return this.result();
  }

  result() {
    return { v: ENGINE_VERSION, n: this.N, sizes: this.sizes, blocks: this.blocks };
  }

  flushOut() {
    if (this.sent < this.blocks.length) {
      const from = this.sent;
      this.sent = this.blocks.length;
      this.onBlocks(this.blocks.slice(from), from);
    }
  }

  // ------------------------------------------------------------ statistics
  learn(A) {
    const st = this.st;
    for (const l of A.lines) {
      const k = Math.round(l.fs * 2) / 2;
      st.fsChars.set(k, (st.fsChars.get(k) || 0) + l.chars);
    }
    const body = this.bodyFs;
    for (const l of A.lines) if (Math.abs(l.fs - body) < 0.1 * body) st.fontChars.set(l.font, (st.fontChars.get(l.font) || 0) + l.chars);
    const ls = A.lines;
    for (let i = 1; i < ls.length; i++) {
      const a = ls[i - 1], b = ls[i];
      if (a.fr !== b.fr || Math.abs(a.fs - b.fs) > 0.1 * a.fs || a.tabs || b.tabs) continue;
      const dy = b.y - a.y;
      if (dy > 0.7 * a.fs && dy < 3 * a.fs) {
        const k = Math.round(a.fs * 2) / 2;
        let arr = st.pitch.get(k);
        if (!arr) st.pitch.set(k, (arr = []));
        if (arr.length < 600) arr.push(dy);
      }
      if (dy > 0.7 * a.fs && dy < 1.7 * a.fs && st.slack.length < 3000) {
        st.slack.push(a.rtl ? (a.x0 - a.fl) / a.fs : (a.frr - a.x1) / a.fs);
      }
      const slackA = (a.frr - a.x1) / a.fs;
      if (slackA > 3 && dy < 1.7 * a.fs && !LIST_RE.test(plain(b.text))) {
        st.indAll++;
        const ind = (b.x0 - b.fl) / b.fs;
        if (ind > 0.8 && ind < 8) st.indHit++;
      }
    }
    this._ragged = null;
    this._just = null;
    this._pitch = null;
  }

  get bodyFs() {
    let best = 10, bc = -1;
    for (const [k, c] of this.st.fsChars) if (c > bc) { bc = c; best = k; }
    return best;
  }
  get bodyFont() {
    let best = null, bc = -1;
    for (const [k, c] of this.st.fontChars) if (c > bc) { bc = c; best = k; }
    return best;
  }
  get ragged() {
    if (this._ragged == null) this._ragged = quantile(this.st.slack.slice().sort((a, b) => a - b), 0.6);
    return this._ragged;
  }
  // Justified text: most lines end flush with the column edge.
  get justified() {
    if (this._just == null) {
      const s = this.st.slack;
      this._just = s.length >= 4 && s.filter((v) => Math.abs(v) < 0.35).length / s.length > 0.55;
    }
    return this._just;
  }
  get indentStyle() { return this.st.indAll >= 3 && this.st.indHit / this.st.indAll > 0.5; }
  pitchFor(fs) {
    const k = Math.round(fs * 2) / 2;
    if (!this._pitch) this._pitch = new Map();
    if (this._pitch.has(k)) return this._pitch.get(k);
    const v = this._pitchCalc(fs, k);
    this._pitch.set(k, v);
    return v;
  }
  _pitchCalc(fs, k) {
    const arr = this.st.pitch.get(k);
    if (arr && arr.length >= 4) return median(arr);
    let best = null, bd = Infinity;
    for (const [kk, a] of this.st.pitch) if (a.length >= 4 && Math.abs(kk - k) < bd) { bd = Math.abs(kk - k); best = median(a) * (k / kk); }
    return best || 1.25 * fs;
  }

  // --------------------------------------------------------- finalize page
  finalize(p) {
    const A = this.pages[p];
    const { W, H } = A;
    const body = this.bodyFs;
    const WIN = this.WIN;
    const lo = Math.max(1, p - WIN), hi = Math.min(this.N, p + WIN);
    const need = hi - lo >= 4 ? 2 : 1;
    const drop = new Set();
    for (const c of A.cands) {
      const t = plain(c.l.text).trim();
      if (PAGE_NUM_RE.test(c.sig) && t.length <= 24) { drop.add(c.l); continue; }
      if (c.l.fs > 1.08 * body || c.sig.length < 2) continue;
      let count = 0;
      for (let j = lo; j <= hi; j++) {
        if (j === p || !this.pages[j]) continue;
        if (this.pages[j].cands.some((d) => d.zone === c.zone && Math.abs(d.rel - c.rel) < 0.03 &&
          (d.sig === c.sig || d.segs.some((x) => c.segs.includes(x))))) count++;
      }
      if (count >= need) drop.add(c.l);
    }
    let lines = A.lines.filter((l) => !drop.has(l));

    // Footnotes: small lines with no body text below them, the first of
    // which starts with its mark (a number, a symbol or a raised mark).
    const cand = lines.filter((l) => {
      if (l.fs > 0.88 * body || l.top < 0.55 * H || l.cellRow || CAPTION_RE.test(plain(l.text).trim())) return false;
      return !lines.some((m) => m !== l && m.fs > 0.9 * body && m.top > l.bottom &&
        Math.min(m.x1, l.x1) - Math.max(m.x0, l.x0) > 0);
    }).sort((a, b) => a.top - b.top);
    const notes = cand.length && NOTE_RE.test(unstyled(cand[0].text)) ? cand : [];
    if (notes.length) { const ns = new Set(notes); lines = lines.filter((l) => !ns.has(l)); }

    // The page's text edge: where its long lines start, running heads and footers
    // left out (a boxed or inset passage starts a little further in).
    const longX = lines.filter((l) => l.chars >= 30 && !l.cellRow && !l.rtl).map((l) => l.x0).sort((a, b) => a - b);
    const pl = longX.length >= 3 ? quantile(longX, 0.1) : null;
    for (const l of lines) l.pl = pl;

    // Page furniture (running heads, page numbers, footnotes) bounds picture regions.
    let fTop = 0, fBot = H;
    for (const l of drop) { if (l.top < 0.5 * H) fTop = Math.max(fTop, l.bottom + 1); else fBot = Math.min(fBot, l.top - 1); }
    for (const l of notes) fBot = Math.min(fBot, l.top - 1);

    const chars = lines.reduce((s, l) => s + l.chars, 0);
    const big = lines.some((l) => l.fs >= 1.15 * body);
    if (!lines.length || (chars < 40 && !big && lines.length >= 2 && lines.every((l) => l.chars < 25))) {
      // Scanned page or full-page picture: show the page itself.
      this.markerFor = null;
      this.queueFloat({ t: 'pb', p });
      this.queueFloat({ t: 'img', p });
      this.queueNotes(notes, p);
      return;
    }

    // Drop caps: a huge first letter belongs to the paragraph beside it.
    for (let i = 0; i < lines.length - 1; i++) {
      const d = lines[i], n = lines[i + 1];
      const t = plain(d.text).trim();
      if (t.length <= 2 && d.fs >= 1.8 * body && n.fs < 1.3 * body && n.x0 >= d.x1 - 0.5 * n.fs && n.top < d.bottom + n.fs && n.bottom > d.top - n.fs) {
        n.text = t + n.text.replace(/^\s+/, '');
        lines.splice(i, 1);
        break;
      }
    }

    // Figure labels: runs of short, scattered or small lines -> picture region.
    const floats = [];
    const labelish = (l) => l.chars <= 40 && !l.tabs && (l.fs < 0.85 * body || l.chars <= 12) && !CAPTION_RE.test(plain(l.text)) && !LIST_RE.test(plain(l.text));
    const keep = [];
    for (let i = 0; i < lines.length;) {
      if (!labelish(lines[i])) { keep.push(lines[i++]); continue; }
      let j = i;
      while (j < lines.length && labelish(lines[j])) j++;
      const run = lines.slice(i, j);
      const small = run.filter((l) => l.fs < 0.85 * body).length;
      const aligned = run.filter((l) => Math.abs(l.x0 - l.fl) < 1.0 * l.fs).length;
      if ((run.length >= 2 && small >= 2) || (run.length >= 3 && aligned < 0.5 * run.length)) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const l of run) { x0 = Math.min(x0, l.x0); x1 = Math.max(x1, l.x1); y0 = Math.min(y0, l.top); y1 = Math.max(y1, l.bottom); }
        floats.push({ x0, y0, x1, y1, label: true });
      } else keep.push(...run);
      i = j;
    }
    lines = keep;

    // Blank areas that might hold a picture: full-width bands, gaps inside a
    // column, and empty space above or below a column.
    if (lines.length) {
      const pitch = this.pitchFor(body);
      const minGap = Math.max(0.06 * H, 4 * pitch);
      // Pictures may sit anywhere between the running head and the footer.
      const cTop = Math.max(fTop, Math.min(0.07 * H, ...lines.map((l) => l.top)));
      const cBot = Math.min(fBot, Math.max(0.93 * H, ...lines.map((l) => l.bottom)));
      let L0 = Infinity, R0 = -Infinity;
      for (const l of lines) { L0 = Math.min(L0, l.x0); R0 = Math.max(R0, l.x1); }
      if (R0 - L0 < 0.5 * W) { L0 = Math.min(L0, 0.1 * W); R0 = Math.max(R0, 0.9 * W); }
      const byTop = lines.slice().sort((a, b) => a.top - b.top);
      let end = cTop;
      for (const l of byTop) {
        if (l.top - end >= minGap) floats.push({ x0: L0, y0: end, x1: R0, y1: l.top });
        end = Math.max(end, l.bottom);
      }
      if (cBot - end >= minGap) floats.push({ x0: L0, y0: end, x1: R0, y1: cBot });
      const ovX = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0;
      for (const l of lines) {
        const col = { x0: l.fl, x1: l.frr };
        const above = lines.filter((m) => m !== l && m.bottom <= l.top + 1 && ovX(m, col));
        const below = lines.filter((m) => m !== l && m.top >= l.bottom - 1 && ovX(m, col));
        const upEdge = above.length ? Math.max(...above.map((m) => m.bottom)) : cTop;
        if (l.top - upEdge >= minGap) floats.push({ x0: col.x0, y0: upEdge, x1: col.x1, y1: l.top });
        if (!below.length && cBot - l.bottom >= minGap) floats.push({ x0: col.x0, y0: l.bottom, x1: col.x1, y1: cBot });
      }
    }
    // Small lines hugging a picture (axis labels, legends) belong to it.
    for (let i = 0; floats.length && i < lines.length; i++) {
      const l = lines[i];
      if (l.fs >= 0.85 * body || l.chars > 60 || CAPTION_RE.test(plain(l.text).trim())) continue;
      if (l.tabs && [lines[i - 1], lines[i + 1]].some((m) => m && m.tabs && m.fr === l.fr)) continue;
      const f = floats.find((g) => Math.min(l.x1, g.x1) - Math.max(l.x0, g.x0) > 0 &&
        l.top < g.y1 + 1.2 * body && l.bottom > g.y0 - 1.2 * body);
      if (!f) continue;
      f.x0 = Math.min(f.x0, l.x0); f.x1 = Math.max(f.x1, l.x1); f.y0 = Math.min(f.y0, l.top); f.y1 = Math.max(f.y1, l.bottom);
      lines.splice(i, 1);
      i = -1; // a grown region may now reach other labels
    }
    // Merge overlapping regions (a label cluster plus the blank space around it).
    floats.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const merged = [];
    for (const f of floats) {
      const g = merged.find((m) => f.y0 <= m.y1 + 0.6 * body && f.y1 >= m.y0 - 0.6 * body && Math.min(f.x1, m.x1) - Math.max(f.x0, m.x0) > 0);
      if (g) { g.x0 = Math.min(g.x0, f.x0); g.x1 = Math.max(g.x1, f.x1); g.y0 = Math.min(g.y0, f.y0); g.y1 = Math.max(g.y1, f.y1); }
      else merged.push({ ...f });
    }
    for (const f of merged) {
      const ov = (l) => Math.min(l.x1, f.x1) - Math.max(l.x0, f.x0) > 0;
      let b = lines.find((l) => l.top >= f.y1 - 2 && ov(l));
      if (!b) {
        // Nothing below it in its column: it goes after the last line above it.
        let ai = -1;
        lines.forEach((l, i) => { if (l.bottom <= f.y0 + 2 && ov(l)) ai = i; });
        b = ai >= 0 ? lines[ai + 1] : lines.find((l) => l.top >= f.y1 - 2);
      }
      f.before = b || null;
    }
    const figAt = new Map();
    for (const f of merged) {
      const pad = 0.5 * body;
      let x0 = Math.max(0, f.x0 - pad), y0 = Math.max(fTop, f.y0 - pad), x1 = Math.min(W, f.x1 + pad), y1 = Math.min(fBot, f.y1 + pad);
      // The padding must not reach into the text around the picture.
      for (const l of lines) {
        if (Math.min(l.x1, x1) - Math.max(l.x0, x0) <= 0 || Math.min(l.bottom, y1) - Math.max(l.top, y0) <= 0) continue;
        if (l.bottom <= f.y0 + 1) y0 = Math.max(y0, l.bottom);
        else if (l.top >= f.y1 - 1) y1 = Math.min(y1, l.top);
        else if (l.x1 <= f.x0 + 1) x0 = Math.max(x0, l.x1);
        else if (l.x0 >= f.x1 - 1) x1 = Math.min(x1, l.x0);
      }
      const r = [x0 / W, y0 / H, x1 / W, y1 / H].map((v) => Math.round(v * 1e4) / 1e4);
      if (r[2] - r[0] < 0.05 || r[3] - r[1] < 0.02) continue;
      const blk = { t: 'fig', p, r };
      const key = f.before || 'end';
      if (!figAt.has(key)) figAt.set(key, []);
      figAt.get(key).push(blk);
    }

    // Table rows: two or more neighbouring lines with column gaps.
    const nearRow = (l, m) => m && m.tabs && (m.top > l.top ? m.top - l.bottom : l.top - m.bottom) < 2.5 * l.fs;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (!l.tabs) continue;
      if (l.cellRow || nearRow(l, lines[i - 1]) || nearRow(l, lines[i + 1])) l.row = true;
      else { l.text = l.text.replace(/\t/g, ' '); l.tabs = 0; }
    }

    this.markerFor = p;
    for (const l of lines) {
      const figs = figAt.get(l);
      if (figs) for (const f of figs) this.queueFloat(f);
      this.place(l);
    }
    const tail = figAt.get('end');
    if (tail) for (const f of tail) this.queueFloat(f);
    this.queueNotes(notes, p);
    if (this.markerFor === p) this.emit({ t: 'pb', p }, p);
    // Free memory of pages that left the look-ahead window.
    const old = this.pages[p - this.WIN - 1];
    if (old) { old.lines = null; old.frames = null; }
  }

  // ------------------------------------------------------ block assembly
  emit(b, page) {
    if (this.markerFor != null && page >= this.markerFor) {
      const mp = this.markerFor;
      this.markerFor = null;
      if (b.t !== 'pb') this.blocks.push({ t: 'pb', p: mp });
    }
    this.blocks.push(b);
  }

  queueFloat(b) {
    if (this.open && this.open.t === 'p' && !this.open.k) this.pending.push(b);
    else { this.closeOpen(); this.emit(b, b.p); }
  }

  // Footnote lines become small paragraphs shown after the current paragraph.
  queueNotes(notes, p) {
    let cur = null, last = null;
    for (const l of notes) {
      const fresh = !cur || /^\s*(\u0001|[\d*†‡§¶]{1,3}[.)]?\s)/.test(l.text) || l.y - last.y > 1.7 * l.fs || l.x0 > last.x0 + 0.8 * l.fs || l.y < last.y;
      if (fresh) { cur = { t: 'p', k: 'fn', s: [l.text], p }; this.pending.push(cur); }
      else cur.s[0] = joinLines(cur.s[0], l.text);
      last = l;
    }
  }

  flushPending() {
    const list = this.pending;
    this.pending = [];
    for (const b of list) this.emit(b, b.p);
  }

  closeOpen() {
    const o = this.open;
    if (!o) { this.flushPending(); return; }
    this.open = null;
    const blk = this.toBlock(o);
    this.prev = { k: blk.k, t: blk.t, x0: o.x0, last: o.last };
    this.emit(blk, blk.p);
    this.flushPending();
  }

  toBlock(o) {
    if (o.t === 'tb') return { t: 'tb', rows: o.rows, p: o.p };
    const s = o.segs.filter((x) => x !== '');
    const whole = plain(o.segs.filter((x) => typeof x === 'string').join(' ')).trim();
    if (o.t === 'h') {
      // A long line of large text that ends like a sentence is a lead paragraph, not a heading.
      if (/[.;]$/.test(whole) && whole.split(/\s+/).length >= 10) return { t: 'p', k: 'lead', s, p: o.p };
      return { t: 'h', l: o.level, s, p: o.p };
    }
    const blk = { t: 'p', s: o.small ? s.map((x) => (typeof x === 'string' ? '\u000e' + x + '\u000f' : x)) : s, p: o.p };
    let k = o.k;
    // A lone short line in capitals (WHAT IT IS TESTING) is a section label.
    if (o.n === 1 && (!k || k === 'sm')) {
      const letters = whole.replace(/[^\p{L}]/gu, '');
      if (whole.length <= 70 && letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase() &&
        !/[.,;]$/.test(whole) && o.first.fs <= 1.1 * this.bodyFs) return { t: 'p', k: 'lbl', s, p: o.p };
    }
    // A lone short line in a different font or all caps reads as a heading.
    if (!k && o.n === 1 && o.first.fs >= 0.95 * this.bodyFs) {
      const t = plain(o.text).trim();
      const letters = t.replace(/[^\p{L}]/gu, '');
      if (t.length >= 2 && t.length <= 90 && letters.length >= 2 && !endsSentence(t) && !/[,;]$/.test(t) && !CAPTION_RE.test(t) &&
        ((o.font && this.bodyFont && o.font !== this.bodyFont) || (letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()))) {
        return { t: 'h', l: 3, s, p: o.p };
      }
    }
    // Every line starting a little in from the text edge: a boxed or inset passage.
    const f = o.first;
    if (!k && !f.rtl && f.pl != null) {
      const ind = o.minX - f.pl;
      if (ind >= 0.25 * f.fs && ind <= 0.8 * f.fs && o.maxX - o.minX <= 0.2 * f.fs && (o.n >= 2 || (this.prev && this.prev.k === 'quote'))) k = 'quote';
    }
    if (k) blk.k = k;
    return blk;
  }

  // Did line A end before the edge on purpose (end of a paragraph)? L is the
  // line after it: if L's first word would have fitted on A, A was ended early.
  isShort(A, L) {
    const slack = (A.rtl ? A.x0 - A.fl : A.frr - A.x1) / A.fs;
    if (/\p{L}[-‐­]$/u.test(plain(A.text).trim())) return false;
    if (L) {
      const nt = plain(L.text).trim();
      const cjk = isCJK(nt[0]);
      const word = cjk ? nt[0] : (/^\S+/.exec(nt) || [''])[0];
      if (word) {
        const room = A.rtl ? A.x0 - A.frn : A.frm - A.x1;
        const avg = (L.x1 - L.x0) / nt.length;
        const need = word.length * avg + (cjk ? 0 : 0.28 * L.fs);
        if (room > need + 0.6 * A.fs) return true; // the next word would have fitted
        if (!this.justified) return false;         // ragged-right text that simply wrapped
      }
    }
    if (slack > Math.max(2.0, this.ragged + 1.5)) return true;
    if (this.justified && slack > 1.0 && endsSentence(A.text)) return true;
    return false;
  }

  startBlock(l) {
    const body = this.bodyFs;
    const ratio = l.fs / body;
    const o = { first: l, last: l, n: 1, p: l.page, font: l.font, x0: l.x0, minX: l.x0, maxX: l.x0, text: l.text, segs: [l.text] };
    if (l.row) {
      o.t = 'tb';
      o.rows = [l.cells || l.text.split('\t').map((c) => c.trim())];
    } else if (ratio >= 1.15 && l.chars <= 200) {
      o.t = 'h';
      o.level = ratio >= 1.6 ? 1 : ratio >= 1.25 ? 2 : 3;
    } else if (ratio >= 1.05 && l.bold && l.chars <= 200) {
      o.t = 'h';
      o.level = 3;
    } else {
      o.t = 'p';
      const pt = plain(l.text);
      if (LIST_RE.test(pt)) o.k = 'li';
      else if (CAPTION_RE.test(pt)) o.k = 'cap';
      else if (ratio < 0.88) o.k = 'sm';
    }
    return o;
  }

  continues(o, L) {
    const A = o.last;
    if (o.t === 'tb') return !!L.row && L.page === A.page && L.top > A.top && L.top - A.bottom < 2.5 * Math.max(L.fs, A.fs);
    if (L.row) return false;
    const fsM = Math.max(A.fs, L.fs);
    const sameFrame = A.page === L.page && A.fr === L.fr;
    if (Math.abs(A.fs - L.fs) > 0.12 * fsM) {
      // A small run at the end of a line ("60 to 90 seconds") may wrap onto a line of its own.
      const smallWrap = o.t === 'p' && sameFrame && L.chars <= 30 && Math.abs(A.fsEnd - L.fs) <= 0.12 * Math.max(A.fsEnd, L.fs) &&
        L.y > A.y && L.y - A.y < 2 * A.fs;
      if (!smallWrap) return false;
    }
    const lt = plain(L.text);
    if (LIST_RE.test(lt)) return false;
    if (L.boldStart && !A.boldEnd && ITEM_RE.test(lt)) return false;
    if (o.t === 'h') {
      if (!sameFrame || o.n >= 4 || L.font !== A.font) return false;
      const dy = L.y - A.y;
      return dy > 0 && (dy < 1.45 * fsM || (dy < 1.9 * fsM && !endsSentence(A.text)));
    }
    if (o.k === 'cap' && !sameFrame) return false;
    if (o.k !== 'cap' && CAPTION_RE.test(plain(L.text).trim()) && (endsSentence(A.text) || !sameFrame || L.fs < 0.95 * A.fs)) return false;
    const short = this.isShort(A, L);
    if (sameFrame) {
      const dy = L.y - A.y;
      if (dy > 1.32 * this.pitchFor(A.fs) + 0.5) return false;
      if (short) return false;
      if (o.k === 'li' || o.k === 'lic') return L.x0 > o.x0 + 0.5 * L.fs;
      if (!A.rtl) {
        const ind = L.x0 - A.x0;
        if (ind > 0.8 * L.fs) return false;
        if (ind < -0.8 * L.fs && o.n >= 2) return false;
      }
      return true;
    }
    if (short) return false;
    if (!L.rtl && L.x0 > L.fl + 0.8 * L.fs) return false;
    if (o.k === 'li' && !L.rtl && L.x0 <= L.fl + 0.3 * L.fs && !startsLower(plain(L.text))) return false;
    return true;
  }

  appendLine(o, L) {
    if (o.t === 'tb') {
      o.rows.push(L.cells || L.text.split('\t').map((c) => c.trim()));
      o.last = L; o.n++;
      return;
    }
    const segs = o.segs;
    let cur = segs[segs.length - 1];
    // Text much smaller than the paragraph's own stays small when joined.
    const add = L.fs < 0.85 * o.first.fs && !/^\u000e/.test(L.text) ? '\u000e' + L.text + '\u000f' : L.text;
    const joined = joinLines(cur, add);
    if (this.markerFor === L.page && L.page !== o.last.page) {
      // Paragraph continues on a new page: mark the spot between words.
      let pos = joined.length - add.length;
      if (pos > 0 && !/\s/.test(joined[pos - 1]) && !isCJK(joined[pos - 1]) && !isCJK(joined[pos])) {
        const m = /\s/.exec(joined.slice(pos));
        pos = m ? pos + m.index + 1 : joined.length;
      }
      segs[segs.length - 1] = joined.slice(0, pos).replace(/\s+$/, ' ');
      segs.push(L.page);
      segs.push(joined.slice(pos));
      this.markerFor = null;
    } else {
      segs[segs.length - 1] = joined;
    }
    o.last = L;
    o.n++;
    o.minX = Math.min(o.minX, L.x0);
    o.maxX = Math.max(o.maxX, L.x0);
  }

  place(L) {
    const o = this.open;
    if (o && this.continues(o, L)) { this.appendLine(o, L); return; }
    this.closeOpen();
    this.open = this.startBlock(L);
    // A paragraph indented under a list item (the answer under a question) belongs to that item.
    const pv = this.prev, n = this.open;
    if (n.t === 'p' && (!n.k || n.k === 'sm') && pv && (pv.k === 'li' || pv.k === 'lic') && pv.last.page === L.page &&
      L.y > pv.last.y && L.y - pv.last.y < 2.6 * Math.max(L.fs, pv.last.fs) && L.x0 > pv.x0 + 0.5 * L.fs) {
      if (n.k === 'sm') n.small = true;
      n.k = 'lic';
      n.x0 = pv.x0;
    }
    if (this.markerFor != null && L.page >= this.markerFor) {
      this.blocks.push({ t: 'pb', p: this.markerFor });
      this.markerFor = null;
    }
  }
}

export function joinLines(a, b) {
  if (!a) return b;
  if (!b) return a;
  // Style marks at the join stay where they are; decisions use the visible text.
  const tail = /[\u0006\u0012\u000f\u000c]*$/.exec(a)[0], head = /^[\u0005\u0011\u000e\u000b]*/.exec(b)[0];
  let A = a.slice(0, a.length - tail.length);
  const B = b.slice(head.length);
  const last = A[A.length - 1];
  let sep = ' ';
  if (last === '­') { A = A.slice(0, -1); sep = ''; }
  else if ((last === '-' || last === '‐') && /\p{L}$/u.test(A.slice(0, -1))) {
    if (/^\p{Ll}/u.test(B)) A = A.slice(0, -1);
    sep = '';
  } else if (isCJK(plain(A).slice(-1)) || isCJK(B[0]) || /\s$/.test(A)) sep = '';
  // Bold (or italic) closing and reopening at the join becomes one run.
  let mid = tail + sep + head;
  for (const [c, o] of [['\u0006', '\u0005'], ['\u0012', '\u0011'], ['\u000f', '\u000e'], ['\u000c', '\u000b']]) {
    if (mid.includes(c) && mid.includes(o)) mid = mid.replace(c, '').replace(o, '');
  }
  return A + mid + B;
}

// Plain text of a block, for search and headings lists.
export function blockText(b) {
  if (b.t === 'tb') return b.rows.map((r) => r.join('  ')).join('\n');
  if (!b.s) return '';
  return b.s.filter((x) => typeof x === 'string').map(plain).join('');
}
