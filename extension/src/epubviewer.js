// Chickadee's EPUB page. An EPUB is a zip of XHTML chapters; this page unpacks one,
// lays every chapter of the spine out in one long page, and content.js then reads and
// highlights it like any article. The book never leaves the computer: it is read with
// the File API, and its pictures are shown from blob: URLs.
import { openZip } from './zip.js';

const $ = (id) => document.getElementById(id);
const READER_ACTIONS = new Set(['READ', 'READ_FROM_POINT', 'TOGGLE', 'STOP']);

let ready = false;          // the whole book is laid out and annotated
let pending = [];           // reader commands that arrived before that
let blobUrls = [];
let toc = [];               // [{ label, depth, target }] for the Contents menu
let bookKey = null;         // where the reading position is remembered
let opening = 0;            // bumps when another book is opened mid-load

/* ---------- status + reader commands ---------- */
function status(text, isError) {
  const el = $('kl-status');
  el.textContent = text || '';
  el.classList.toggle('kl-error', !!isError);
}
function fail(text) {
  status(text, true);
  $('kl-pick').hidden = false;
  pending = [];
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

/* ---------- reading the package ---------- */
function decodeText(b) {
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  // An XML declaration may name a legacy encoding; nearly every EPUB is UTF-8.
  const head = new TextDecoder('latin1').decode(b.subarray(0, 160));
  const enc = (head.match(/^<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/) || [])[1];
  try { return new TextDecoder(enc || 'utf-8').decode(b); }
  catch (e) { return new TextDecoder().decode(b); }
}
function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  return doc.querySelector('parsererror') ? null : doc;
}
// Chapters are XHTML. A few books ship markup that isn't well-formed XML (or uses
// HTML entities without a DTD); the HTML parser takes those.
function parseChapter(text, type) {
  if (type !== 'text/html') {
    const doc = new DOMParser().parseFromString(text, type === 'image/svg+xml' ? 'image/svg+xml' : 'application/xhtml+xml');
    // (a chapter that forgot its XHTML namespace parses, but as unknown XML elements)
    const ns = type === 'image/svg+xml' ? 'http://www.w3.org/2000/svg' : 'http://www.w3.org/1999/xhtml';
    if (!doc.querySelector('parsererror') && doc.documentElement?.namespaceURI === ns) return doc;
  }
  return new DOMParser().parseFromString(text, 'text/html');
}
const byTag = (root, name) => [...root.getElementsByTagNameNS('*', name)];
const kids = (el, name) => [...el.children].filter((c) => c.localName === name);

// Resolves a link in the book against the file it appears in, giving a path inside
// the zip and a fragment. Paths in a package are URL-encoded; zip names are not.
function resolve(base, href) {
  try {
    const u = new URL(href, 'http://book/' + base.split('/').map(encodeURIComponent).join('/'));
    const dec = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
    return { path: dec(u.pathname.slice(1)), hash: dec(u.hash.slice(1)) };
  } catch (e) { return { path: '', hash: '' }; }
}
const EXT_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  svg: 'image/svg+xml', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };

