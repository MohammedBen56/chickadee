// Chickadee's PDF page. Chrome's built-in PDF viewer is closed to extensions (no
// content script can see its text), so a PDF is drawn again here with PDF.js: a
// canvas per page for the picture, and a transparent text layer on top. content.js
// then reads and highlights that text layer exactly as it does any web page.
//
// Two ways in:
//  - embedded: pdfhost.js swaps Chrome's viewer for this page in an iframe and
//    posts the PDF's bytes (it fetches them same-origin, so logged-in PDFs work).
//  - standalone: opened in its own tab from the popup; the user picks a file.
import * as pdfjs from 'pdfjs-dist';

const V = (p) => chrome.runtime.getURL('vendor/pdfjs/' + p);
pdfjs.GlobalWorkerOptions.workerSrc = V('pdf.worker.min.mjs');

const $ = (id) => document.getElementById(id);
const embedded = window.parent !== window;
const READER_ACTIONS = new Set(['READ', 'READ_FROM_POINT', 'TOGGLE', 'STOP']);

let ready = false;          // every page's text layer is built and annotated
let pending = [];           // reader commands that arrived before that
let loadedOnce = false;

/* ---------- status + reader commands ---------- */
function status(text, isError) {
  const el = $('kl-status');
  el.textContent = text || '';
  el.classList.toggle('kl-error', !!isError);
}
function command(action) {
  if (!READER_ACTIONS.has(action)) return;
  if (!ready) {
    if (pending[pending.length - 1] !== action) pending.push(action);
    return;
  }
  window.__chickadeeReader?.handle(action);
}
function flush() {
  const q = pending; pending = [];
  for (const a of q) command(a);
}

/* ---------- getting the bytes ---------- */
function xhrBytes(url) {
  // XHR, not fetch: fetch has no file:// support, and XHR from an extension page
  // can read file:// once "Allow access to file URLs" is on.
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    x.onload = () => (x.status === 200 || (x.status === 0 && x.response && x.response.byteLength))
      ? resolve(x.response) : reject(new Error('HTTP ' + x.status));
    x.onerror = () => reject(new Error('could not read ' + url));
    x.send();
  });
}
function nameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : url;
  } catch (e) { return url || 'PDF'; }
}

/* ---------- text analysis ---------- */
// PDF text arrives as positioned runs, not words or paragraphs. Three things make
// it read badly if left alone, and each is fixed by tagging the run's <span> with a
// hint that content.js honours (see "PDF hints" there):
//   data-kl-join="0"   run continues the next one with no space ("H","2","O")
//   data-kl-join="hy"  line ends in a split word: drop the hyphen, no space
//   data-kl-join="br"  a paragraph or heading ends here: force a sentence break
//   data-kl-skip       running header/footer or page number: don't read it
const isBlank = (s) => !s || !s.trim();
const fontH = (it) => Math.hypot(it.transform[2], it.transform[3]) || it.height || 0;
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

function linesOf(items) {
  // group item indices into visual lines, using hasEOL and baseline jumps
  const lines = [];
  let cur = [], curY = null, curH = 0;
  items.forEach((it, k) => {
    if (!isBlank(it.str)) {
      const y = it.transform[5], h = fontH(it);
      if (curY !== null && Math.abs(y - curY) > 0.6 * Math.max(h, curH) && cur.length) {
        lines.push(cur); cur = [];
      }
      if (curY === null || !cur.some(j => !isBlank(items[j].str))) { curY = y; curH = h; }
    }
    cur.push(k);
    if (it.hasEOL) { lines.push(cur); cur = []; curY = null; }
  });
  if (cur.length) lines.push(cur);
  return lines.map((idx) => {
    const text = idx.map(k => items[k].str).join('').replace(/\s+/g, ' ').trim();
    const solid = idx.filter(k => !isBlank(items[k].str));
    if (!solid.length) return { idx, text, y: null, h: 0 };
    // the line's size is its dominant font, so a footnote mark doesn't decide it
    let best = 0, h = 0;
    const sizes = new Map();
    for (const k of solid) {
      const s = Math.round(fontH(items[k]) * 10) / 10;
      const n = (sizes.get(s) || 0) + items[k].str.length;
      sizes.set(s, n);
      if (n > best) { best = n; h = s; }
    }
    return { idx, text, y: items[solid[0]].transform[5], h };
  });
}

