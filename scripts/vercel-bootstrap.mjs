/**
 * Bootstrap build untuk Vercel ketika project belum ter-link ke GitHub App.
 *
 * Alur normal: `npm run build` (gen-icons + scripts/build.mjs: tailwind, esbuild, vendor,
 * fonts, sw.js). Bila deployment dikirim tanpa seluruh source, script ini mengunduh tarball
 * repo publik di GitHub untuk ref tertentu (`SO_DEPLOY_REF`, default `main`) lalu menyalin
 * artefak build yang sudah di-commit (app.js, styles.css, fonts/, icons/, vendor/, sw.js, …)
 * ke direktori kerja — Vercel menyajikannya sebagai situs statis.
 *
 * Jika source lengkap tersedia (mis. setelah ter-link ke GitHub), script ini menjalankan
 * build lokal biasa (`scripts/build.mjs`) sehingga hasilnya identik dengan `npm run build`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const REPO = process.env.SO_DEPLOY_REPO || 'gudangmanajer/stock-opname';
const REF = process.env.SO_DEPLOY_REF || 'main';
const root = process.cwd();

// Artefak build yang di-commit ke repo (berkas root + direktori aset).
const ART = [
  'index.html', 'config.js', 'register-sw.js', 'app.js', 'styles.css', 'fonts.css',
  'manifest.webmanifest', 'sw.js', 'vendor/xlsx.js',
];
const DIRS = ['icons/', 'fonts/'];

const log = (...a) => console.log('[vercel-bootstrap]', ...a);

if (existsSync(join(root, 'src', 'app.js')) && existsSync(join(root, 'scripts', 'build.mjs'))) {
  log('source lengkap tersedia -> menjalankan build biasa');
  await import('./build.mjs');
} else {
  const url = `https://codeload.github.com/${REPO}/tar.gz/refs/heads/${REF}`;
  log(`mengunduh ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`gagal mengunduh tarball repo (${res.status})`);
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));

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
      const m = data.toString('utf8').match(/[0-9]+ path=([^\n]*)\n/);
      pax = m ? m[1] : null;
      continue;
    }
    if (type !== '0' && type !== nul) { pax = null; continue; }
    const full = pax || (prefix ? `${prefix}/${name0}` : name0);
    pax = null;
    const rel = full.split('/').slice(1).join('/');
    if (!ART.includes(rel) && !DIRS.some((d) => rel.startsWith(d))) continue;
    const dest = join(root, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(data));
    copied += 1;
  }
  if (!copied) throw new Error('tidak ada artefak yang tersalin dari tarball');
  for (const f of ['index.html', 'app.js', 'styles.css', 'sw.js']) {
    if (!existsSync(join(root, f))) throw new Error(`artefak wajib tidak ada: ${f}`);
  }
  log(`selesai: ${copied} file artefak disalin dari ${REPO}@${REF}`);
  log(readFileSync(join(root, 'sw.js'), 'utf8').split('\n')[1]);
}