/* ---------- table of contents ---------- */
async function readToc(zip, manifest, tocId) {
  const out = [];
  // EPUB 3: the navigation document's <nav epub:type="toc">
  const nav = [...manifest.values()].find((it) => /(^|\s)nav(\s|$)/.test(it.props));
  if (nav) {
    const raw = await zip.bytes(nav.path).catch(() => null);
    const doc = raw && parseChapter(decodeText(raw), nav.type);
    const navs = doc ? byTag(doc, 'nav') : [];
    const el = navs.find((n) => /(^|\s)toc(\s|$)/.test(n.getAttribute('epub:type') || n.getAttribute('role') || '')) || navs[0];
    const walk = (ol, depth) => {
      for (const li of kids(ol, 'li')) {
        const a = kids(li, 'a')[0] || kids(li, 'span')[0];
        const label = (a?.textContent || '').replace(/\s+/g, ' ').trim();
        const href = a?.getAttribute('href');
        if (label) out.push({ label, depth, ...(href ? resolve(nav.path, href) : { path: '', hash: '' }) });
        for (const sub of kids(li, 'ol')) walk(sub, depth + 1);
      }
    };
    if (el) for (const ol of kids(el, 'ol')) walk(ol, 0);
  }
  if (out.length) return out;
  // EPUB 2: the NCX
  const ncx = manifest.get(tocId) || [...manifest.values()].find((it) => it.type === 'application/x-dtbncx+xml');
  if (!ncx) return out;
  const raw = await zip.bytes(ncx.path).catch(() => null);
  const doc = raw && parseXml(decodeText(raw));
  const map = doc && byTag(doc, 'navMap')[0];
  const walk = (parent, depth) => {
    for (const pt of kids(parent, 'navPoint')) {
      const label = (byTag(pt, 'text')[0]?.textContent || '').replace(/\s+/g, ' ').trim();
      const src = kids(pt, 'content')[0]?.getAttribute('src');
      if (label && src) out.push({ label, depth, ...resolve(ncx.path, src) });
      walk(pt, depth + 1);
    }
  };
  if (map) walk(map, 0);
  return out;
}

/* ---------- turning a chapter into part of this page ---------- */
// Everything that could run code, load something from the network, or restyle the
// viewer goes. The book is shown in Chickadee's own typography, not its stylesheet.
const DROP = new Set(['script', 'style', 'link', 'meta', 'base', 'title', 'head', 'iframe', 'frame',
  'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'select', 'textarea', 'template',
  'audio', 'video', 'source', 'track', 'canvas', 'noscript', 'portal', 'dialog',
  'set', 'animate', 'animatetransform', 'animatemotion', 'foreignobject', 'switch']);
const DROP_ATTRS = new Set(['srcset', 'ping', 'background', 'poster', 'formaction', 'action', 'lowsrc',
  'dynsrc', 'longdesc', 'usemap', 'contenteditable', 'autofocus', 'tabindex', 'accesskey', 'popover']);
