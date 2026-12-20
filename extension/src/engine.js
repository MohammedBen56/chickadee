// Headless TTS engine. Lives in a hidden iframe (an extension page, so it gets
// the bundled ONNX runtime and WebGPU). It owns the model and the <audio>
// element; the content script owns all visible UI and on-page highlighting.
import { KokoroTTS } from 'kokoro-js';
import { env, PreTrainedTokenizer, RawAudio } from '@huggingface/transformers';
import tokenizerJSON from './paradee-tokenizer.json';
import { wordTimes, textWords, phonemeWords } from './wordtimes.js';
import { LANG_OF } from './paradee-g2p.js';

env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
env.allowLocalModels = false;

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const DTYPE = 'fp32';     // q8 on webgpu is numerically corrupt; wasm is sub-realtime
const DEVICE = 'webgpu';

// Paradee: an 8M-parameter model distilled from Kokoro, with eight of its voices
// in four languages (1.3). It ships inside the extension (8.5 MB, int8 weights)
// and runs on the CPU (wasm), so it needs no WebGPU and no download. The model
// takes the voice as its row in PARADEE_VOICES.
const PARADEE_URL = chrome.runtime.getURL('paradee/paradee.onnx');
const PARADEE_VOICES = ['af_heart', 'bf_isabella', 'am_puck', 'bm_fable', 'hf_alpha', 'hm_omega', 'ff_siwis', 'em_alex'];

// The phonemizers' files: g2p/ (Paradee's own G2P) and misaki/ (misaki's English dictionaries).
const DATA_URL = chrome.runtime.getURL('');

// Phonon 31m (Gradium, Oct 2026): 31M parameters, Apache 2.0, reads raw text (no espeak;
// it spells out numbers, dates and symbols itself), 24 kHz. Its runtime, phonon-tts, is
// plain ES modules in vendor/phonon, loaded with import() because its worker and wasm are
// found beside it. It runs on WebGPU when the browser hands out an adapter, else on the
// CPU: one wasm thread, since a frame inside a web page can't be cross-origin isolated.
// That CPU path measured 2.3-3.2x realtime, first audio in under 0.1 s. The weights (65 MB)
// download from Hugging Face on first use and stay in the Cache API. Voices come from
// Gradium's catalog (Apache 2.0), each fetched the first time it is used; phonon-voices.json
// lists the English ones for this and the popup.
const PHONON_RUNTIME = chrome.runtime.getURL('vendor/phonon/index.js');
const PHONON_VOICES = chrome.runtime.getURL('phonon-voices.json');

let models = {}, tts = null, engine = 'kokoro', gen = 0, sentences = [], cache = new Map();
let current = 0, stopped = false, voice = 'af_heart', speed = 1.0;
// Two <audio> elements take turns: while one speaks, the next sentence waits in the other,
// loaded, so it can start the moment it is due. They swap names when it does.
let audio, spare;

const emit = (msg) => parent.postMessage(msg, '*');

// The word being spoken, sent to the page whenever it changes. Only Paradee
// reports durations, so with Kokoro the sentence alone is highlighted.
let playing = { i: -1, words: [], head: 0, tail: 0 }, word = -1;
function tick() {
  const t = audio.currentTime, ws = playing.words;
  let k = -1;
  if (!audio.paused || audio.currentTime > 0)
    for (let j = 0; j < ws.length; j++) if (t >= ws[j].start && t < ws[j].end) { k = j; break; }
  if (k === word) return;
  word = k;
  emit(k < 0 ? { type: 'KL_WORD', i: playing.i, from: -1 } : { type: 'KL_WORD', i: playing.i, from: ws[k].from, to: ws[k].to });
}

