// The reader is never injected ahead of time. Every entry point here (toolbar,
// keyboard command, context menu) is a user gesture that grants activeTab for that
// tab, and that is the only page access the extension has.

// Chrome's built-in PDF viewer is closed to extensions: content.js injected there
// finds no text. So a PDF tab gets pdfhost.js instead, which swaps that viewer for
// Chickadee's own (pdf.html) and forwards these same messages to it.
async function isPdfTab(tabId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.contentType === 'application/pdf' ||
        !!document.querySelector('body > embed[type="application/pdf"], body > embed[type="application/x-google-chrome-pdf"]')
    });
    return r?.result === true;
  } catch (e) { return false; }
}

async function send(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); }
  catch (e) {
    // A pdf.html opened in its own tab (from the popup) is an extension page:
    // nothing can be injected there, but it listens for this broadcast.
    try {
      const r = await chrome.runtime.sendMessage({ to: 'viewer', tabId, ...msg });
      if (r?.ok) return r;
    } catch (_) { /* no viewer in that tab */ }
    // Reader not present on this page yet: inject it.
    const file = (await isPdfTab(tabId)) ? 'pdfhost.js' : 'content.js';
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
    return await chrome.tabs.sendMessage(tabId, msg);
  }
}
async function active() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}
chrome.action.onClicked.addListener(async (tab) => { if (tab?.id) await send(tab.id, { action: 'READ' }); });
chrome.commands.onCommand.addListener(async (cmd) => {
  const tab = await active();
  if (!tab?.id) return;
  if (cmd === 'read-article') await send(tab.id, { action: 'READ' });
  else if (cmd === 'toggle-play') await send(tab.id, { action: 'TOGGLE' });
});

// The popup's Read button comes through here so that it gets the same PDF handling.
chrome.runtime.onMessage.addListener((m, _sender, respond) => {
  if (m?.to !== 'background' || m.cmd !== 'READ_TAB' || !m.tabId) return;
  send(m.tabId, { action: 'READ' }).then(
    () => respond({ ok: true }),
    (e) => respond({ ok: false, error: String(e?.message || e) })
  );
  return true;   // respond asynchronously
});

function installMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'kokoro-read-from-here',
      title: 'Read aloud from here',
      contexts: ['page', 'selection', 'link']
    });
  });
}
chrome.runtime.onInstalled.addListener(installMenu);
chrome.runtime.onStartup.addListener(installMenu);
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'kokoro-read-from-here' && tab?.id) {
    await send(tab.id, { action: 'READ_FROM_POINT' });
  }
});
