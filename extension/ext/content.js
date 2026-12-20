// Highlights the REAL page text as it is read. No reader panel, no copy of the
// article — we build Ranges over the live DOM and paint them with the CSS Custom
// Highlight API, which never mutates the document (so page layout and the site's
// own JavaScript are untouched).
(() => {
  if (window.__kokoroLocal) return;
  window.__kokoroLocal = true;

  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','NAV','HEADER','FOOTER','ASIDE',
                        'FORM','BUTTON','SELECT','TEXTAREA','CODE','PRE','SVG']);
  const HL_SENT = 'kokoro-sentence';
  const HL_WORD = 'kokoro-word';
  // Running inside Chickadee's own PDF page (pdf.html) rather than on a website.
  const PDF_MODE = document.documentElement.dataset.chickadeePdf === '1';
  // Running inside Chickadee's own EPUB page (epub.html): one long page of chapters.
  const EPUB_MODE = document.documentElement.dataset.chickadeeEpub === '1';
  // Both pages mark up their text with reading hints (data-kl-skip, data-kl-join).
  const HINTS = PDF_MODE || EPUB_MODE;
  let sentences = [];      // [{ text, range, block }]
  let frame = null, bar = null, playing = false, curIdx = -1;
  // Settings for the engine. Phonon has voices of its own, so its pick is stored apart
  // (phononVoice) and trying it never replaces the Kokoro/Paradee voice.
  function withConfig(fn) {
    chrome.storage.sync.get({ voice: 'af_heart', phononVoice: 'Everly', speed: 1, engine: 'auto', pause: 'natural' }, (cfg) =>
      fn({ ...cfg, voice: cfg.engine === 'phonon' ? cfg.phononVoice : cfg.voice }));
  }

  /* ---------- collect sentences as live-DOM ranges ---------- */
  function pickRoot() {
    // Chickadee's PDF and EPUB pages name their document's container, so neither the
    // toolbar's text (a one-page PDF) nor a chapter's own <article> can win.
    if (HINTS) { const r = document.querySelector('[data-chickadee-root]'); if (r) return r; }
    const cands = [document.querySelector('article'), document.querySelector('main'),
                   document.querySelector('[role="main"]'), document.body].filter(Boolean);
    let best = document.body, bestLen = 0;
    for (const c of cands) {
      const len = (c.innerText || '').trim().length;
      // prefer a tighter container, but only if it still holds most of the text
      if (len > bestLen * 1.05) { best = c; bestLen = len; }
    }
    return best;
  }
  function visible(el) {
    if (!el) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  }
  function collect() {
    const root = pickRoot();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        for (let p = n.parentElement; p && p !== root.parentElement; p = p.parentElement) {
          if (SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          if (p.id && String(p.id).startsWith('kokoro-')) return NodeFilter.FILTER_REJECT;
          if (HINTS && p.hasAttribute('data-kl-skip')) return NodeFilter.FILTER_REJECT;
        }
        if (!visible(n.parentElement)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    // Flatten every text node into one string, remembering where each node starts,
    // so a sentence that spans <em>/<a> boundaries still becomes one Range.
    // PDF/EPUB hints (set by pdfviewer.js and epubviewer.js; never read on web pages):
    //   join="0" glue to the next run, join="hy" drop a line-end hyphen and glue,
    //   join="br" end the sentence here (paragraph or heading), "\n" marks it in `full`.
    const segs = [];
    let full = '';
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      let t = n.nodeValue.replace(/\s+/g, ' ');
      if (!t.trim()) continue;
      const join = HINTS ? n.parentElement.dataset.klJoin : undefined;
      if (join === 'hy') t = t.replace(/[-­]\s*$/, '');
      segs.push({ node: n, start: full.length, len: t.length });
      full += t;
      if (join === 'br') full += '\n', segs[segs.length - 1].pad = 1;
      else if (join !== '0' && join !== 'hy' && !/\s$/.test(t)) full += ' ', segs[segs.length - 1].pad = 1;
    }
    const locate = (off) => {
      let lo = 0, hi = segs.length - 1, s = segs[0];
      while (lo <= hi) {
        const mid = (lo + hi) >> 1, g = segs[mid];
        if (off < g.start) hi = mid - 1;
        else if (off >= g.start + g.len) { lo = mid + 1; s = g; }
        else return { node: g.node, offset: off - g.start };
      }
      return { node: s.node, offset: Math.min(s.len, Math.max(0, off - s.start)) };
    };

    const ABBR = /\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|al|Inc|Ltd|Co|Fig|No|pp)\.$/i;
    // French and Spanish titles (M. Dupont, Mme, Sra., Ud.), capitalised only
    const TITLE = /\b(M|Mme|Mlle|Sra|Srta|Dra|Ud|Uds)\.$/;
    // An initial, as in "J. R. R. Tolkien" or Hindi "सी. पी.": one letter (with its vowel sign) and a full stop
    const INITIAL = /(^|[\s(])\p{L}\p{M}*\.$/u;
    const out = [];
    let start = 0;
    const push = (from, to) => {
      // (a "\n" hint becomes a space: same length, so word offsets stay true)
      const text = full.slice(from, to).replace(/\n/g, ' ').trim();
      if (text.length < 2) return;
      const base = from + (full.slice(from, to).match(/^\s*/) || [''])[0].length;
      const a = locate(base);
      const b = locate(Math.max(from, to - 1));
      const r = document.createRange();
      try {
        r.setStart(a.node, Math.min(a.offset, a.node.nodeValue.length));
        r.setEnd(b.node, Math.min(b.offset + 1, b.node.nodeValue.length));
      } catch (e) { return; }
      // wordRange(from, to): a Range over characters from..to of this sentence's text
      out.push({ text, range: r, wordRange: (f, t) => {
        const x = locate(base + f), y = locate(base + t - 1), w = document.createRange();
        w.setStart(x.node, Math.min(x.offset, x.node.nodeValue.length));
        w.setEnd(y.node, Math.min(y.offset + 1, y.node.nodeValue.length));
        return w;
      } });
    };
    // Kokoro's context is ~510 tokens, and the engine is sent at most MAX chars per
    // sentence. Anything longer is split into several utterances (at a clause break,
    // else a space) instead of being cut off — the cut-off text was never read.
    const MAX = 380;
    const pushChunked = (from, to) => {
      while (to - from > MAX) {
        const w = full.slice(from, from + MAX);
        let cut = Math.max(w.lastIndexOf(', '), w.lastIndexOf('; '), w.lastIndexOf(': '), w.lastIndexOf(' — '));
        if (cut < MAX * 0.4) cut = w.lastIndexOf(' ');
        if (cut < MAX * 0.4) cut = MAX - 1;
        push(from, from + cut + 1);
        from += cut + 1;
      }
      push(from, to);
    };
    // A sentence ends at . ! ? (with up to two closing quotes or brackets, which may be
    // typographic and stack, as in books: .’”) before a space, at a line break the page
    // marks as one, or at Hindi's danda "।" / "॥", which pages often write with no space
    // after. Spanish "¿ ¡" open a sentence, so they need nothing here.
    const re = /[.!?]["'”’»)\]]{0,2}(\s|$)|[।॥]["'’”»)\]]?\s*|\n/g;
    let m;
    while ((m = re.exec(full))) {
      const end = m.index + m[0].length;
      if (m[0] !== '\n') {
        const upto = full.slice(start, m.index + 1);
        if (ABBR.test(upto) || TITLE.test(upto) || INITIAL.test(upto)) continue;
      }
      if (end - start > 3) { pushChunked(start, end); start = end; }
    }
    if (full.length - start > 3) pushChunked(start, full.length);
    return out;
  }

  /* ---------- painting ---------- */
  // Pick highlight colours from the PAGE's own background, not the user's OS theme.
  // prefers-color-scheme is the wrong signal: a dark site in light mode got the light
  // highlight, and since ::highlight() only overrode background-color the page's light
  // text stayed light — pale blue block, cream text, unreadable.
  // We always set BOTH background and colour so contrast can't depend on the page.
  function pageLuminance() {
    const seen = [document.body, document.documentElement];
    for (const el of seen) {
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor || '';
      const m = bg.match(/rgba?\(([^)]+)\)/);
      if (!m) continue;
      const parts = m[1].split(',').map(x => parseFloat(x));
      const [r, g, b] = parts;
      const alpha = parts.length > 3 ? parts[3] : 1;
      if (alpha === 0) continue;                 // transparent: keep looking
      // relative luminance, sRGB weights
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
    return 1;                                     // nothing set: assume a white page
  }
  function ensureStyle() {
    const dark = pageLuminance() < 0.5;
    // Blue rather than the brand teal/green: this sits on other people's pages for
    // long stretches, and blue is the universal "selected text" convention, so it
    // reads as active without looking like a diff or a brand overlay.
    // Contrast: 12.2:1 light, 6.5:1 dark — both well past WCAG AA.
    const bg = dark ? '#2f5f9e' : '#cfe4ff';
    const fg = dark ? '#ffffff' : '#0b2340';
    // The word being spoken, a deeper shade of the same blue.
    const wordBg = dark ? '#0f3a73' : '#94c4ff';
    const prev = document.getElementById('kokoro-hl-style');
    if (prev && prev.dataset.dark === String(dark)) return;
    if (prev) prev.remove();
    const st = document.createElement('style');
    st.id = 'kokoro-hl-style';
    st.dataset.dark = String(dark);
    // On a PDF the text layer is invisible glyphs over the rendered page, so the
    // highlight must be see-through and must not colour that text in.
    st.textContent = PDF_MODE
      ? `::highlight(${HL_SENT}) { background-color: rgba(255, 196, 0, .38); color: transparent; }\n` +
        `::highlight(${HL_WORD}) { background-color: rgba(255, 140, 0, .45); color: transparent; }`
      : `::highlight(${HL_SENT}) { background-color: ${bg}; color: ${fg}; }\n` +
        `::highlight(${HL_WORD}) { background-color: ${wordBg}; color: ${fg}; }`;
    document.documentElement.appendChild(st);
  }
  function paint(i) {
    if (!window.CSS || !CSS.highlights) return;
    const s = sentences[i];
    if (!s) return;
    CSS.highlights.set(HL_SENT, new Highlight(s.range));
    CSS.highlights.delete(HL_WORD);
    const rect = s.range.getBoundingClientRect();
    if (rect.height && (rect.top < 60 || rect.bottom > innerHeight - 60)) {
      const y = scrollY + rect.top - innerHeight / 2 + rect.height / 2;
      scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    }
  }
  function paintWord(i, from, to) {
    if (!window.CSS || !CSS.highlights) return;
    const s = sentences[i];
    if (!s || i !== curIdx || from < 0) { CSS.highlights.delete(HL_WORD); return; }
    let r;
    try { r = s.wordRange(from, to); } catch (e) { return; }
    const h = new Highlight(r);
    h.priority = 1;   // drawn over the sentence
    CSS.highlights.set(HL_WORD, h);
  }
  function clearPaint() { if (window.CSS && CSS.highlights) { CSS.highlights.delete(HL_SENT); CSS.highlights.delete(HL_WORD); } }

  /* ---------- floating control bar ---------- */
  function mkBtn(label, title, fn) {
    const b = document.createElement('button');
    b.textContent = label; b.title = title;
    b.style.cssText = 'all:unset;cursor:pointer;padding:5px 9px;border-radius:999px;color:#fff;line-height:1;font-size:14px;';
    b.onmouseenter = () => b.style.background = 'rgba(255,255,255,.16)';
    b.onmouseleave = () => b.style.background = 'transparent';
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    return b;
  }
  function makeBar() {
    if (bar) return bar;
    bar = document.createElement('div');
    bar.id = 'kokoro-bar';
    bar.style.cssText = 'position:fixed;bottom:22px;left:50%;transform:translateX(-50%);' +
      'z-index:2147483647;display:flex;align-items:center;gap:2px;padding:7px 10px;' +
      'border-radius:999px;background:#1c1c1e;color:#fff;box-shadow:0 6px 22px rgba(0,0,0,.35);' +
      'font:13px -apple-system,system-ui,sans-serif;';
    const status = document.createElement('span');
    status.id = 'kokoro-status';
    // Only surfaces the first-run model download and hard errors. Stays hidden
    // during normal playback so the bar is just: prev, play/pause, next, speed, stop.
    status.style.cssText = 'padding:0 8px;color:#aaa;font-size:12px;white-space:nowrap;display:none;';
    const playBtn = mkBtn('❚❚', 'Play / pause', () => send({ type: 'KL_TOGGLE' }));
    playBtn.id = 'kokoro-play';
    const speedBtn = mkBtn('1.00x', 'Speed', toggleSpeedPanel);
    speedBtn.id = 'kokoro-speed';
    // a fixed width, so the bar (and the panel under the pointer) holds still as the number changes
    speedBtn.style.cssText += 'font-size:12px;min-width:34px;padding:5px 4px;text-align:center;font-variant-numeric:tabular-nums;';
    const grip = document.createElement('span');
    grip.title = 'Drag to move';
    grip.textContent = '⠿';
    grip.style.cssText = 'cursor:grab;color:#777;font-size:13px;padding:0 4px 0 2px;user-select:none;';
    bar.append(
      grip,
      mkBtn('‹', 'Previous sentence (←)', () => send({ type: 'KL_PREV' })),
      playBtn,
      mkBtn('›', 'Next sentence (→)', () => send({ type: 'KL_NEXT' })),
      speedBtn, status,
      mkBtn('✕', 'Stop', stop)
    );
    document.body.appendChild(bar);
    makeDraggable(bar);
    return bar;
  }
  // The bar can be dragged anywhere by its grip or its background (not the
  // controls). It starts bottom-centre; once moved it is pinned by left/top and
  // the spot is remembered per device, clamped to the viewport on restore.
  function placeBar(x, y) {
    const w = bar.offsetWidth, h = bar.offsetHeight;
    x = Math.min(Math.max(0, x), Math.max(0, innerWidth - w));
    y = Math.min(Math.max(0, y), Math.max(0, innerHeight - h));
    bar.style.transform = 'none'; bar.style.bottom = 'auto';
    bar.style.left = x + 'px'; bar.style.top = y + 'px';
    placeSpeedPanel();
  }
  function makeDraggable(el) {
    chrome.storage.local.get({ barPos: null }, ({ barPos }) => {
      if (barPos && bar === el) placeBar(barPos.x, barPos.y);
    });
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button,#kokoro-speed-panel')) return;
      const r = el.getBoundingClientRect();
      drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, moved: false };
      el.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;   // a click, not a drag
      drag.moved = true;
      el.style.cursor = 'grabbing';
      placeBar(drag.ox + dx, drag.oy + dy);
    });
    const end = (e) => {
      if (!drag) return;
      if (drag.moved) {
        const r = el.getBoundingClientRect();
        chrome.storage.local.set({ barPos: { x: r.left, y: r.top } });
      }
      drag = null; el.style.cursor = '';
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  function keepInView() {
    if (bar && bar.style.top && bar.style.top !== 'auto')
      placeBar(parseFloat(bar.style.left), parseFloat(bar.style.top));
  }
  addEventListener('resize', keepInView);
  function setStatus(t) {
    const e = document.getElementById('kokoro-status');
    if (!e) return;
    e.textContent = t || '';
    e.style.display = t ? '' : 'none';
    keepInView();                        // the text can widen a bar parked near an edge
  }
  function setPlay(p) { playing = p; const e = document.getElementById('kokoro-play'); if (e) e.textContent = p ? '❚❚' : '▶'; }

  /* ---------- speed ---------- */
  // The bar's speed button opens a small panel: a slider to get close, and buttons to
  // fine-tune in tenths and hundredths. It is the same stored number as the popup's, so
  // a speed found while listening is also the one the next reading starts with.
  const SPEED_MIN = 0.5, SPEED_MAX = 3;         // the same range as the popup
  let speed = 1, speedTimer = 0;
  function showSpeed(v) {
    speed = v;
    const btn = document.getElementById('kokoro-speed');
    if (btn) btn.textContent = v.toFixed(2) + 'x';
    const slider = document.querySelector('#kokoro-speed-panel input');
    if (slider) slider.value = String(v);
  }
  function pickSpeed(v) {
    showSpeed(Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(v * 100) / 100)));
    send({ type: 'KL_SPEED', speed });
    // Heard at once, stored when the clicking or dragging settles: sync storage allows
    // only so many writes a minute.
    clearTimeout(speedTimer);
    speedTimer = setTimeout(storeSpeed, 250);
  }
  function storeSpeed() {
    if (!speedTimer) return;
    clearTimeout(speedTimer); speedTimer = 0;
    chrome.storage.sync.set({ speed });
  }
  addEventListener('pagehide', storeSpeed);
  function toggleSpeedPanel() {
    const open = document.getElementById('kokoro-speed-panel');
    if (open) { open.remove(); return; }
    const panel = document.createElement('div');
    panel.id = 'kokoro-speed-panel';
    panel.style.cssText = 'position:absolute;left:0;right:0;box-sizing:border-box;padding:12px 10px 6px;' +
      'border-radius:16px;background:#1c1c1e;box-shadow:0 6px 22px rgba(0,0,0,.35);cursor:default;';
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = String(SPEED_MIN); slider.max = String(SPEED_MAX); slider.step = '0.01';
    slider.setAttribute('aria-label', 'Speed');
    slider.style.cssText = 'all:revert;display:block;box-sizing:border-box;width:100%;margin:0 0 6px;' +
      'color-scheme:dark;accent-color:#fff;cursor:pointer;';
    slider.oninput = () => pickSpeed(parseFloat(slider.value));
    slider.onpointerup = () => slider.blur();      // so the arrow keys go back to sentences
    const steps = document.createElement('div');
    steps.style.cssText = 'display:flex;';
    for (const [t, by] of [['−0.1', -0.1], ['−0.01', -0.01], ['+0.01', 0.01], ['+0.1', 0.1]]) {
      const b = mkBtn(t, by < 0 ? 'Slower' : 'Faster', () => pickSpeed(speed + by));
      b.style.cssText += 'flex:1;padding:6px 0;text-align:center;font-size:12px;';
      steps.append(b);
    }
    panel.append(slider, steps);
    bar.append(panel);
    showSpeed(speed);
    placeSpeedPanel();
  }
  // Above the bar, or below it when the bar has been dragged to the top of the window.
  function placeSpeedPanel() {
    const panel = document.getElementById('kokoro-speed-panel');
    if (!panel) return;
    const above = bar.getBoundingClientRect().top >= panel.offsetHeight + 8;
    panel.style.bottom = above ? 'calc(100% + 8px)' : 'auto';
    panel.style.top = above ? 'auto' : 'calc(100% + 8px)';
  }

  /* ---------- geometry: map a screen point to a sentence ---------- */
  // Rectangles, not text offsets. caretRangeFromPoint + Range.comparePoint drifted
  // (two points on one line resolved to different sentences) because the flattened
  // text offsets don't line up with node boundaries. Boxes can't drift.
  let boxes = [];   // per sentence: [{l,t,r,b}] in document coordinates
  function cacheBoxes() {
    boxes = sentences.map(s => {
      const out = [];
      for (const r of s.range.getClientRects()) {
        if (!r.width || !r.height) continue;
        out.push({ l: r.left + scrollX, t: r.top + scrollY, r: r.right + scrollX, b: r.bottom + scrollY });
      }
      return out;
    });
  }
  // Takes DOCUMENT coordinates, not viewport. The right-click may be resolved
  // much later (first run waits on a ~310MB model download) and by then the page
  // has auto-scrolled to follow playback, so viewport coords would be stale.
  function sentenceAtPoint(x, y) {
    for (let i = 0; i < boxes.length; i++)
      for (const bx of boxes[i])
        if (x >= bx.l && x <= bx.r && y >= bx.t && y <= bx.b) return i;
    return -1;
  }

  /* ---------- right-click "read from here" ---------- */
  // The context menu API gives no coordinates, so remember where the last
  // right-click landed and resolve it to a sentence when the item is chosen.
  let lastPoint = null;
  document.addEventListener('contextmenu', (e) => {
    lastPoint = { x: e.clientX + scrollX, y: e.clientY + scrollY };   // document coords
  }, true);

  // The reader is injected on demand (activeTab), so on a page it has never run on
  // the right-click that opened the menu happened before this listener existed and
  // the point is unknown. Work it out from what the right-click left behind:
  //  1. a selection: one the user made, or the word under the pointer, which a
  //     right-click selects on a Mac;
  //  2. the element still under the pointer (:hover), its first sentence in view;
  //  3. otherwise the first sentence in view: the click was in the viewport, so
  //     this lands within a paragraph or two of it.
  function viewTop() {
    // (the EPUB page's toolbar stays pinned over the top of the window)
    const pinned = EPUB_MODE && document.getElementById('kl-top');
    return scrollY + 8 + (pinned ? pinned.getBoundingClientRect().bottom : 0);
  }
  const inView = (i, top = viewTop()) => boxes[i].some(bx => bx.b > top && bx.t < scrollY + innerHeight);
  function firstVisibleSentence(among = sentences.map((_, i) => i)) {
    const top = viewTop();
    for (const i of among) if (inView(i, top)) return i;
    return among.length ? among[0] : 0;
  }
  function sentenceFromPage() {
    const sel = getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const r = sel.getRangeAt(0);
      for (let i = 0; i < sentences.length; i++)
        try { if (sentences[i].range.isPointInRange(r.startContainer, r.startOffset)) return i; } catch (e) {}
      for (let i = 0; i < sentences.length; i++)
        try { if (sentences[i].range.intersectsNode(r.startContainer)) return i; } catch (e) {}
    }
    const hovered = [...document.querySelectorAll(':hover')].pop();
    if (hovered && hovered !== document.body && hovered !== document.documentElement) {
      const among = [];
      for (let i = 0; i < sentences.length; i++)
        try { if (sentences[i].range.intersectsNode(hovered)) among.push(i); } catch (e) {}
      if (among.length) return firstVisibleSentence(among);
    }
    return firstVisibleSentence();
  }
  function resolvePoint(pt) {
    const i = pt ? sentenceAtPoint(pt.x, pt.y) : -1;
    return i >= 0 ? i : sentenceFromPage();
  }
  function readFromPoint() {
    if (!sentences.length || !boxes.length) {      // reader not started yet
      const pending = lastPoint;
      // Start right there, rather than at the top and then jumping.
      start(() => resolvePoint(pending));
      return;
    }
    send({ type: 'KL_GOTO', i: resolvePoint(lastPoint) });
  }

  /* ---------- engine plumbing ---------- */
  function send(msg) { if (frame && frame.contentWindow) frame.contentWindow.postMessage(msg, '*'); }
  function stop() {
    send({ type: 'KL_STOP' });
    clearPaint();
    if (frame) { frame.remove(); frame = null; }
    if (bar) { bar.remove(); bar = null; }

    curIdx = -1;
  }
  // startAt: optional, gives the sentence to start from once the page is collected.
  let startIndex = 0;
  function start(startAt) {
    sentences = collect();
    if (!sentences.length) { alert('Chickadee: no readable text found on this page.'); return; }
    cacheBoxes();
    // A book is read from the page on screen, not from its title page.
    startIndex = startAt ? startAt() : EPUB_MODE ? firstVisibleSentence() : 0;
    addEventListener('resize', cacheBoxes, { passive: true });
    ensureStyle();
    makeBar();
    if (frame) {
      withConfig((cfg) => {
        if (!speedTimer) showSpeed(cfg.speed);   // (else it was just changed and is about to be stored)
        send({ type: 'KL_INIT', sentences: sentences.map(s => s.text.slice(0, 380)),
               voice: cfg.voice, speed, engine: cfg.engine, pause: cfg.pause, start: startIndex });
      });
      return;
    }
    frame = document.createElement('iframe');
    frame.id = 'kokoro-engine';
    frame.src = chrome.runtime.getURL('engine.html');
    frame.allow = 'autoplay';
    // hidden, but NOT display:none — a never-rendered frame won't initialise its
    // media pipeline, which leaves <audio> stuck at readyState 0.
    frame.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;bottom:0;left:0;border:0;';
    document.body.appendChild(frame);
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    switch (d.type) {
      case 'KL_READY':
        withConfig((cfg) => {
          if (!speedTimer) showSpeed(cfg.speed);
          send({ type: 'KL_INIT', sentences: sentences.map(s => s.text.slice(0, 380)),
                 voice: cfg.voice, speed, engine: cfg.engine, pause: cfg.pause, start: startIndex });
        });
        break;
      case 'KL_SENTENCE':
        curIdx = d.i; paint(d.i);
        // Audio is flowing: clear any leftover download progress. Errors never
        // reach here (they short-circuit before a sentence starts), so they persist.
        setStatus('');
        break;
      case 'KL_WORD': paintWord(d.i, d.from, d.to); break;
      case 'KL_STATUS': {
        // Show only the first-run download and real failures; ignore chatter.
        const t = d.text || '';
        setStatus(/^Downloading|failed|No readable/i.test(t) ? t : '');
        break;
      }
      case 'KL_PLAYING':  setPlay(d.playing); if (d.playing) setStatus(''); break;
      // Autoplay blocked (no user gesture). The bar's button already flips to ▶,
      // which says it better than any text would.
      case 'KL_BLOCKED':  setPlay(false); break;
      case 'KL_UNSUPPORTED': {
        // No WebGPU: nothing will ever play. Say why, and clear the UI so the
        // user isn't left staring at controls that cannot work.
        const s2 = document.getElementById('kokoro-status');
        if (s2) { s2.style.display = ''; s2.style.color = '#ffb4b4'; s2.textContent = d.reason; }
        setPlay(false);
        if (frame) { frame.remove(); frame = null; }
        setTimeout(() => { const b = document.getElementById('kokoro-bar'); if (b) b.remove(); bar = null; }, 9000);
        break;
      }
    }
  });

  // A model or voice picked in the popup while this page is being read applies
  // right away, from the current sentence; a new pause from the next one.
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'sync' || !frame) return;
    if (ch.pause) send({ type: 'KL_PAUSE', pause: ch.pause.newValue ?? 'natural' });
    // (a change still being made on this bar wins over one arriving from storage)
    if (ch.speed && !speedTimer) { showSpeed(ch.speed.newValue ?? 1); send({ type: 'KL_SPEED', speed }); }
    if (!(ch.engine || ch.voice || ch.phononVoice)) return;
    withConfig((cfg) => send({ type: 'KL_MODEL', engine: cfg.engine, voice: cfg.voice }));
  });

  // Keys while a page is being read. Left and right arrows go to the previous and next
  // sentence. Space, after a click on the bar, always plays or pauses: the button clicked
  // last still has the focus, and would otherwise be pressed again. Keys are left alone while
  // typing, on a slider or menu, and with a modifier (Alt+Left is the browser's Back).
  addEventListener('keydown', (e) => {
    if (!frame || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const at = e.composedPath()[0];
    if (at.isContentEditable || at.closest?.('input,textarea,select,[role="slider"],[role="textbox"]')) return;
    const type = e.key === 'ArrowLeft' ? 'KL_PREV' : e.key === 'ArrowRight' ? 'KL_NEXT'
      : e.key === ' ' && at.closest?.('#kokoro-bar') ? 'KL_TOGGLE' : null;
    if (!type) return;
    e.preventDefault(); e.stopPropagation();
    if (!e.repeat) send({ type });                 // held down: one sentence, not a run of them
  }, true);

  function handle(action) {
    if (action === 'READ') start();
    else if (action === 'READ_FROM_POINT') readFromPoint();
    else if (action === 'TOGGLE') send({ type: 'KL_TOGGLE' });
    else if (action === 'STOP') stop();
  }

  // In the PDF and EPUB pages, the viewer owns messaging (it must hold commands
  // until the document is laid out) and calls handle() itself.
  if (PDF_MODE || EPUB_MODE) { window.__chickadeeReader = { handle }; return; }

  chrome.runtime.onMessage.addListener((req, _s, respond) => {
    if (req.action === 'PING') { respond({ ok: true }); return; }
    if (['READ', 'READ_FROM_POINT', 'TOGGLE', 'STOP'].includes(req.action)) {
      handle(req.action); respond({ ok: true });
    }
  });
})();