// Text -> phonemes, for both models and every language, without eSpeak. It runs in
// the Paradee worker (paradee-worker.js): English through misaki's rules and
// dictionaries (misaki-en.js), which Kokoro and Paradee both learned English from,
// and Hindi, French and Spanish through Paradee's own G2P (paradee-g2p.js), which
// also reads the English words misaki's dictionaries don't have.
//
// The model also says how long each phoneme lasts (see wordtimes.js), which is
// how the reader knows the word being spoken. t.phonemes and t.durations hold
// the last run's phonemes, one per token id, and their frames.
const KEEP = new RegExp(tokenizerJSON.normalizer.pattern.Regex, 'gu');   // what the tokenizer drops
function paradeeWorker() {
  const w = new Worker(chrome.runtime.getURL('paradee-worker.bundle.js'));
  const waiting = new Map();
  let next = 0;
  w.onmessage = ({ data }) => {
    const p = waiting.get(data.id);
    waiting.delete(data.id);
    if (p) data.error ? p.reject(new Error(data.error)) : p.resolve(data);
  };
  return (msg) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    w.postMessage({ ...msg, id });
  });
}
let worker = null;
const call = (msg) => (worker ??= paradeeWorker())({ ...msg, wasmPaths: chrome.runtime.getURL('vendor/') });
// A voice's language, from the first letter of its name: a = American English,
// b = British English, h = Hindi, f = French, e = Spanish.
const langOf = (v) => LANG_OF[v[0]] || (v[0] === 'b' ? 'en-gb' : 'en-us');
async function phonemes(text, v) {
  return (await call({ type: 'phonemize', text, lang: langOf(v), dataUrl: DATA_URL })).phonemes;
}

async function loadParadee() {
  await call({ type: 'load', url: PARADEE_URL });
  const tok = new PreTrainedTokenizer(tokenizerJSON, { model_max_length: 512, pad_token: '$', unk_token: '$' });
  const t = { phonemes: '', durations: null };
  t.generate = async (text, { voice: v = 'af_heart' } = {}) => {
    const ps = await phonemes(text, v);
    t.phonemes = ps.replace(KEEP, '');
    const { input_ids } = tok(ps, { truncation: true });
    const out = await call({ type: 'run', ids: BigInt64Array.from(input_ids.data), voice: Math.max(0, PARADEE_VOICES.indexOf(v)) });
    t.durations = out.durations;
    t.phonemes = t.phonemes.slice(0, Math.max(0, t.durations.length - 2));   // the tokenizer cuts at 512 ids
    return new RawAudio(out.waveform, 24000);
  };
  t.g2p = async (text, v) => (await phonemes(text, v)).replace(KEEP, '');
  return t;
}

// Where each word of sentence `text` is spoken: [{ from, to, start, end }], with
// from/to the word's characters in `text` and start/end in seconds of its audio.
async function timeWords(model, text, v) {
  const words = textWords(text), ps = model.phonemes, durations = model.durations;
  if (!words.length || !ps) return [];
  let counts = words.map(() => 1), lens = counts;
  if (phonemeWords(ps).length !== words.length) {
    // A word can be read as several (a number, "U.S.A.") or merged with the next,
    // so phonemize each word on its own to see how much of the sentence it takes.
    counts = []; lens = [];
    for (const w of words) {
      const own = phonemeWords(await model.g2p(w.text, v));
      counts.push(own.length); lens.push(own.reduce((a, p) => a + p.len, 0));
    }
  }
  const times = wordTimes(ps, durations, counts, lens);
  return words.map((w, k) => ({ from: w.from, to: w.to, start: times[k][0], end: times[k][1] }));
}

async function loadPhonon() {
  const [{ PhononTTS }, catalog] = await Promise.all([
    import(PHONON_RUNTIME),
    fetch(PHONON_VOICES).then((r) => r.json())
  ]);
  const files = new Map(catalog.voices.map((v) => [v.name, catalog.base + v.file]));
  let shown = -1;
  const t = await PhononTTS.load({
    lang: 'en', device: 'auto', threads: 1,
    onProgress: ({ loaded, total, cached }) => {
      if (cached || !total || total < 5e6) return;          // only the weights are worth a bar
      const pct = Math.round(100 * loaded / total);
      if (pct !== shown) emit({ type: 'KL_STATUS', text: `Downloading model ${(shown = pct)}%`, busy: true });
    }
  });
  // Shaped like kokoro-js, so synth() treats all three models alike.
  return {
    async generate(text, { voice: v }) {
      const name = files.has(v) ? v : catalog.default;
      if (!t.voices.includes(name)) await t.addVoice(name, files.get(name));
      return new RawAudio(await t.synth(text, { voice: name }), t.sampleRate);
    }
  };
}