function annotate(pages) {
  const n = pages.length;
  for (const p of pages) p.lines = linesOf(p.items);

  // Running headers/footers: lines in the top or bottom 9% of the page whose text
  // (digits ignored) repeats on 3+ pages, plus anything there that is just a page number.
  const PAGE_NO = /^[-–—\s]*(page\s+)?(#|[ivxlcdm]{1,6})(\s*(of|\/)\s*#)?[-–—\s]*$/i;
  const keyOf = (t) => t.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
  const seen = new Map();
  const margin = (p, l) => {
    if (l.y === null || !l.text) return false;
    const [, y0, , y1] = p.view, band = 0.09 * (y1 - y0);
    return l.y > y1 - band || l.y < y0 + band;
  };
  pages.forEach((p, pi) => {
    for (const l of p.lines) if (margin(p, l)) {
      const k = keyOf(l.text);
      if (!seen.has(k)) seen.set(k, new Set());
      seen.get(k).add(pi);
    }
  });
  let skipped = 0;
  // Text set at an angle to the rest of the page (the sideways arXiv stamp in the
  // margin, "DRAFT" watermarks, rotated axis labels) is not part of the reading.
  for (const p of pages) {
    const weight = new Map();
    const angleOf = (it) => Math.round(Math.atan2(it.transform[1], it.transform[0]) * 20) / 20;
    for (const it of p.items) if (!isBlank(it.str)) {
      const a = angleOf(it);
      weight.set(a, (weight.get(a) || 0) + it.str.length);
    }
    let main = 0, most = -1;
    for (const [a, w] of weight) if (w > most) { most = w; main = a; }
    p.items.forEach((it, k) => {
      if (!isBlank(it.str) && Math.abs(angleOf(it) - main) > 0.1) {
        p.divs[k]?.setAttribute('data-kl-skip', '');
        skipped++;
      }
    });
  }
  for (const p of pages) for (const l of p.lines) {
    if (!margin(p, l)) continue;
    const k = keyOf(l.text);
    if (PAGE_NO.test(k) || (n >= 4 && seen.get(k).size >= 3)) {
      l.skip = true; skipped++;
      for (const j of l.idx) p.divs[j]?.setAttribute('data-kl-skip', '');
    }
  }

  // A hyphen at the end of a line is either a word split by the typesetter
  // ("infor-" "mation") or a real compound that happened to break there
  // ("English-" "to-German", "self-" "attention"). The rest of the document
  // usually settles it: the same word written elsewhere unbroken, or hyphenated.
  const vocab = new Set(), pairs = new Set();
  for (const p of pages) for (const it of p.items) {
    for (const w of it.str.toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) || []) {
      const parts = w.split('-');
      if (parts.length === 1) vocab.add(w);
      for (let i = 1; i < parts.length; i++) pairs.add(parts[i - 1] + '-' + parts[i]);
    }
  }
  const lineEndHyphen = (a, b) => {
    if (/­$/.test(a)) return 'hy';                       // soft hyphen: always a split word
    const before = (a.match(/([\p{L}\p{N}-]+)-$/u) || [, ''])[1];
    const after = (b.match(/^[\p{L}\p{N}-]+/u) || [''])[0];
    const x = before.split('-').pop().toLowerCase(), y = after.split('-')[0].toLowerCase();
    if (vocab.has(x + y)) return 'hy';
    if (pairs.has(x + '-' + y)) return '0';                    // keep the hyphen, no space
    // no evidence either way: a capitalised or already-hyphenated word is a compound
    return /^\p{Lu}/u.test(before) || before.includes('-') || after.includes('-') ? '0' : 'hy';
  };

  for (const p of pages) {
    const { items, divs, lines } = p;
    const lineOf = new Array(items.length);
    lines.forEach((l, li) => { for (const k of l.idx) lineOf[k] = li; });
    // normal line spacing on this page, so double-spaced documents don't get a
    // sentence break at every line
    const gaps = [];
    for (let i = 1; i < lines.length; i++) {
      const a = lines[i - 1], b = lines[i];
      if (a.y === null || b.y === null) continue;
      const g = a.y - b.y;
      if (g > 0 && g < 3 * Math.max(a.h, b.h)) gaps.push(g);
    }
    const normalGap = median(gaps);

    // joins are decided between the runs that will actually be read
    const solid = [];
    items.forEach((it, k) => { if (!isBlank(it.str) && !divs[k]?.hasAttribute('data-kl-skip')) solid.push(k); });
    for (let s = 0; s + 1 < solid.length; s++) {
      const k = solid[s], j = solid[s + 1];
      const a = items[k], b = items[j], div = divs[k];
      if (!div) continue;
      let eol = lineOf[k] !== lineOf[j], space = /\s$/.test(a.str) || /^\s/.test(b.str);
      for (let m = k; m < j; m++) {
        if (items[m].hasEOL) eol = true;
        if (m > k && items[m].str && /\s/.test(items[m].str)) space = true;
      }
      if (eol) {
        const la = lines[lineOf[k]], lb = lines[lineOf[j]];
        if (/\p{L}[-­]$/u.test(a.str) && /^\p{Ll}/u.test(b.str)) {
          div.dataset.klJoin = lineEndHyphen(a.str, b.str);
        } else if (la && lb && !la.skip && !lb.skip && la.y !== null && lb.y !== null) {
          const gap = la.y - lb.y, big = Math.max(la.h, lb.h) || 1;
          const sizeChange = Math.abs(la.h - lb.h) / big > 0.2;
          // wider than this page's usual line spacing AND wide for its own font, so
          // a large heading wrapping onto a second line is not split in two
          const wideGap = normalGap > 0 && gap > 1.45 * normalGap && gap > 1.6 * big;
          if (sizeChange || wideGap) div.dataset.klJoin = 'br';
        }
      } else if (!space) {
        // only glue runs that really touch on the same baseline
        const h = Math.max(fontH(a), fontH(b)) || 1;
        const sameLine = Math.abs(a.transform[5] - b.transform[5]) < 0.4 * h;
        const touching = Math.abs(a.transform[4] + a.width - b.transform[4]) < 0.35 * h;
        if (sameLine && touching && a.transform[1] === 0 && a.transform[2] === 0) div.dataset.klJoin = '0';
      }
    }
  }
  return { skipped };
}

