/** Helper: muat index.html + app.js (bundle) ke happy-dom dengan storage bersih. */
import { Window } from 'happy-dom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT = root;

export function html() {
  return readFileSync(join(root, 'index.html'), 'utf8')
    .replace(/<link[^>]*>/g, '')
    .replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/g, '');
}

export async function loadApp({ storage = null, demo = false, saved = null } = {}) {
  const window = new Window({
    url: 'https://localhost/index.html',
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableJavaScriptEvaluation: false,
    },
  });
  const { document } = window;
  document.write(html());
  document.close();

  const store = new Map(Object.entries(saved || {}));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear(),
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; },
  };
  Object.defineProperty(window, 'localStorage', { value: localStorage, configurable: true });
  window.confirm = () => true;
  window.prompt = () => null;
  window.SO_DEMO_MODE = demo;
  window.SO_DEBUG = true;
  window.Blob = globalThis.Blob;
  window.__lastBlob = null;
  globalThis.URL.createObjectURL = (blob) => { window.__lastBlob = blob; return 'blob:mock'; };
  globalThis.URL.revokeObjectURL = () => {};

  // Expose globals yang dipakai app.js
  for (const k of ['window', 'document', 'navigator', 'localStorage', 'HTMLElement', 'Node', 'MutationObserver',
    'requestAnimationFrame', 'cancelAnimationFrame', 'CustomEvent', 'Event', 'KeyboardEvent', 'MouseEvent',
    'getComputedStyle', 'location', 'history', 'DOMParser', 'FormData', 'File', 'FileReader']) {
    if (!(k in window)) continue;
    try { Object.defineProperty(globalThis, k, { value: window[k], configurable: true, writable: true }); } catch { /* ignore */ }
  }
  globalThis.window = window;
  globalThis.document = document;
  globalThis.navigator = window.navigator;
  globalThis.localStorage = localStorage;
  globalThis.MutationObserver = window.MutationObserver;
  globalThis.Node = window.Node;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.location = window.location;

  // Bundle IIFE dibangun on-demand dari src/app.js agar selalu mengikuti kode terbaru.
  const esbuild = await import('esbuild');
  const built = await esbuild.build({
    entryPoints: [join(root, 'src/app.js')], bundle: true, format: 'iife', target: ['es2020'],
    write: false, minify: false, external: ['*/vendor/xlsx.js'],
    define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error',
  });
  const code = built.outputFiles[0].text;
  // eslint-disable-next-line no-new-func
  const fn = new Function('window', 'document', 'navigator', 'localStorage', 'location', 'Blob', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', code + '\n;');
  fn(window, document, window.navigator, localStorage, window.location, globalThis.Blob, window.MutationObserver,
     (cb) => setTimeout(cb, 0), (id) => clearTimeout(id), window.getComputedStyle.bind(window));

  await wait(60);
  const fire = (el, type) => el.dispatchEvent(new window.MouseEvent(type, { bubbles: true }));
  return { window, document, store, localStorage, click: (el) => fire(el, 'click'), change: (el) => fire(el, 'change'), wait: (ms) => wait(ms) };
}

export function wait(ms = 30) {
  return new Promise((r) => { setTimeout(r, ms); });
}

export function qs(scope, sel) {
  return scope.querySelector(sel);
}

export function qsa(scope, sel) {
  return Array.from(scope.querySelectorAll(sel));
}

export function type(el, value) {
  el.value = value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('input', { bubbles: true }));
}

export function click(el) {
  el.dispatchEvent(new el.ownerDocument.defaultView.MouseEvent('click', { bubbles: true }));
}
