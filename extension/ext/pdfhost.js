// Injected (on demand, like content.js) into a tab that shows a PDF in Chrome's
// built-in viewer. That viewer is closed to extensions, so we replace it with
// Chickadee's own PDF page (pdf.html) in a full-tab iframe. The address bar keeps
// the PDF's URL; reloading the tab brings Chrome's viewer back.
(() => {
  if (window.__chickadeePdfHost) return;
  window.__chickadeePdfHost = true;

  const src = location.href;
  const title = document.title;
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('pdf.html');
  frame.allow = 'autoplay; clipboard-write';
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;margin:0;background:#e7e4de;';
  for (const el of [document.documentElement, document.body]) {
    el.style.cssText = 'margin:0;padding:0;height:100%;overflow:hidden;background:#e7e4de;';
  }
  document.body.replaceChildren(frame);   // drops the <embed>, and Chrome's viewer with it

  let viewerUp = false;
  const queue = [];
  const post = (msg, transfer) => frame.contentWindow?.postMessage(msg, '*', transfer || []);

  window.addEventListener('message', async (ev) => {
    if (ev.source !== frame.contentWindow || ev.data?.type !== 'KLPDF_HELLO') return;
    // Same-origin fetch from the tab, so cookies apply and the HTTP cache usually
    // answers it. file:// can't be fetched here; the viewer retries those itself.
    try {
      const res = await fetch(src, { credentials: 'include' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.arrayBuffer();
      post({ type: 'KLPDF_DATA', data, url: src, title }, [data]);
    } catch (e) {
      post({ type: 'KLPDF_DATA', url: src, title, error: String(e.message || e) });
    }
    viewerUp = true;
    for (const m of queue.splice(0)) post(m);
  });

  // Commands from background.js (toolbar popup, Alt+R / Alt+P, context menu).
  chrome.runtime.onMessage.addListener((req, _s, respond) => {
    if (req.action === 'PING') { respond({ ok: true, pdf: true }); return; }
    const m = { type: 'KLPDF_CMD', action: req.action };
    if (viewerUp) post(m); else queue.push(m);
    respond({ ok: true });
  });
})();