// One generation at a time, across both models. onnxruntime-web refuses a run
// ("Session already started") while another session's run is in flight, which
// happens when the model is switched with the old model's prefetch still going.
let runQueue = Promise.resolve();
async function synth(i) {
  const g = gen, model = tts;
  // Kokoro here reads English only (kokoro-js has no other voices), so a Hindi,
  // French or Spanish voice picked with Paradee reads with af_heart under Kokoro.
  const v = engine === 'paradee' ? (PARADEE_VOICES.includes(voice) ? voice : 'af_heart')
    : (LANG_OF[voice[0]] ? 'af_heart' : voice);
  const run = runQueue.then(() => {
    // the model was switched while this waited, or the reader skipped past this sentence
    if (g !== gen || Math.abs(i - current) > 2) throw new Error('stale');
    return model.generate(sentences[i], { voice: v, speed: 1.0 }).then(async (raw) =>
      ({ raw, words: engine === 'paradee' ? await timeWords(model, sentences[i], v).catch(() => []) : [] }));
  });
  runQueue = run.catch(() => {});
  const { raw, words } = await run;
  return { ...clipOf(raw.audio, raw.sampling_rate), words };
}

/* ---------- the pause between sentences ---------- */
// Every model pads each sentence with silence: about 0.3 s before the speech and
// 0.45-0.6 s after it (measured for Kokoro, Paradee and Phonon), so sentences, and
// paragraphs, are about 0.8 s apart. 'natural' (the default) plays that raw output
// untouched. Trimming it by default was tried and reverted (starts and ends sounded
// wrong), so it happens only when a pause is chosen in the popup: a number of seconds.
// Then each clip keeps a short margin of its own silence around the speech, with tiny
// fades, and the next one starts so that the silence heard between them is that pause.
//
// Heard is the point: after the last word the models often leave 0.1-0.4 s of faint
// breath, too loud to cut off (it is above -50 dB) but quiet enough to pass for silence.
// So the pause is counted between the points where speech is clearly audible (-35 dB),
// and for a short one the next sentence starts while that faint tail is still playing.
let pause = 'natural';
const LEAD_KEEP = 0.03, TAIL_KEEP = 0.06;   // seconds of the model's silence kept
const MIN_GAP = 0.02;                       // 'none', with room for timers being a little off
let gapTimer = 0, heldInGap = false;        // a pause in progress; paused by the user in one
let cue = 0;                                // the next sentence, about to start over this one's tail

// An element takes a moment from play() to sound, differently on each computer. Measured
// on the last few such starts; the shortest is used, so that speech never overlaps.
let lags = [], starting = null;
const lag = () => (lags.length ? Math.min(...lags) : 0);