// "[12]", "12", "*", "†", "iv" … a link this short is a footnote marker, not prose
const NOTE_MARK = /^[\[(]?\s*(\d{1,4}|[*†‡§¶#]{1,3}|[ivxlc]{1,6}|[a-z])\s*[\])]?$/i;
const isNoteType = (el) => /(^|\s)(noteref|doc-noteref)(\s|$)/.test(((el.getAttribute('epub:type') || '') + ' ' + (el.getAttribute('role') || '')));
const NOTE_BODY = /(^|\s)(footnote|endnote|rearnote|note|doc-footnote|doc-endnote)(\s|$)/;

function renameEl(el, tag) {
  const n = document.createElement(tag);
  for (const a of el.attributes) {
    try { n.setAttributeNS(a.namespaceURI, a.name, a.value); } catch (e) { /* odd attribute name */ }
  }
  n.append(...el.childNodes);
  el.replaceWith(n);
  return n;
}

function prepareChapter(body, ch, book) {
  const idFor = (id) => 'kl' + ch.index + '-' + id;
  const images = [];   // [element, attribute, reference]
  for (const el of [...body.querySelectorAll('*')]) {
    if (!body.contains(el)) continue;                  // inside something already dropped
    const tag = el.localName.toLowerCase();
    const isHtml = el.namespaceURI === 'http://www.w3.org/1999/xhtml';
    const isSvg = el.namespaceURI === 'http://www.w3.org/2000/svg';
    if (DROP.has(tag) || (!isHtml && !isSvg && el.namespaceURI !== 'http://www.w3.org/1998/Math/MathML')) {
      el.remove();
      continue;
    }
    let href = null, src = null;
    for (const a of [...el.attributes]) {
      const n = a.localName.toLowerCase();
      if (n.startsWith('on') || DROP_ATTRS.has(n) || /^data-(kl|chickadee)/i.test(a.name)) el.removeAttributeNode(a);
      else if (n === 'style') {
        // the book's CSS isn't used, but what it hides stays hidden
        if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(a.value)) el.setAttribute('hidden', '');
        el.removeAttributeNode(a);
      } else if (n === 'class') el.removeAttributeNode(a);
      else if (n === 'href') { href = a.value; el.removeAttributeNode(a); }
      else if (n === 'src' || n === 'data') { src = a.value; el.removeAttributeNode(a); }
      else if (n === 'id') el.id = idFor(a.value);
      else if (isSvg && a.value.includes('url(#')) a.value = a.value.replace(/url\(#/g, 'url(#' + idFor(''));
    }
    if (tag === 'a' && !el.id && el.getAttribute('name')) el.id = idFor(el.getAttribute('name'));

    if (tag === 'a' && href != null) {
      const h = href.trim();
      if (/^(https?|mailto):/i.test(h)) {
        el.setAttribute('href', h);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      } else if (h && !/^[a-z][a-z0-9+.-]*:/i.test(h)) {     // javascript:, data:, file: … are dropped
        const r = resolve(ch.path, h);
        const target = book.anchorFor(r.path, r.hash);
        if (target) el.setAttribute('href', '#' + target);
        const text = el.textContent.trim();
        // Footnote markers are links; reading "twelve" mid-sentence is noise.
        if (target && (isNoteType(el) || (NOTE_MARK.test(text) &&
            (/^[\[(]/.test(text) || el.closest('sup') || el.querySelector('sup'))))) {
          el.setAttribute('data-kl-skip', '');
        }
      }
    } else if (href != null && isSvg) {
      if (href.startsWith('#')) el.setAttribute('href', '#' + idFor(href.slice(1)));
      else if (tag === 'image' || tag === 'feimage') images.push([el, 'href', href]);
    } else if (tag === 'img' && src != null) images.push([el, 'src', src]);

    // what is read aloud
    const kind = (el.getAttribute('epub:type') || '') + ' ' + (el.getAttribute('role') || '');
    if (/(^|\s)(pagebreak|doc-pagebreak)(\s|$)/.test(kind)) {
      el.setAttribute('data-kl-skip', '');
      el.setAttribute('data-kl-pagebreak', '');       // the print edition's page number: not shown either
    } else if (tag === 'rt' || tag === 'rp' || tag === 'svg' || tag === 'math') {
      el.setAttribute('data-kl-skip', '');
    }
    if (isHtml && (tag === 'header' || tag === 'footer')) renameEl(el, 'div');    // chapter titles live in <header>
    else if (isHtml && tag === 'aside' && !NOTE_BODY.test(kind)) renameEl(el, 'div');  // a sidebar, not a footnote
  }
  // content.js checks only a text node's own parent for display:none, so text deeper
  // inside something hidden is marked to be skipped as well.
  for (const el of body.querySelectorAll('[hidden]')) el.setAttribute('data-kl-skip', '');
  // Soft hyphens are for line breaking and would end up in the spoken text.
  const tw = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let t = tw.nextNode(); t; t = tw.nextNode()) {
    if (t.nodeValue.includes('\xad')) t.nodeValue = t.nodeValue.replace(/\xad/g, '');
  }
  return images.map(([el, attr, ref]) => {
    const h = ref.trim();
    if (/^data:image\//i.test(h)) { el.setAttribute(attr, h); return null; }
    if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null;   // nothing is fetched from the web
    return { el, attr, path: resolve(ch.path, h).path };
  }).filter(Boolean);
}

/* ---------- reading hints for content.js ---------- */
// content.js joins the page's text nodes with a space and ends a sentence only at
// . ! or ?. A book's markup says more than that: a drop cap ("I" + "t was") or an
// ordinal ("1" + "st") must not gain a space, and a heading, paragraph, list item,
// verse line (<br>) or table cell ends what is being said even with no full stop.
// Each such text node is wrapped in a span carrying the same hints pdfviewer.js uses:
//   data-kl-join="0"   glue to the next text, no space
//   data-kl-join="br"  break the sentence after this text
const BLOCKS = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'br', 'caption', 'dd',
  'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']);
// mirrors what content.js leaves out
const UNREAD = new Set(['script', 'style', 'noscript', 'nav', 'header', 'footer', 'aside', 'form',
  'button', 'select', 'textarea', 'code', 'pre', 'svg', 'math']);

function annotateJoins(root) {
  let prev = null;            // the last text node that will be read
  let gap = 0;                // between it and the next: 0 nothing, 1 a space, 2 a break
  const mark = (node, v) => {
    const s = document.createElement('span');
    s.dataset.klJoin = v;
    node.replaceWith(s);
    s.append(node);
  };
  const visit = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node.nodeValue;
      if (!t.trim()) { if (t) gap = Math.max(gap, 1); return; }
      if (prev) {
        if (gap === 2) mark(prev, 'br');
        // (punctuation after a skipped footnote marker still sits against its word)
        else if (!/\s$/.test(prev.nodeValue) && !/^\s/.test(t) &&
                 (gap === 0 || /^[.,;:!?…)\]”’»]/.test(t))) mark(prev, '0');
      }
      prev = node; gap = 0;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.localName.toLowerCase();
    const block = BLOCKS.has(tag);
    if (UNREAD.has(tag) || node.hidden || node.hasAttribute('data-kl-skip')) {
      gap = Math.max(gap, block ? 2 : 1);           // a skipped footnote marker still separates words
      return;
    }
    if (block) gap = 2;
    for (let c = node.firstChild; c;) { const next = c.nextSibling; visit(c); c = next; }
    if (block) gap = 2;
  };
  visit(root);
  if (prev) mark(prev, 'br');
}

/* ---------- opening a book ---------- */
function reset() {
  window.__chickadeeReader?.handle('STOP');
  ready = false;
  for (const u of blobUrls) URL.revokeObjectURL(u);
  blobUrls = [];
  toc = [];
  bookKey = null;
  $('kl-book').replaceChildren();
  $('kl-toc').hidden = true;
  $('kl-pick').hidden = true;
}

async function open(file) {
  const me = ++opening;
  const stale = () => me !== opening;
  reset();
  $('kl-name').textContent = file.name;
  document.title = file.name + ' — Chickadee';
  status('Opening…');

  let zip;
  try { zip = openZip(await file.arrayBuffer()); }
  catch (e) { return fail('This file isn’t an EPUB (' + (e.message || e) + ').'); }
  const text = async (path) => { const b = await zip.bytes(path); return b ? decodeText(b) : null; };

  try {
    const container = parseXml((await text('META-INF/container.xml')) || '');
    const opfPath = container && byTag(container, 'rootfile')
      .find((r) => (r.getAttribute('media-type') || 'application/oebps-package+xml') === 'application/oebps-package+xml')
      ?.getAttribute('full-path');
    const opf = opfPath && parseXml((await text(opfPath)) || '');
    if (!opf) return fail('This file isn’t a readable EPUB: its package document is missing or damaged.');

    // metadata
    const DC = 'http://purl.org/dc/elements/1.1/';
    const meta = (n) => (opf.getElementsByTagNameNS(DC, n)[0]?.textContent || '').replace(/\s+/g, ' ').trim();
    const title = meta('title') || file.name.replace(/\.epub$/i, '');
    const author = meta('creator');
    $('kl-name').textContent = author ? title + ' — ' + author : title;
    document.title = title + ' — Chickadee';

    // manifest and spine
    const manifest = new Map();
    for (const it of byTag(opf, 'item')) {
      const href = it.getAttribute('href');
      if (!href) continue;
      manifest.set(it.getAttribute('id'), {
        path: resolve(opfPath, href).path,
        type: (it.getAttribute('media-type') || '').toLowerCase(),
        props: it.getAttribute('properties') || ''
      });
    }
    const spineEl = byTag(opf, 'spine')[0];
    const chapters = [];
    for (const ref of spineEl ? kids(spineEl, 'itemref') : []) {
      const it = manifest.get(ref.getAttribute('idref'));
      if (!it || !/^(application\/xhtml\+xml|text\/html|image\/svg\+xml)$/.test(it.type)) continue;
      chapters.push({ index: chapters.length, path: it.path, type: it.type, linear: ref.getAttribute('linear') !== 'no' });
    }
    if (!chapters.length) return fail('This EPUB has no chapters to show.');

    // DRM: Adobe / Apple / Kobo encrypt the chapters themselves. Font obfuscation is harmless.
    const enc = await text('META-INF/encryption.xml');
    if (enc) {
      const doc = parseXml(enc);
      const paths = new Set(chapters.map((c) => c.path));
      const locked = doc && byTag(doc, 'EncryptedData').some((ed) => {
        const alg = byTag(ed, 'EncryptionMethod')[0]?.getAttribute('Algorithm') || '';
        const uri = byTag(ed, 'CipherReference')[0]?.getAttribute('URI') || '';
        return !/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(alg) && paths.has(resolve('', uri).path);
      });
      if (locked) return fail('This book is DRM-protected, so its text can’t be read. Chickadee can open DRM-free EPUBs only.');
    }

    // where each chapter, and each id inside it, lands on this page
    const spineIndex = new Map(), spineLower = new Map();
    for (const c of chapters) { spineIndex.set(c.path, c.index); spineLower.set(c.path.toLowerCase(), c.index); }
    const book = {
      anchorFor(path, hash) {
        const i = spineIndex.get(path) ?? spineLower.get(path.toLowerCase());
        if (i === undefined) return null;
        return hash ? 'kl' + i + '-' + hash : 'kl-ch-' + i;
      }
    };

    const images = new Map();
    const imageUrl = (path) => {
      if (!images.has(path)) {
        images.set(path, zip.bytes(path).then((b) => {
          if (!b) return null;
          const type = [...manifest.values()].find((it) => it.path === path)?.type ||
            EXT_TYPES[(path.split('.').pop() || '').toLowerCase()] || '';
          const url = URL.createObjectURL(new Blob([b], { type }));
          blobUrls.push(url);
          return url;
        }).catch(() => null));
      }
      return images.get(path);
    };

    const view = $('kl-book');
    let shown = 0;
    for (const ch of chapters) {
      if (stale()) return;
      status('Preparing chapter ' + (ch.index + 1) + ' of ' + chapters.length + '…');
      let doc;
      try {
        const raw = await zip.bytes(ch.path);
        if (!raw) continue;
        doc = parseChapter(decodeText(raw), ch.type);
      } catch (e) { continue; }     // one damaged chapter shouldn't stop the rest
      const src = ch.type === 'image/svg+xml' ? doc.documentElement : (doc.body || byTag(doc, 'body')[0] || doc.documentElement);
      if (!src) continue;
      const section = document.createElement('section');
      section.className = 'kl-chapter';
      section.id = 'kl-ch-' + ch.index;
      // Spine items marked linear="no" (pop-up notes, some covers) are shown where
      // they are, but reading goes straight past them.
      if (!ch.linear) section.setAttribute('data-kl-skip', '');
      if (ch.type === 'image/svg+xml') section.append(document.importNode(src, true));
      else section.append(...[...document.importNode(src, true).childNodes]);
      const jobs = prepareChapter(section, ch, book);
      await Promise.all(jobs.map(async ({ el, attr, path }) => {
        const url = await imageUrl(path);
        if (url) el.setAttribute(attr, url);
      }));
      if (stale()) return;
      annotateJoins(section);
      view.append(section);
      if (section.textContent.trim() || section.querySelector('img,svg')) shown++;
    }
    if (!shown) return fail('Nothing in this EPUB could be shown.');

    // Contents menu
    toc = (await readToc(zip, manifest, spineEl?.getAttribute('toc'))).map((t) => {
      let target = book.anchorFor(t.path, t.hash);
      if (target && !document.getElementById(target)) target = book.anchorFor(t.path, '');
      return { label: t.label, depth: t.depth, target };
    }).filter((t) => t.target && document.getElementById(t.target));
    buildTocMenu();

    // Pick up where the reader left off, once the pictures above it have a size.
    bookKey = [title, author, file.size].join('\x01');
    await Promise.race([
      Promise.all([...view.querySelectorAll('img')].map((i) => i.decode().catch(() => {}))),
      new Promise((r) => setTimeout(r, 2500))
    ]);
    if (stale()) return;
    const resumed = await restorePosition();
    status(chapters.length + (chapters.length === 1 ? ' chapter' : ' chapters') + (resumed ? ' · back where you left off' : ''));
    ready = true;
    flush();
  } catch (e) {
    if (!stale()) fail('Could not open this EPUB: ' + (e.message || e));
  }
}

/* ---------- contents menu ---------- */
function buildTocMenu() {
  const sel = $('kl-toc');
  const head = document.createElement('option');
  head.value = ''; head.textContent = 'Contents'; head.disabled = true;
  sel.replaceChildren(head, ...toc.map((t, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = '\u{2003}'.repeat(Math.min(t.depth, 4)) + t.label;
    return o;
  }));
  sel.value = '';
  sel.hidden = !toc.length;
  syncToc();
}
$('kl-toc').onchange = (e) => {
  const t = toc[+e.target.value];
  document.getElementById(t?.target)?.scrollIntoView({ block: 'start' });
};
// The menu shows the chapter at the top of the window. (A jump leaves the target
// 64px down, under the toolbar's scroll margin, so the line sits below that.)
function syncToc() {
  if (!toc.length) return;
  const line = $('kl-top').getBoundingClientRect().bottom + 32;
  let cur = -1;
  toc.forEach((t, i) => {
    const el = document.getElementById(t.target);
    if (el && el.getBoundingClientRect().top <= line) cur = i;
  });
  $('kl-toc').value = cur >= 0 ? String(cur) : '';
}

/* ---------- remembering the place ---------- */
// Stored as a chapter and the paragraph at the top of the window, which survives a
// different window size. Kept for the 50 most recently read books.
const POS_KEY = 'epubPositions';
const BLOCK_SEL = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,dt,dd,figcaption,td,th,pre,img,svg';
function currentPosition() {
  const line = $('kl-top').getBoundingClientRect().bottom + 4;
  const sec = [...$('kl-book').children].find((s) => s.getBoundingClientRect().bottom > line);
  if (!sec) return null;
  const b = [...sec.querySelectorAll(BLOCK_SEL)].findIndex((el) => el.getBoundingClientRect().bottom > line);
  return { c: sec.id, b: Math.max(0, b) };
}
async function restorePosition() {
  if (!bookKey) return false;
  const all = (await chrome.storage.local.get(POS_KEY))[POS_KEY] || {};
  const pos = all[bookKey];
  const sec = pos && document.getElementById(pos.c);
  if (!sec) return false;
  (sec.querySelectorAll(BLOCK_SEL)[pos.b] || sec).scrollIntoView({ block: 'start' });
  return pos.c !== 'kl-ch-0' || pos.b > 0;
}
let saveTimer = 0;
function savePosition() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const key = bookKey, pos = ready && key && currentPosition();
    if (!pos) return;
    const all = (await chrome.storage.local.get(POS_KEY))[POS_KEY] || {};
    all[key] = { ...pos, t: Date.now() };
    const keep = Object.entries(all).sort((a, b) => b[1].t - a[1].t).slice(0, 50);
    chrome.storage.local.set({ [POS_KEY]: Object.fromEntries(keep) });
  }, 600);
}
let raf = 0;
addEventListener('scroll', () => {
  if (!raf) raf = requestAnimationFrame(() => { raf = 0; syncToc(); });
  savePosition();
}, { passive: true });

/* ---------- wiring ---------- */
$('kl-read').onclick = () => command('READ');

const isEpub = (f) => f && (f.type === 'application/epub+zip' || /\.epub$/i.test(f.name));
$('kl-file').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';          // so picking the same file again still fires
  if (f) open(f);
};
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('kl-drag'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('kl-drag'); });
addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('kl-drag');
  const files = [...(e.dataTransfer?.files || [])];
  const f = files.find(isEpub);
  if (f) open(f);
  else if (files.length) status(/\.pdf$/i.test(files[0].name)
    ? 'That’s a PDF. Open it with “Open a PDF” in the Chickadee menu.'
    : 'That isn’t an EPUB file.', true);
});

// This page is an extension page in its own tab. The background script can't inject
// into it, so it messages us directly (or broadcasts with our tab id).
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