/* ---------- rendering ---------- */
let pages = [], doc = null, observer = null;

function renderCanvas(p) {
  if (p.canvas || !doc) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(p.viewport.width * dpr);
  canvas.height = Math.floor(p.viewport.height * dpr);
  p.wrap.prepend(canvas);
  p.canvas = canvas;
  p.task = p.page.render({
    canvasContext: canvas.getContext('2d'),
    viewport: p.viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
  });
  p.task.promise.catch(() => {}).finally(() => { p.task = null; });
}
function releaseCanvas(p) {
  // far-away pages give their bitmap back; a 300-page PDF would otherwise hold GBs
  if (!p.canvas) return;
  p.task?.cancel();
  p.canvas.width = p.canvas.height = 0;
  p.canvas.remove();
  p.canvas = null;
}

async function open({ data, name }) {
  loadedOnce = true;
  ready = false;
  $('kl-pick').hidden = true;
  $('kl-viewer').replaceChildren();
  observer?.disconnect();
  if (doc) { doc.destroy(); doc = null; }
  pages = [];
  $('kl-name').textContent = name || 'PDF';
  document.title = (name || 'PDF') + ' — Chickadee';
  status('Opening…');

  const task = pdfjs.getDocument({
    data,
    cMapUrl: V('cmaps/'), cMapPacked: true,
    standardFontDataUrl: V('standard_fonts/'),
    wasmUrl: V('wasm/'), iccUrl: V('iccs/'),
    isEvalSupported: false, enableXfa: false
  });
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD
      ? 'Wrong password. Try again:' : 'This PDF is password-protected. Password:');
    if (pw === null) task.destroy(); else update(pw);
  };
  try { doc = await task.promise; }
  catch (e) { status('Could not open this PDF: ' + (e.message || e), true); return; }

  const first = await doc.getPage(1);
  const base = first.getViewport({ scale: 1 });
  const target = Math.min(Math.max(320, window.innerWidth - 48), 980);
  const scale = target / base.width;

  observer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = pages[+e.target.dataset.page];
      if (!p) continue;
      if (e.isIntersecting) renderCanvas(p); else releaseCanvas(p);
    }
  }, { rootMargin: '1500px 0px' });

  const viewer = $('kl-viewer');
  for (let i = 1; i <= doc.numPages; i++) {
    status(`Preparing page ${i} of ${doc.numPages}…`);
    const page = i === 1 ? first : await doc.getPage(i);
    const viewport = page.getViewport({ scale });
    const wrap = document.createElement('div');
    wrap.className = 'kl-page';
    wrap.dataset.page = String(i - 1);
    wrap.style.width = viewport.width + 'px';
    wrap.style.height = viewport.height + 'px';
    wrap.style.setProperty('--total-scale-factor', String(viewport.width / viewport.rawDims.pageWidth));
    const tl = document.createElement('div');
    tl.className = 'textLayer';
    wrap.appendChild(tl);
    viewer.appendChild(wrap);

    const textContent = await page.getTextContent();
    const layer = new pdfjs.TextLayer({ textContentSource: textContent, container: tl, viewport });
    await layer.render();
    const items = textContent.items.filter(it => it.str !== undefined);
    const p = { page, viewport, wrap, items, divs: layer.textDivs, view: page.view, canvas: null, task: null };
    pages.push(p);
    observer.observe(wrap);
  }

  const chars = pages.reduce((s, p) => s + p.items.reduce((t, it) => t + it.str.trim().length, 0), 0);
  if (chars < 20 * doc.numPages && chars < 400) {
    status('This PDF is scanned images with no text in it, so there is nothing to read aloud.', true);
    pending = [];
    return;
  }
  const { skipped } = annotate(pages);
  status(`${doc.numPages} page${doc.numPages === 1 ? '' : 's'}` + (skipped ? ' · headers, footers & page numbers skipped' : ''));
  ready = true;
  flush();
}