function clipOf(samples, sr) {
  // where the speech is: the first and last sample above a level, from the clip's peak
  let peak = 0;
  for (let k = 0; k < samples.length; k++) { const v = Math.abs(samples[k]); if (v > peak) peak = v; }
  if (!peak) return { samples, sr, a: 0, b: samples.length, from: 0, to: samples.length };
  const edges = (th) => {
    let first = 0, last = samples.length - 1;
    while (Math.abs(samples[first]) < th) first++;
    while (Math.abs(samples[last]) < th) last--;
    return [first, last + 1];
  };
  const [first, last] = edges(peak * 0.00316);   // -50 dB: all of it
  const [from, to] = edges(peak * 0.0178);       // -35 dB: clearly audible
  return { samples, sr, from, to,
    a: Math.max(0, first - Math.round(LEAD_KEEP * sr)),
    b: Math.min(samples.length, last + Math.round(TAIL_KEEP * sr)) };
}
// Also gives the seconds cut from the start (offset), and the seconds before and after the
// clearly audible speech in what is left (head, tail).
function clipUrl({ samples, sr, a, b, from, to }) {
  if (pause === 'natural') { a = 0; b = samples.length; }
  const times = { offset: a / sr, head: (from - a) / sr, tail: (b - to) / sr };
  if (a === 0 && b === samples.length) return { url: URL.createObjectURL(new RawAudio(samples, sr).toBlob()), ...times };
  const pcm = samples.slice(a, b);               // a copy: the cached clip stays whole
  const fadeIn = Math.min(pcm.length, Math.round(sr * 0.005)), fadeOut = Math.min(pcm.length, Math.round(sr * 0.03));
  if (a > 0) for (let k = 0; k < fadeIn; k++) pcm[k] *= k / fadeIn;
  if (b < samples.length) for (let k = 0; k < fadeOut; k++) pcm[pcm.length - 1 - k] *= k / fadeOut;
  return { url: URL.createObjectURL(new RawAudio(pcm, sr).toBlob()), ...times };
}
function setPause(p) {
  const n = Number(p);
  pause = p === 'natural' || p == null || !Number.isFinite(n) ? 'natural' : Math.min(5, Math.max(0, n));
}
function clearCue() { clearTimeout(cue); cue = 0; }
function clearGap() { clearCue(); clearTimeout(gapTimer); gapTimer = 0; heldInGap = false; }
// Seconds from the end of this clip to the start of the next; negative when the next one
// is due before this one has played out.
function untilNext() {
  if (pause === 'natural') return 0;
  return Math.max(pause, MIN_GAP) - (playing.tail + (primed ? primed.head : LEAD_KEEP)) / speed - lag();
}
// Runs all the time a sentence plays, and starts the next one early when that is due.
function cueNext() {
  if (starting && audio.currentTime > 0.02) {
    const s = (performance.now() - starting.at) / 1000 - audio.currentTime / speed;
    lags = [...lags.slice(-4), Math.min(0.2, Math.max(0, s))];
    starting = null;
  }
  if (cue || !primed || primed.i !== current + 1) return;
  const early = untilNext();
  if (early >= 0) return;                        // due after the end: afterSentence sees to it
  const left = (audio.duration - audio.currentTime) / speed + early;
  if (left < 0.03) cue = setTimeout(() => {
    cue = 0;
    if (!audio.paused && primed && primed.i === current + 1) play(current + 1, true, true);
  }, Math.max(0, left * 1000));
}
function afterSentence() {
  if (stopped) return;
  const wait = untilNext();
  if (wait <= 0) { play(current + 1); return; }
  gapTimer = setTimeout(() => { gapTimer = 0; play(current + 1); }, wait * 1000);
}
function getAudio(i) {
  if (i < 0 || i >= sentences.length) return null;
  if (!cache.has(i)) { const p = synth(i).catch(e => { if (cache.get(i) === p) cache.delete(i); throw e; }); cache.set(i, p); }
  return cache.get(i);
}
// chunk N+1 and N+2 generate while chunk N plays
function prefetch(i) {
  // (a prefetch made stale by a model or voice switch fails quietly; play() reports real failures)
  for (const k of [i + 1, i + 2]) if (k < sentences.length && !cache.has(k)) getAudio(k).catch(() => {});
  for (const k of [...cache.keys()]) if (k < i - 2) cache.delete(k);
}

// Puts a clip into an element, ready to play.
function load(el, clip) {
  const old = el.src;
  const { url, offset, head, tail } = clipUrl(clip);
  el.src = url;
  if (old.startsWith('blob:')) URL.revokeObjectURL(old);
  el.playbackRate = speed;
  // word timings count from the start of the model's output, and a trimmed clip starts later
  const words = offset ? clip.words.map((w) => ({ ...w, start: w.start - offset, end: w.end - offset })) : clip.words;
  return { words, head, tail };
}

// Loads sentence i, the one after the current, into the spare element.
let primed = null, primeRun = 0;                 // what the spare element holds: { i, words, head, tail }
async function prime(i) {
  const run = ++primeRun;
  primed = null;
  if (i >= sentences.length) return;
  let clip;
  try { clip = await getAudio(i); } catch (e) { return; }   // play() reports it
  // the spare may still be playing the faint end of the sentence before
  if (!spare.paused) await new Promise((done) => spare.addEventListener('pause', done, { once: true }));
  if (run !== primeRun || stopped) return;
  primed = { i, ...load(spare, clip) };
}

// Set while play() waits for a sentence to be generated: { resume }, whether it should play
// when it is ready. Play/pause during the wait changes that.
let waiting = null;

