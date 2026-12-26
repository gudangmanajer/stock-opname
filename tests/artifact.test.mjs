/**
 * Regresi artefak produksi.
 *
 * `index.html` memuat `app.js` sebagai script klasik (`<script defer src="./app.js">`),
 * jadi bundle TIDAK boleh mengandung `export`/`import` tingkat atas. Build pernah memakai
 * format esm sehingga produksi berhenti di "Memuat aplikasi…" dengan
 * `Uncaught SyntaxError: Unexpected token 'export'`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');

test('app.js dapat di-parse sebagai script klasik (tanpa export/import tingkat atas)', () => {
  const code = read('app.js');
  assert.doesNotThrow(
    () => {
      // Hanya parse, tidak dieksekusi — sama seperti perlakuan browser pada script klasik.
      // eslint-disable-next-line no-new-func
      new Function(code);
    },
    'app.js mengandung sintaks modul (export/import) sehingga gagal dimuat sebagai script klasik',
  );
  assert.equal(/(^|[;}\n])\s*export\s*[{*]/.test(code), false, 'app.js masih memuat pernyataan export');
  assert.equal(/(^|[;}\n])\s*import\s+[{"'*A-Za-z]/.test(code), false, 'app.js masih memuat pernyataan import statis');
});

test('index.html memuat app.js/register-sw.js sebagai script klasik + config.js lebih dulu', () => {
  const html = read('index.html');
  const tags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  const srcOf = (t) => (t.match(/src="([^"]+)"/) || [])[1];
  assert.ok(!tags.some((t) => /type="module"/.test(t)), 'tidak boleh ada <script type="module">');
  assert.ok(tags.some((t) => srcOf(t) === './app.js'), 'app.js harus dimuat dari index.html');
  assert.ok(tags.some((t) => srcOf(t) === './config.js'), 'config.js harus dimuat dari index.html');
  assert.ok(
    html.indexOf('./config.js') < html.indexOf('./app.js'),
    'config.js harus dimuat sebelum app.js',
  );
});

test('scripts/build.mjs membangun bundle classic-script (iife)', () => {
  const build = read('scripts/build.mjs');
  assert.match(build, /format:\s*'iife'/, 'format esbuild harus iife agar cocok dengan <script defer src>');
  assert.equal(/format:\s*'esm'/.test(build), false, 'format esm menghasilkan export{} yang ilegal di script klasik');
});
