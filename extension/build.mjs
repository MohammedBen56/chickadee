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

// PDF.js runtime files for the PDF viewer (pdf.html): the parser worker, plus the
// CMaps (CJK text), standard fonts, and wasm/ICC decoders it loads on demand. They
// must be local files: MV3 allows no remote code, and the reader works offline.
const PDFJS = 'node_modules/pdfjs-dist';
const PDFJS_OUT = path.join(VENDOR, 'pdfjs');
fs.rmSync(PDFJS_OUT, { recursive: true, force: true });
fs.mkdirSync(PDFJS_OUT, { recursive: true });
fs.copyFileSync(path.join(PDFJS, 'build/pdf.worker.min.mjs'), path.join(PDFJS_OUT, 'pdf.worker.min.mjs'));
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  fs.cpSync(path.join(PDFJS, dir), path.join(PDFJS_OUT, dir), { recursive: true });
}
fs.copyFileSync(path.join(PDFJS, 'LICENSE'), path.join(PDFJS_OUT, 'LICENSE'));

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

// The PDF viewer page. An ES module (pdf.html loads it with type="module") because
// PDF.js is shipped as ESM only.
await esbuild.build({
  entryPoints: ['src/pdfviewer.js'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  outfile: 'ext/pdfviewer.bundle.js',
  plugins: [stubNodeBuiltins],
  logLevel: 'warning',
  legalComments: 'none'
});
console.log('built ext/pdfviewer.bundle.js');

// The EPUB viewer page (epub.html). No dependencies: zip.js inflates with the
// browser's own DecompressionStream.
await esbuild.build({
  entryPoints: ['src/epubviewer.js'],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  outfile: 'ext/epubviewer.bundle.js',
  logLevel: 'warning',
  legalComments: 'none'
});
console.log('built ext/epubviewer.bundle.js');


// Optional mirror: if extension/.mirror (untracked) names a folder, ext/ is copied there
// after every build, and files that no longer exist in ext/ are removed from it. For
// loading the unpacked extension from another place, e.g. a Windows browser reading a
// copy on C: while the repo lives in WSL. The target must be empty or hold a Chickadee
// build already, so a wrong path can't wipe an unrelated folder.
if (fs.existsSync('.mirror')) {
  const dest = fs.readFileSync('.mirror', 'utf8').trim();
  const destManifest = path.join(dest, 'manifest.json');
  const isOurs = fs.existsSync(destManifest) &&
    /^Chickadee/.test(JSON.parse(fs.readFileSync(destManifest, 'utf8')).name || '');
  if (!dest || (fs.existsSync(dest) && fs.readdirSync(dest).length && !isOurs)) {
    console.warn('mirror skipped: ' + dest + ' is not empty and does not hold a Chickadee build');
  } else {
    fs.mkdirSync(dest, { recursive: true });
    const prune = (src, dst) => {
      for (const name of fs.readdirSync(dst)) {
        const s = path.join(src, name), d = path.join(dst, name);
        if (!fs.existsSync(s)) fs.rmSync(d, { recursive: true, force: true });
        else if (fs.statSync(s).isDirectory() && fs.statSync(d).isDirectory()) prune(s, d);
      }
    };
    prune('ext', dest);
    fs.cpSync('ext', dest, { recursive: true });
    console.log('mirrored ext/ to ' + dest);
  }
}