// early: started over the tail of the sentence before, which is left to play out
async function play(i, resume = true, early = false) {
  if (stopped || i < 0 || i >= sentences.length) return;
  clearGap();
  current = i;
  const g = gen;
  emit({ type: 'KL_SENTENCE', i, total: sentences.length });
  let now = primed && primed.i === i ? primed : null;
  primed = null; primeRun++; waiting = null;
  if (now) {
    [audio, spare] = [spare, audio];
    if (!early) spare.pause();
  } else {
    let clip;
    const w = waiting = { resume };
    audio.pause(); spare.pause();                // a skip silences the old sentence at once
    try { clip = await getAudio(i); }
    catch (e) { if (waiting === w) waiting = null; if (g === gen && current === i) emit({ type: 'KL_STATUS', text: 'Generation failed: ' + (e.message || e) }); return; }
    if (stopped || waiting !== w || g !== gen) return;
    waiting = null; resume = w.resume;
    now = load(audio, clip);
  }
  playing = { i, words: now.words, head: now.head, tail: now.tail }; word = -1;
  starting = early ? { at: performance.now() } : null;
  prefetch(i);
  prime(i + 1);
  if (!resume) return;
  try { await audio.play(); }
  catch (e) { if (e.name === 'NotAllowedError') emit({ type: 'KL_BLOCKED' }); }
}

// Returns a human-readable reason, or null when WebGPU is usable.
async function webgpuProblem() {
  if (!('gpu' in navigator) || !navigator.gpu) {
    return 'This browser can\u2019t run the speech model. It needs WebGPU \u2014 try Chrome, Edge or Arc 113 or newer.';
  }
  try {
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return 'This computer can\u2019t run the speech model. Your browser supports WebGPU but no compatible device was available.';
    // presence of an adapter is not enough — the device must actually come up
    const dev = await adapter.requestDevice();
    if (!dev) return 'This computer can\u2019t run the speech model \u2014 graphics acceleration failed to start.';
    return null;
  } catch (e) {
    return 'WebGPU failed to start: ' + (e && e.message ? e.message : e);
  }
}

// Makes `which` the current model, loading it the first time. Both stay in memory
// once loaded, so switching back and forth mid-page is instant after the first time.
// Which model to use. Paradee is the default (no choice made yet), and Kokoro only
// when it was picked and WebGPU works: Kokoro cannot run without it, so "Kokoro
// chosen on another computer" falls back to Paradee instead of failing.
let gpuCheck = null;
async function pickEngine(which) {
  if (which === 'phonon') return 'phonon';   // Phonon needs no WebGPU either
  if (which !== 'kokoro') return 'paradee';
  gpuCheck ??= webgpuProblem();
  return (await gpuCheck) ? 'paradee' : 'kokoro';
}

// kokoro-js reads text with eSpeak; Kokoro learned misaki's phonemes, so give it those.
function withPhonemes(k) {
  k.generate = async (text, { voice: v = 'af_heart', speed: sp = 1 } = {}) => {
    const { input_ids } = k.tokenizer(await phonemes(text, v), { truncation: true });
    return k.generate_from_ids(input_ids, { voice: v, speed: sp });
  };
  return k;
}

async function loadModel(which) {
  const want = await pickEngine(which);
  if (want !== engine) { engine = want; tts = null; gen++; cache.clear(); }
  if (!tts && models[engine]) tts = models[engine];
  if (!tts && engine === 'paradee') {
    try { tts = models.paradee = await loadParadee(); }
    catch (e) { emit({ type: 'KL_STATUS', text: 'Model failed: ' + (e.message || e) }); return false; }
  }
  if (!tts && engine === 'phonon') {
    try { tts = models.phonon = await loadPhonon(); }
    catch (e) { emit({ type: 'KL_STATUS', text: 'Model failed: ' + (e.message || e) }); return false; }
  }
  if (!tts) {
    // Hard requirement. There is no usable fallback: q8-on-webgpu is numerically
    // corrupt and every wasm config generates slower than it plays. Check BEFORE
    // downloading ~310MB so an unsupported machine fails in a second, not a minute.
    const why = await webgpuProblem();
    if (why) { emit({ type: 'KL_UNSUPPORTED', reason: why }); return false; }
    // transformers.js reports 'download' and 'progress' even when it is reading the
    // model from its cache, so ask the cache directly and only show progress on a
    // genuine first-run download.
    let cached = false;
    try {
      const c = await caches.open('transformers-cache');
      cached = (await c.keys()).some(r => r.url.includes(MODEL) && /onnx\/model[^/]*\.onnx$/.test(r.url));
    } catch (e) { /* no Cache API: treat as a first run */ }
    if (!cached) emit({ type: 'KL_STATUS', text: 'First run: downloading voice (~310 MB, one time)…', busy: true });
    try {
      tts = models.kokoro = withPhonemes(await KokoroTTS.from_pretrained(MODEL, {
        dtype: DTYPE, device: DEVICE,
        progress_callback: (p) => {
          if (!cached && p.status === 'progress' && p.progress != null)
            emit({ type: 'KL_STATUS', text: `Downloading model ${Math.round(p.progress)}%`, busy: true });
        }
      }));
    } catch (e) { emit({ type: 'KL_STATUS', text: 'Model failed: ' + (e.message || e) }); return false; }
  }
  return true;
}

