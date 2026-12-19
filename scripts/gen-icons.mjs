/**
 * Generate ikon aplikasi (PNG) dengan sharp — tanpa aset biner dari luar.
 * Logo: kotak biru gradasi dengan simbol clipboard + centang putih.
 */
import sharp from 'sharp';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const outDir = join(root, 'icons');
mkdirSync(outDir, { recursive: true });

function svg(size, { maskable = false } = {}) {
  const pad = maskable ? size * 0.2 : size * 0.16;
  const inner = size - pad * 2;
  const r = size * 0.22;
  const clipSize = inner * 0.62;
  const clipX = size / 2 - clipSize / 2;
  const clipY = size / 2 - clipSize / 2 + inner * 0.04;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2563eb"/>
      <stop offset="1" stop-color="#1e40af"/>
    </linearGradient>
  </defs>
  <rect width="${size}" height="${size}" rx="${maskable ? 0 : r}" fill="url(#bg)"/>
  <rect x="${clipX}" y="${clipY}" width="${clipSize}" height="${clipSize * 1.15}" rx="${clipSize * 0.14}" fill="#ffffff" opacity="0.96"/>
  <rect x="${size / 2 - clipSize * 0.26}" y="${clipY - clipSize * 0.11}" width="${clipSize * 0.52}" height="${clipSize * 0.24}" rx="${clipSize * 0.09}" fill="#dbeafe"/>
  <path d="M ${clipX + clipSize * 0.24} ${clipY + clipSize * 0.62} l ${clipSize * 0.16} ${clipSize * 0.17} l ${clipSize * 0.36} ${-clipSize * 0.38}"
        stroke="#2563eb" stroke-width="${clipSize * 0.11}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
}

async function render(size, file, opts = {}) {
  await sharp(Buffer.from(svg(size, opts))).png().toFile(join(outDir, file));
}

await render(192, 'icon-192.png');
await render(512, 'icon-512.png');
await render(512, 'icon-512-maskable.png', { maskable: true });
await render(32, 'favicon.png');
writeFileSync(join(outDir, 'icon.svg'), svg(512));
console.log('[icons] icon-192, icon-512, icon-512-maskable, favicon, icon.svg dibuat');
