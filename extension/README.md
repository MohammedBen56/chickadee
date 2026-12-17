# Chickadee

Reads any article aloud with Kokoro-82M running **entirely in the browser**.
No server, no account, no API key, no local process.

Load unpacked from `ext/` at `chrome://extensions` (Developer mode).

## How it works
- **`ext/content.js`** — walks the live DOM, builds a `Range` per sentence, and paints
  the current one with the **CSS Custom Highlight API**. This never mutates the page,
  so site layout and the site's own JavaScript are untouched. Also draws the floating
  control bar.
- **`ext/engine.html` + `engine.bundle.js`** — a hidden iframe holding the model and the
  `<audio>` element. Extension page, so it gets the bundled ONNX runtime and WebGPU.
- **Word highlighting (Paradee only)** — Paradee works out how long each phoneme lasts
  before it makes any sound. `src/wordtimes.js` adds that tensor as a graph output when
  the model loads and turns it into a start and end time for each word of the sentence,
  and the engine tells the page which word is being spoken. The model runs in a worker
  (`src/paradee-worker.js`) so making the next sentence never freezes the highlight.
  Kokoro (via kokoro-js) gives no durations, so with Kokoro only the sentence is lit.
- **Text → phonemes, without eSpeak** — Kokoro and Paradee learned English from misaki
  (Kokoro's own G2P) and Hindi, French and Spanish from eSpeak NG. eSpeak is GPL-3.0, so
  neither ships here. Both run in the Paradee worker and load the first time they're needed.
  - **English** (`src/misaki-en.js`): misaki's own code ported to JS, with its American and
    British dictionaries in `ext/misaki/`. misaki tags words with spaCy; here a few rules
    split and tag the text, and a small classifier learned from spaCy's tags
    (`ext/g2p/en-tags.json`) picks the tag of the ~800 words whose sound depends on it
    ("read", "live"). Words the dictionaries don't have go to Paradee's G2P. On 1,000
    Wikipedia sentences it differs from misaki with spaCy in 0.18% of phoneme characters.
    The eSpeak path it replaces (kokoro-js) differed in 8.5%.
  - **Hindi, French and Spanish** (`src/paradee-g2p.js`, the same as `paradee/g2p.py` in
    the Python package): a 0.9 MB model plus word lists and a number table in `ext/g2p/`,
    learned from eSpeak's output. On held-out sentences it differs from eSpeak in 0.80%
    (Hindi), 0.95% (French) and 0.59% (Spanish) of phoneme characters.
  - kokoro-js imports the `phonemizer` package (eSpeak); build.mjs points that import at a
    stub, so eSpeak isn't in the bundle.
- **`ext/background.js`** — routes the Alt+R / Alt+P commands and the toolbar click.
- Sentence N+1 and N+2 generate while N plays (prefetch), so playback never waits.

## Phonon (third model)
[Phonon 31m](https://huggingface.co/gradium/phonon-31m-en) (Gradium, Oct 2026, Apache 2.0)
is offered in the popup beside Kokoro and Paradee. 31M parameters and a 65 MB q8 download,
it rated above Kokoro 82M on Artificial Analysis's open-weights speech arena (1104 vs
1060 at the time it was added), reads raw text (no espeak; it spells out numbers, dates
and symbols itself) and needs no WebGPU.
- Runtime: the `phonon-tts` npm package (Rust compiled to wasm, in a module worker),
  staged unbundled into `ext/vendor/phonon` by `build.mjs` and loaded with `import()`,
  because it finds its worker and wasm with `new URL(..., import.meta.url)`. The
  threaded wasm builds are left out: they need a cross-origin isolated page, and the
  engine frame sits inside other sites' pages, so it never is.
- `device: 'auto'`: WebGPU when the browser hands out an adapter, else the CPU on one
  thread. The CPU path alone measured 2.3–3.2x realtime with first audio under 0.1 s
  (a laptop CPU, headless Chromium), so it keeps up without a GPU.
- Weights download from Hugging Face on first use (pinned to a commit by the package)
  and stay in the Cache API. Voices come from Gradium's catalog (`gradium/phonon-voices`,
  Apache 2.0, pinned in `ext/phonon-voices.json`): the 30 American and British voices,
  each fetched the first time it is used. Default: Everly.
