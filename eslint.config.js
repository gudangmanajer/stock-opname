/** Konfigurasi ESLint flat (ESLint 9/10). Jalankan: npm run lint */
const browserGlobals = {
  window: 'readonly', document: 'readonly', navigator: 'readonly', localStorage: 'readonly', sessionStorage: 'readonly',
  location: 'readonly', history: 'readonly', fetch: 'readonly', Blob: 'readonly', File: 'readonly', FileReader: 'readonly',
  FormData: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', Response: 'readonly', Request: 'readonly', Headers: 'readonly',
  AbortController: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly', crypto: 'readonly',
  btoa: 'readonly', atob: 'readonly', structuredClone: 'readonly', performance: 'readonly', requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly', setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  MutationObserver: 'readonly', IntersectionObserver: 'readonly', HTMLElement: 'readonly', Node: 'readonly', Event: 'readonly',
  CustomEvent: 'readonly', KeyboardEvent: 'readonly', MouseEvent: 'readonly', DOMParser: 'readonly', DOMPoint: 'readonly',
  getComputedStyle: 'readonly', matchMedia: 'readonly', alert: 'readonly', confirm: 'readonly', prompt: 'readonly',
  console: 'readonly', XMLHttpRequest: 'readonly', WebSocket: 'readonly', Notification: 'readonly', caches: 'readonly',
  indexedDB: 'readonly', IDBKeyRange: 'readonly', BroadcastChannel: 'readonly', Image: 'readonly', Audio: 'readonly',
  self: 'readonly', clients: 'readonly', skipWaiting: 'readonly', importScripts: 'readonly', serviceWorker: 'readonly',
  globalThis: 'readonly', Worker: 'readonly', ResizeObserver: 'readonly', AbortSignal: 'readonly', DOMException: 'readonly',
  BarcodeDetector: 'readonly', Camera: 'readonly',
};

const nodeGlobals = {
  process: 'readonly', Buffer: 'readonly', console: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
  setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
  fetch: 'readonly', Response: 'readonly', Request: 'readonly', Headers: 'readonly', AbortController: 'readonly',
  TextEncoder: 'readonly', TextDecoder: 'readonly', crypto: 'readonly', structuredClone: 'readonly', performance: 'readonly',
  globalThis: 'readonly', __dirname: 'readonly', Blob: 'readonly', File: 'readonly',
};

const sharedRules = {
  'no-unused-vars': ['error', { args: 'none', ignoreRestSiblings: true, caughtErrors: 'none', varsIgnorePattern: '^_' }],
  'no-undef': 'error',
  'no-var': 'error',
  'prefer-const': ['error', { destructuring: 'all' }],
  eqeqeq: ['warn', 'smart'],
  'no-implicit-globals': 'error',
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-script-url': 'error',
  'no-prototype-builtins': 'off',
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-constant-condition': ['error', { checkLoops: false }],
  'no-dupe-keys': 'error',
  'no-dupe-args': 'error',
  'no-unreachable': 'error',
  'no-fallthrough': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-template-curly-in-string': 'warn',
  'no-unsafe-negation': 'error',
  'valid-typeof': 'error',
  'no-loss-of-precision': 'error',
  'no-promise-executor-return': 'warn',
};

export default [
  { ignores: ['node_modules/**', 'vendor/**', 'app.js', 'sw.js', 'register-sw.js', 'fonts/**', 'icons/**', 'tests/.app.iife.js', '**/*.min.js'] },
  {
    files: ['src/**/*.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: browserGlobals },
    rules: sharedRules,
  },
  {
    files: ['scripts/**/*.mjs', 'eslint.config.js'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: nodeGlobals },
    rules: sharedRules,
  },
  {
    files: ['tests/**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...nodeGlobals, ...browserGlobals, document: 'readonly' } },
    rules: sharedRules,
  },
];
