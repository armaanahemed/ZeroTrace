import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const wasmSrcDir = path.join(rootDir, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const wasmDestDir = path.join(rootDir, 'public', 'mediapipe', 'wasm');
const modelDestDir = path.join(rootDir, 'public', 'mediapipe', 'models');
const oldFullModel = path.join(modelDestDir, 'blaze_face_full_range.tflite');
const modelDestFile = path.join(modelDestDir, 'blaze_face_short_range.tflite');
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

fs.mkdirSync(wasmDestDir, { recursive: true });
fs.mkdirSync(modelDestDir, { recursive: true });

if (!fs.existsSync(wasmSrcDir)) {
  throw new Error(`MediaPipe WASM source directory not found: ${wasmSrcDir}`);
}

const wasmFiles = fs.readdirSync(wasmSrcDir);
for (const file of wasmFiles) {
  const src = path.join(wasmSrcDir, file);
  const dest = path.join(wasmDestDir, file);
  if (!fs.statSync(src).isFile()) continue;
  if (file.endsWith('.js')) {
    // Expose Emscripten ModuleFactory on globalThis so ES module Workers importing
    // the local loader via dynamic import() resolve self.ModuleFactory under strict CSP.
    let code = fs.readFileSync(src, 'utf8');
    // Fix Emscripten strict-mode block-scoped function declaration inside `if (typeof (custom_dbg) === "undefined")`
    code = code.replace(
      /function custom_dbg\(/g,
      'globalThis.custom_dbg = function(',
    );
    if (
      code.includes('var ModuleFactory') &&
      !code.includes('__mpCachedModuleFactory')
    ) {
      code +=
        '\n;if (typeof ModuleFactory !== "undefined") { globalThis.ModuleFactory = ModuleFactory; globalThis.__mpCachedModuleFactory = ModuleFactory; }\n';
    }
    fs.writeFileSync(dest, code, 'utf8');
  } else {
    fs.copyFileSync(src, dest);
  }
}
console.log(`Copied ${wasmFiles.length} MediaPipe WASM runtime files to public/mediapipe/wasm/`);

if (fs.existsSync(oldFullModel)) {
  fs.rmSync(oldFullModel);
}

function isValidTflite(filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 100_000) {
    return false;
  }
  const fd = fs.openSync(filePath, 'r');
  const header = Buffer.alloc(8);
  fs.readSync(fd, header, 0, 8, 0);
  fs.closeSync(fd);
  return header.subarray(4, 8).toString('ascii') === 'TFL3';
}

if (!isValidTflite(modelDestFile)) {
  console.log('Downloading blaze_face_short_range.tflite for offline self-hosting...');
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    throw new Error(`Failed to download model (${res.status} ${res.statusText})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.subarray(4, 8).toString('ascii') !== 'TFL3') {
    throw new Error('Downloaded model failed TFLite TFL3 binary validation.');
  }
  fs.writeFileSync(modelDestFile, buf);
  console.log(`Saved ${modelDestFile} (${buf.byteLength} bytes)`);
} else {
  console.log('Local blaze_face_short_range.tflite verified (TFL3 binary).');
}
