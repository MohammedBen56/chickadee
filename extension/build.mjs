import * as esbuild from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

// The ONNX Runtime WebGPU binaries are ~21MB and come from npm, so they are not
// committed. Stage them into ext/vendor on every build so a fresh clone can
// load-unpacked immediately after `npm install && node build.mjs`.
const VENDOR = 'ext/vendor';
fs.mkdirSync(VENDOR, { recursive: true });
for (const f of ['ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jsep.mjs']) {
  const src = path.join('node_modules/onnxruntime-web/dist', f);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(VENDOR, f));
}

// Phonon's browser runtime (phonon-tts): plain ES modules, a module worker and four wasm
// builds. It is loaded unbundled from ext/vendor/phonon, because its worker and wasm are
// found with new URL(..., import.meta.url), which a bundle would break. Model weights are
// not here: they download from Hugging Face on first use and stay in the Cache API.
const PHONON = 'node_modules/phonon-tts';
const PHONON_OUT = path.join(VENDOR, 'phonon');
fs.rmSync(PHONON_OUT, { recursive: true, force: true });
// The threaded wasm builds (11 MB) are left out: they need a cross-origin isolated page,
// and no Chickadee page is one (the engine frame sits inside other sites' pages), so the
// worker always takes the single-threaded build, or WebGPU.
fs.cpSync(PHONON, PHONON_OUT, {
  recursive: true,
  filter: (src) => !/[\\/]wasm-threads([\\/]|$)/.test(src) &&
    (!/\.(d\.ts|md)$/.test(src) || /THIRD_PARTY_LICENSES\.md$/.test(src))
});

// Paradee (the small distilled model) ships inside the extension. Fetch the exact v1.3 file
// from the Hugging Face Hub, pinned by its hash, so the extension always carries the
// published model. A Hugging Face login (HF_TOKEN, or `hf auth login`) is only needed
// while the model repo is private.
const PARADEE_URL = 'https://huggingface.co/sahilmahendrakar/Paradee-8M-v1.3/resolve/v1.3/onnx/paradee_int8.onnx';
const PARADEE_SHA256 = 'f68ed87562d040693dd0dd34e99c11b35ca24294e2149b840503bd1f25a2199f';
const PARADEE_OUT = 'ext/paradee/paradee.onnx';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
fs.mkdirSync('ext/paradee', { recursive: true });
if (!fs.existsSync(PARADEE_OUT) || sha256(fs.readFileSync(PARADEE_OUT)) !== PARADEE_SHA256) {
  const tokenFile = path.join(process.env.HOME || '', '.cache/huggingface/token');   // written by `hf auth login`
  const token = process.env.HF_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '');
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(PARADEE_URL, { headers });
  if (!res.ok) throw new Error(`Paradee download failed: HTTP ${res.status} from ${PARADEE_URL}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha256(buf) !== PARADEE_SHA256) throw new Error('Paradee download does not match the pinned v1.3 hash');
  fs.writeFileSync(PARADEE_OUT, buf);
  console.log(`fetched Paradee v1.3 (${(buf.length / 1e6).toFixed(1)} MB)`);
}

// transformers.js and kokoro-js both carry Node-only code paths (fs, path,
// fs/promises, sharp, onnxruntime-node). They are guarded by env.IS_NODE and
// never execute in a browser, but esbuild still has to resolve them. Marking
// them --external leaves a bare require() that throws at load time, so we
// redirect every one of them to a single empty module instead.
const NODE_ONLY = /^(node:)?(fs|path|url|module|os|crypto|stream|util|worker_threads|child_process)(\/.*)?$|^sharp$|^onnxruntime-node$/;

const stubNodeBuiltins = {
  name: 'stub-node-builtins',
  setup(build) {
    build.onResolve({ filter: NODE_ONLY }, (args) => ({
      path: path.resolve('src/stubs/empty.js')
    }));
  }
};

// kokoro-js imports the phonemizer package (eSpeak NG compiled to WebAssembly,
// GPL-3.0) for its own text -> phonemes step. The engine makes the phonemes itself
// (misaki-en.js, paradee-g2p.js) and never calls that step, so eSpeak is left out
// of the bundle: the import resolves to a stub that throws if it is ever reached.
const noEspeak = {
  name: 'no-espeak',
  setup(build) {
    build.onResolve({ filter: /^phonemizer$/ }, () => ({ path: path.resolve('src/stubs/phonemizer.js') }));
  }
};

await esbuild.build({
  entryPoints: ['src/engine.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  outfile: 'ext/engine.bundle.js',
  plugins: [stubNodeBuiltins, noEspeak],
  logLevel: 'warning',
  legalComments: 'none'
});
// Paradee runs in a worker of its own (src/paradee-worker.js).
await esbuild.build({
  entryPoints: ['src/paradee-worker.js'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  outfile: 'ext/paradee-worker.bundle.js',
  plugins: [stubNodeBuiltins],
  logLevel: 'warning',
  legalComments: 'none'
});
console.log('built ext/engine.bundle.js and ext/paradee-worker.bundle.js');
