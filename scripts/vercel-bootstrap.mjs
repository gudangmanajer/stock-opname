/**
 * Bootstrap build untuk Vercel.
 *
 * - Bila source lengkap ada (repo ter-link ke Git / upload penuh): menjalankan build biasa
 *   (`scripts/build.mjs`: tailwind, esbuild, vendor, fonts, sw.js) lalu menyalin artefak ke `dist/`.
 * - Bila hanya sebagian file yang diunggah (repo belum ter-link ke GitHub App): mengunduh tarball
 *   repo publik di GitHub untuk ref `SO_DEPLOY_REF` (default `main`) lalu menyalin artefak build
 *   yang sudah di-commit (index.html, app.js, styles.css, fonts/, icons/, vendor/, sw.js, …) ke `dist/`.
 *
 * Vercel lalu menyajikan `dist/` sebagai situs statis (outputDirectory: "dist").
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const REPO = process.env.SO_DEPLOY_REPO || 'gudangmanajer/stock-opname';
const REF = process.env.SO_DEPLOY_REF || 'main';
const OUT = join(process.cwd(), process.env.SO_OUT_DIR || 'dist');
const root = process.cwd();

// Artefak build yang di-commit ke repo (berkas root + direktori aset).
const ART = [
  'index.html', 'config.js', 'register-sw.js', 'app.js', 'styles.css', 'fonts.css',
  'manifest.webmanifest', 'sw.js', 'vendor/xlsx.js',
];
const DIRS = ['icons', 'fonts'];

const log = (...a) => console.log('[vercel-bootstrap]', ...a);

function copyArtifacts(fromDir) {
  mkdirSync(OUT, { recursive: true });
  let copied = 0;
  for (const f of ART) {
    const src = join(fromDir, f);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(join(OUT, f)), { recursive: true });
    cpSync(src, join(OUT, f));
    copied += 1;
  }
  for (const d of DIRS) {
    const src = join(fromDir, d);
    if (!existsSync(src)) continue;
    cpSync(src, join(OUT, d), { recursive: true });
    copied += 1;
  }
  return copied;
}

function verify() {
  for (const f of ['index.html', 'app.js', 'styles.css', 'sw.js', 'config.js', 'manifest.webmanifest']) {
    if (!existsSync(join(OUT, f))) throw new Error(`artefak wajib tidak ada di dist/: ${f}`);
  }
  log(readFileSync(join(OUT, 'sw.js'), 'utf8').split('\n')[1]);
}

if (existsSync(join(root, 'src', 'app.js')) && existsSync(join(root, 'scripts', 'build.mjs')) && existsSync(join(root, 'node_modules', 'esbuild'))) {
  log('source lengkap tersedia -> menjalankan build biasa');
  await import('./build.mjs');
  const copied = copyArtifacts(root);
  verify();
  log(`selesai: ${copied} artefak dibangun & disalin ke dist/`);
} else {
  const url = `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${REF}`;
  log(`mengunduh ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`gagal mengunduh tarball repo (${res.status})`);
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
  const stage = mkdtempSync(join(tmpdir(), 'so-src-'));

  let off = 0;
  let pax = null;
  let copied = 0;
  const nul = String.fromCharCode(0);
  const cut = (buf) => {
    const s = buf.toString('utf8');
    const i = s.indexOf(nul);
    return i >= 0 ? s.slice(0, i) : s;
  };
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name0 = cut(h.subarray(0, 100));
    const size = parseInt(cut(h.subarray(124, 136)).trim() || '0', 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    const prefix = cut(h.subarray(345, 500));
    const start = off + 512;
    const data = tar.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      // PAX extended header: baris berformat "<panjang> path=<nama>\n"
      const text = data.toString('utf8');
      const at = text.indexOf(' path=');
      if (at >= 0) {
        const rest = text.slice(at + 6);
        const nl = rest.indexOf(String.fromCharCode(10));
        pax = nl >= 0 ? rest.slice(0, nl) : rest;
      } else {
        pax = null;
      }
      continue;
    }
    if (type !== '0' && type !== nul) { pax = null; continue; }
    const full = pax || (prefix ? `${prefix}/${name0}` : name0);
    pax = null;
    const rel = full.split('/').slice(1).join('/');
    if (!ART.includes(rel) && !DIRS.some((d) => rel.startsWith(`${d}/`))) continue;
    const dest = join(stage, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(data));
    copied += 1;
  }
  if (!copied) throw new Error('tidak ada artefak yang tersalin dari tarball');
  const n = copyArtifacts(stage);
  verify();
  log(`selesai: ${copied} file tarball -> ${n} artefak di dist/ dari ${REPO}@${REF}`);
}
