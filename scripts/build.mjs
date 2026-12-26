/**
 * Build script:
 * 1. Tailwind CSS -> styles.css (dari src/styles.css, tanpa CDN)
 * 2. esbuild bundle src/app.js -> app.js (termasuk supabase-js & lucide subset)
 * 3. Salin vendor xlsx (dimuat lazy hanya saat import Excel) -> vendor/xlsx.js
 * 4. Salin font Inter (latin 400-800) -> fonts/
 * 5. Generate manifest.webmanifest + service worker sw.js (precache daftar aset)
 */
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, existsSync, readdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const root = process.cwd();
const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');

function log(...a) { console.log('[build]', ...a); }

function runTailwind() {
  const cli = join(root, 'node_modules', '.bin', 'tailwindcss');
  execFileSync(cli, ['-i', 'src/styles.css', '-o', 'styles.css', '--minify'], { stdio: 'inherit' });
  log('Tailwind CSS -> styles.css');
}

async function bundleApp() {
  const opts = {
    entryPoints: ['src/app.js'],
    bundle: true,
    // WAJIB iife: index.html memuat app.js sebagai <script defer src> (script klasik).
    // Format esm menyisakan pernyataan `export{}` -> SyntaxError di browser dan app tidak boot.
    format: 'iife',
    target: ['es2020'],
    outfile: 'app.js',
    minify: !watch,
    sourcemap: false,
    legalComments: 'none',
    external: ['*/vendor/xlsx.js'],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'info',
  };
  if (watch) {
    const ctx = await esbuild.context(opts);
    await ctx.watch();
    log('esbuild watching…');
    return;
  }
  await esbuild.build(opts);
  log('app.js bundled');
}

function verifyClassicBundle() {
  const code = readFileSync(join(root, 'app.js'), 'utf8');
  try {
    // Hanya di-parse, tidak dijalankan: memastikan tidak ada `export`/`import` tingkat atas
    // yang ilegal pada script klasik (persis seperti yang dilakukan browser).
    // eslint-disable-next-line no-new-func
    new Function(code);
  } catch (err) {
    throw new Error(`app.js tidak bisa dimuat sebagai script klasik: ${err.message}`);
  }
  log('app.js lolos parse sebagai script klasik');
}

function copyVendor() {
  mkdirSync(join(root, 'vendor'), { recursive: true });
  const xlsx = join(root, 'node_modules', 'xlsx', 'dist', 'xlsx.full.min.js');
  if (existsSync(xlsx)) {
    copyFileSync(xlsx, join(root, 'vendor', 'xlsx.js'));
    log('vendor/xlsx.js copied');
  }

  mkdirSync(join(root, 'fonts'), { recursive: true });
  const fontDir = join(root, 'node_modules', '@fontsource', 'inter', 'files');
  if (existsSync(fontDir)) {
    for (const f of readdirSync(fontDir)) {
      if (/^inter-latin-(400|500|600|700|800)-normal\.woff2$/.test(f)) {
        copyFileSync(join(fontDir, f), join(root, 'fonts', f));
      }
    }
    writeFileSync(join(root, 'fonts.css'), buildFontCss());
    log('fonts copied + fonts.css generated');
  }
}

function buildFontCss() {
  const weights = [400, 500, 600, 700, 800];
  return weights.map((w) => `@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: ${w};
  font-display: swap;
  src: url('./fonts/inter-latin-${w}-normal.woff2') format('woff2');
}`).join('\n') + '\n';
}

function assetManifest() {
  const assets = [];
  const walk = (dir, rel = '') => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || name === 'node_modules') continue;
      const full = join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      if (statSync(full).isDirectory()) walk(full, relPath);
      else assets.push(relPath);
    }
  };
  for (const f of ['index.html', 'styles.css', 'fonts.css', 'app.js', 'register-sw.js', 'config.js', 'manifest.webmanifest']) {
    if (existsSync(join(root, f))) assets.push(f);
  }
  // Direktori relatif nama file (prefix 'fonts/' dst.) agar URL presisi setelah di-resolve terhadap scope SW.
  for (const dir of ['fonts', 'icons', 'vendor']) {
    if (existsSync(join(root, dir))) walk(join(root, dir), dir);
  }
  return Array.from(new Set(assets));
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 8);
}

function generateManifest() {
  const manifest = {
    name: 'Stock Opname Mobile App',
    short_name: 'Stock Opname',
    description: 'Aplikasi stock opname offline-first: hitung fisik, verifikasi selisih, audit log.',
    start_url: './index.html',
    scope: './',
    display: 'standalone',
    orientation: 'portrait',
    background_color: '#f8fafc',
    theme_color: '#1d4ed8',
    lang: 'id',
    icons: [
      { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: './icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
  writeFileSync(join(root, 'manifest.webmanifest'), `${JSON.stringify(manifest, null, 2)}\n`);
  log('manifest.webmanifest generated');
}

function generateServiceWorker() {
  const assets = assetManifest();
  const version = createHash('sha256')
    .update(assets.map((a) => `${a}:${existsSync(join(root, a)) ? hashFile(join(root, a)) : ''}`).join('|'))
    .digest('hex')
    .slice(0, 12);

  const sw = `/* Service worker Stock Opname — auto-generated saat build, jangan diedit manual. */
const CACHE = 'so-cache-${version}';
const ASSETS = ${JSON.stringify(assets, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS.map((a) => new URL(a, self.registration.scope).href)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Terima perintah dari halaman untuk langsung mengaktifkan versi baru (tombol "Muat ulang").
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Jangan cache request ke Supabase / backend API.
  if (url.origin !== self.location.origin) return;
  // Navigasi (HTML) → network-first agar update build langsung terlihat; aset statis → cache-first.
  const isNavigation = req.mode === 'navigate';
  event.respondWith(
    (isNavigation
      ? fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      }).catch(async () => (await caches.match(req)) || caches.match(new URL('index.html', self.registration.scope).href))
      : caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.status === 200 && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        });
      }))
  );
});
`;
  writeFileSync(join(root, 'sw.js'), sw);
  log(`sw.js generated (cache ${version}, ${assets.length} aset)`);
}

async function main() {
  mkdirSync(join(root, 'icons'), { recursive: true });
  runTailwind();
  await bundleApp();
  if (!watch) verifyClassicBundle();
  copyVendor();
  generateManifest();
  generateServiceWorker();
  log('build selesai');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
