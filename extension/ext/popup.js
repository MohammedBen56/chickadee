const $ = (id) => document.getElementById(id);
// engine 'auto' means the user has not picked a model, which reads with Paradee.
// Kokoro is used only when picked, on a computer with WebGPU. The engine page
// makes the same check.
const DEFAULTS = { voice: 'af_heart', speed: 1, engine: 'auto', pause: 'natural' };

async function hasWebGPU() {
  try { return !!(navigator.gpu && await navigator.gpu.requestAdapter()); }
  catch (e) { return false; }
}

// Paradee is a small model distilled from Kokoro. It has eight of Kokoro's voices,
// in English, Hindi, French and Spanish, ships inside the extension, and runs
// without WebGPU. Kokoro here reads English only, so with Kokoro the Language menu
// is set to English and disabled. The Voice menu lists the chosen model's voices
// in the chosen language. The language isn't stored on its own: it is the stored
// voice's, from the first letter of its name as in Kokoro. A stored voice the
// chosen model doesn't have shows as af_heart, which is what the engine reads with.
const PARADEE_VOICES = ['af_heart', 'bf_isabella', 'am_puck', 'bm_fable', 'hf_alpha', 'hm_omega', 'ff_siwis', 'em_alex'];
const LANG_OF = { a: 'en', b: 'en', h: 'hi', f: 'fr', e: 'es' };
const langOf = (v) => LANG_OF[v[0]] || 'en';
const FIRST_VOICE = { en: 'af_heart', hi: 'hf_alpha', fr: 'ff_siwis', es: 'em_alex' };
const ALL_VOICES = $('voice').cloneNode(true);   // the full menu from popup.html
let storedVoice = DEFAULTS.voice;
function showEngine() {
  const light = $('engine').value === 'paradee';
  const has = (v) => light ? PARADEE_VOICES.includes(v) : langOf(v) === 'en';
  const voice = has(storedVoice) ? storedVoice : 'af_heart';
  const lang = langOf(voice);
  $('lang').value = lang;
  $('lang').disabled = !light;
  const menu = ALL_VOICES.cloneNode(true);
  for (const o of [...menu.querySelectorAll('option')]) if (!has(o.value) || langOf(o.value) !== lang) o.remove();
  for (const g of [...menu.querySelectorAll('optgroup')]) {
    if (!g.children.length) g.remove();
    else if (lang !== 'en') g.replaceWith(...g.children);   // one language: no group label
  }
  $('voice').replaceChildren(...menu.childNodes);
  $('voice').value = voice;
  $('size-note').textContent = light
    ? 'Small and fast. Works on any computer, no download.'
    : 'Most natural voice, in English. Downloads 310 MB once, then works offline.';
}

chrome.storage.sync.get(DEFAULTS, async (s) => {
  const gpu = await hasWebGPU();
  if (!gpu) {
    const k = $('engine').querySelector('option[value="kokoro"]');
    k.disabled = true;
    k.textContent = 'Kokoro — needs WebGPU';
  }
  $('engine').value = gpu && s.engine === 'kokoro' ? 'kokoro' : 'paradee';
  storedVoice = s.voice;
  $('speed').value = String(s.speed);
  const at = PAUSES.indexOf(s.pause);
  $('pause').value = String(at >= 0 ? at : PAUSES.indexOf('natural'));
  showPause();
  showEngine();
});

function save(ev) {
  // The voice is stored only when it is picked, so trying Paradee doesn't replace a Kokoro-only voice.
  if (ev && ev.target === $('voice')) storedVoice = $('voice').value;
  // A new language starts with that language's first voice.
  if (ev && ev.target === $('lang') && langOf(storedVoice) !== $('lang').value) storedVoice = FIRST_VOICE[$('lang').value];
  showEngine();
  const v = { voice: storedVoice, speed: parseFloat($('speed').value) };
  // Only an actual pick in the Model menu is stored, so the automatic default
  // keeps following the computer until the user chooses.
  if (ev && ev.target === $('engine')) v.engine = $('engine').value;
  chrome.storage.sync.set(v);
}
// Pause between sentences, and so between paragraphs: each sentence is its own clip.
// Natural, the default, plays the model's own silence (about 0.8 s); the other stops
// are seconds, down to none. A reader that is running applies it from the next sentence.
const PAUSES = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 'natural', 1, 1.25, 1.5, 2];
$('pause').max = String(PAUSES.length - 1);
function showPause() {
  const p = PAUSES[+$('pause').value];
  $('pause-val').textContent = p === 'natural' ? 'Natural' : p === 0 ? 'None' : p + ' s';
}
$('pause').oninput = showPause;
// Stored when the handle is let go: a drag fires many input events, and sync storage
// allows only so many writes a minute.
$('pause').onchange = () => chrome.storage.sync.set({ pause: PAUSES[+$('pause').value] });

$('engine').onchange = save;
$('lang').onchange = save;
$('voice').onchange = save;
$('speed').onchange = save;

// The toolbar click now opens this popup, so reading needs an explicit button.
$('read').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'READ' });
  } catch (e) {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { action: 'READ' });
  }
  window.close();
};

// Shortcuts. They are declared in the manifest as chrome.commands, which means
// the user can rebind them at chrome://extensions/shortcuts. Show whatever is
// bound right now rather than the defaults, and give them a way to get there.
const COMMANDS = [['read-article', 'read'], ['toggle-play', 'play / pause']];
const IS_MAC = navigator.platform.startsWith('Mac');
const MOD = IS_MAC
  ? { Command: '⌘', MacCtrl: '⌃', Ctrl: '⌘', Alt: '⌥', Shift: '⇧' }
  : { Command: 'Win', MacCtrl: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift' };

// Chrome hands back either "Alt+Shift+R" or, on a Mac, glyphs like "⌥⇧R".
function keysOf(shortcut) {
  if (!shortcut) return [];
  if (shortcut.includes('+')) return shortcut.split('+').map((k) => MOD[k] || k);
  const m = shortcut.match(/^([⌘⌥⇧⌃]*)(.+)$/u);
  return m ? [...m[1], m[2]] : [shortcut];
}

function renderShortcuts(cmds) {
  const byName = Object.fromEntries(cmds.map((c) => [c.name, c.shortcut]));
  const el = $('keys');
  el.textContent = '';
  for (const [name, label] of COMMANDS) {
    const span = document.createElement('span');
    const keys = keysOf(byName[name]);
    if (keys.length) {
      for (const k of keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = k;
        span.appendChild(kbd);
      }
    } else {
      const em = document.createElement('em');
      em.textContent = 'unset';
      span.appendChild(em);
    }
    span.appendChild(document.createTextNode(' ' + label));
    el.appendChild(span);
  }
}
chrome.commands.getAll(renderShortcuts);

// A plain link can't open a chrome:// page, but tabs.create can.
$('shortcuts').onclick = (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
};