/* ---------- wiring ---------- */
$('kl-read').onclick = () => command('READ');

function pickFile(file) {
  if (!file) return;
  file.arrayBuffer().then(data => open({ data, name: file.name }));
}
$('kl-file').onchange = (e) => pickFile(e.target.files[0]);
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('kl-drag'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('kl-drag'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('kl-drag');
  const f = [...(e.dataTransfer?.files || [])].find(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (f) pickFile(f);
});

if (embedded) {
  // Only the tab's pdfhost.js talks to an embedded viewer. Commands from the
  // keyboard / popup / menu reach pdfhost.js and are forwarded here.
  addEventListener('message', async (ev) => {
    if (ev.source !== window.parent) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'KLPDF_CMD') command(d.action);
    if (d.type === 'KLPDF_DATA' && !loadedOnce) {
      let data = d.data instanceof ArrayBuffer ? d.data : null;
      if (!data && d.url) {
        try { data = await xhrBytes(d.url); }
        catch (e) {
          status(/^file:/i.test(d.url)
            ? 'Can’t open local files yet: turn on “Allow access to file URLs” for Chickadee at chrome://extensions.'
            : 'Couldn’t download this PDF again (' + (d.error || e.message) + '). Save it and open the file here instead.', true);
          $('kl-pick').hidden = false;
          return;
        }
      }
      open({ data, name: d.title && !/^https?:|^file:/.test(d.title) ? d.title : nameFromUrl(d.url) });
    }
  });
  window.parent.postMessage({ type: 'KLPDF_HELLO' }, '*');
} else {
  // A viewer in its own tab. The background script can't inject into extension
  // pages, so it messages us directly (or broadcasts with our tab id).
  let myTab = null;
  chrome.tabs.getCurrent((t) => { myTab = t?.id ?? null; });
  chrome.runtime.onMessage.addListener((m, _s, respond) => {
    if (!m || !READER_ACTIONS.has(m.action)) return;
    if (m.to === 'viewer' && m.tabId !== myTab) return;
    if (m.to && m.to !== 'viewer') return;
    command(m.action);
    respond({ ok: true });
  });
  $('kl-pick').hidden = false;
  status('');
}