- Its voice is stored as `phononVoice`, apart from `voice`, so trying Phonon never
  replaces the Kokoro/Paradee voice. `engine: 'auto'` still means Paradee; Phonon, like
  Kokoro, is used only when picked. Its English voices only, so the Language menu is set
  to English with it.

## Config, and why
`fp32` on `webgpu`, model `onnx-community/Kokoro-82M-v1.0-ONNX`. Measured alternatives:
q8-on-webgpu is **numerically corrupt** (garbled audio, 0.19x realtime) and every wasm
config is **below realtime**. See ../SPIKE-in-browser.md. Do not "optimize" to q8.

## Requirements
- **WebGPU.** There is no working fallback; wasm generates slower than it plays.
- ~310 MB model downloaded on first run, then cached (quota measured at 10 GB, so
  space is not a constraint). A failed download caches nothing and restarts.

## Build
    npm install
    node build.mjs        # bundles src/engine.js -> ext/engine.bundle.js

`build.mjs` redirects every Node-only import (fs, path, fs/promises, sharp,
onnxruntime-node) to an empty stub. Marking them `--external` instead leaves a bare
`require()` that throws `Dynamic require of "path" is not supported` at load.

## Permissions: activeTab only
There is no host permission and no static content script. Every entry point (toolbar
popup, Alt+R / Alt+P commands, the context-menu item) is a user gesture that grants
`activeTab` for that tab, and `background.js` injects `content.js` on demand. The grant
survives tab switches (reading continues in the background) and ends when the tab
navigates. One consequence: on a page the reader has never run on, "Read aloud from
here" cannot know where the right-click landed (Chrome exposes no coordinates and the
listener did not exist yet), so it starts at the first sentence in view instead.

## Gotcha: reloading during development
`chrome.developerPrivate.reload` (and the reload button) refreshes code but **does not
re-read manifest.json**. After changing the manifest you must fully uninstall and
load-unpacked again, or web_accessible_resources changes silently do nothing and the
engine iframe fails as `chrome-extension://invalid/`.

## Controls
- **Alt+R** — read the page from the top
- **Alt+P** — play / pause
- Both are `chrome.commands`, so they can be rebound at `chrome://extensions/shortcuts`.
  The popup reads the live bindings with `chrome.commands.getAll()` and links there.
- **Right-click any word -> "Read aloud from here"** — starts from that sentence,
  whether or not the reader is already running
- Floating bar: prev, play/pause, next, speed, stop. Drag it by the grip (or its
  background) to move it; the spot is remembered in `chrome.storage.local`.

## Things that were tried and reverted
- **Per-word highlighting.** Kokoro emits no word timings, so words were spread across
  each sentence's measured duration weighted by letter count. It drifted audibly
  mid-sentence. Real word sync needs forced alignment.
- **Silence trimming.** Kokoro pads ~310ms in front and ~490ms behind every utterance
  (measured), so back-to-back sentences had ~800ms of dead air. Trimming it, and later
  normalising it to a fixed 120/260ms, both made sentence starts and ends sound wrong.
  Reverted to raw model output.
- **Hover play button per paragraph.** Replaced by the right-click menu.

## Known gaps
- Sentence-level highlighting only. Per-word was implemented by distributing words
  across each sentence's duration weighted by length; it drifted noticeably mid-sentence
  and was removed. Real word timing needs forced alignment.
- Autoplay: if the browser blocks playback without a user gesture the bar shows
  "press play". Clicking play is a gesture and works.
- The engine iframe must be rendered (1px, opacity 0) — a `display:none` frame never
  initialises its media pipeline and `<audio>` stalls at readyState 0.