// The popup changed the model or voice while a page is being read: regenerate
// from the current sentence with the new one, keeping play/pause as it was.
async function switchModel(d) {
  const want = await pickEngine(d.engine);
  const voiceChanged = !!d.voice && d.voice !== voice;
  voice = d.voice || voice;
  if (want === engine && !voiceChanged) return;
  const resume = waiting ? waiting.resume : !audio.paused;
  clearCue(); audio.pause(); spare.pause();
  gen++; cache.clear(); primed = null; primeRun++;
  if (!await loadModel(want)) return;
  if (!stopped && sentences.length) play(current, resume);
}

async function init(payload) {
  sentences = payload.sentences || [];
  voice = payload.voice || voice;
  speed = payload.speed || speed;
  setPause(payload.pause);
  if (!sentences.length) { emit({ type: 'KL_STATUS', text: 'No readable text found.' }); return; }
  if (!await loadModel(payload.engine)) return;
  stopped = false;
  emit({ type: 'KL_FIRST' });
  play(payload.start || 0);
}

document.addEventListener('DOMContentLoaded', () => {
  audio = document.getElementById('audio');
  spare = document.createElement('audio');
  spare.preload = 'auto';
  document.body.appendChild(spare);
  // only the element whose turn it is counts: the other one may be playing out its tail
  for (const el of [audio, spare]) {
    const on = (type, fn) => el.addEventListener(type, () => { if (el === audio) fn(); });
    on('ended', () => {
      word = -1; emit({ type: 'KL_WORD', i: playing.i, from: -1 });
      if (playing.i === current) afterSentence();   // else play() is already waiting for another sentence
    });
    on('seeked', tick);
    on('play',  () => emit({ type: 'KL_PLAYING', playing: true }));
    on('pause', () => { if (!audio.ended && !waiting) emit({ type: 'KL_PLAYING', playing: false }); });
  }
  setInterval(() => { if (!audio.paused) { tick(); cueNext(); } }, 20);

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    switch (d.type) {
      case 'KL_INIT':   init(d); break;
      case 'KL_TOGGLE':
        // during a pause between sentences there is nothing playing to pause: hold the
        // pause instead, and go on to the next sentence when play is pressed
        if (gapTimer) { clearTimeout(gapTimer); gapTimer = 0; heldInGap = true; emit({ type: 'KL_PLAYING', playing: false }); }
        else if (heldInGap) { heldInGap = false; play(current + 1); }
        else if (waiting) { waiting.resume = !waiting.resume; emit({ type: 'KL_PLAYING', playing: waiting.resume }); }
        else { clearCue(); starting = null; audio.paused ? audio.play().catch(()=>{}) : audio.pause(); }
        break;
      case 'KL_PAUSE':  setPause(d.pause); clearCue(); if (primed) prime(current + 1); break;   // trimmed again to suit
      case 'KL_NEXT':   play(current + 1); break;
      case 'KL_PREV':   play(current - 1); break;
      case 'KL_GOTO':   play(d.i); break;
      case 'KL_SPEED':  speed = d.speed; audio.playbackRate = spare.playbackRate = speed; clearCue(); starting = null; break;
      case 'KL_VOICE':  voice = d.voice; cache.clear(); play(current); break;
      case 'KL_MODEL':  switchModel(d); break;
      case 'KL_STOP':   stopped = true; waiting = null; clearGap(); for (const el of [audio, spare]) { el.pause(); el.src = ''; } break;
    }
  });
  emit({ type: 'KL_READY' });
});
