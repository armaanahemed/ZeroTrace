import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const FORBIDDEN = [
  'ffmpeg',
  'cdn.jsdelivr',
  'unpkg',
  'storage.googleapis',
  'ctx.filter',
];

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.json',
  '.svg',
]);

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walk(full));
    } else if (TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

const files = [...walk(path.join(rootDir, 'src')), ...walk(path.join(rootDir, 'public'))];
const hits = [];

for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  for (const token of FORBIDDEN) {
    if (content.toLowerCase().includes(token.toLowerCase())) {
      hits.push({ file: path.relative(rootDir, file), token });
    }
  }
}

if (hits.length > 0) {
  console.error('FORBIDDEN CONSTRAINT VIOLATIONS FOUND:');
  for (const h of hits) {
    console.error(` - ${h.file}: "${h.token}"`);
  }
  process.exit(1);
}

console.log(
  `Audit passed: 0 matches across ${files.length} files in src/ and public/ for [${FORBIDDEN.join(', ')}].`,
);
