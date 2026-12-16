// ESLint flat config (ESLint >= 9).
//
// Pragmatic ruleset for this codebase: catch broken references (no-undef)
// and dangerous constructs (eval) as errors, while legacy style issues
// (unused vars, loose equality) are warnings so lint stays green and can
// be tightened incrementally. Inline `onclick` handlers in index.html are
// NOT covered by ESLint; the window bridge in src/main.js remains the
// contract for those until event delegation replaces it.

// Browser globals used across src/. Hand-listed to avoid adding the
// `globals` package as a direct dependency for config alone.
const browserGlobals = {
  window: 'readonly',
  document: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  history: 'readonly',
  screen: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  indexedDB: 'readonly',
  caches: 'readonly',
  console: 'readonly',
  alert: 'readonly',
  confirm: 'readonly',
  prompt: 'readonly',
  fetch: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  queueMicrotask: 'readonly',
  matchMedia: 'readonly',
  getComputedStyle: 'readonly',
  addEventListener: 'readonly',
  removeEventListener: 'readonly',
  dispatchEvent: 'readonly',
  postMessage: 'readonly',
  open: 'readonly',
  close: 'readonly',
  print: 'readonly',
  scrollTo: 'readonly',
  innerWidth: 'readonly',
  innerHeight: 'readonly',
  devicePixelRatio: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  FormData: 'readonly',
  Headers: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  MutationObserver: 'readonly',
  IntersectionObserver: 'readonly',
  ResizeObserver: 'readonly',
  CustomEvent: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  HTMLElement: 'readonly',
  HTMLInputElement: 'readonly',
  Element: 'readonly',
  Node: 'readonly',
  Image: 'readonly',
  Audio: 'readonly',
  Worker: 'readonly',
  BroadcastChannel: 'readonly',
  MessageChannel: 'readonly',
  Notification: 'readonly',
  crypto: 'readonly',
  performance: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  structuredClone: 'readonly',
  // Legacy CDN global from index.html. reports.js is migrating to a
  // dynamic `import('html2pdf.js')`; remove this entry once that lands
  // and the CDN <script> tags are gone.
  html2pdf: 'readonly',
};

// Node globals used by scripts/, tests/ and root config files.
const nodeGlobals = {
  process: 'readonly',
  Buffer: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  global: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  structuredClone: 'readonly',
  fetch: 'readonly',
  console: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  crypto: 'readonly',
  performance: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
};

const sharedRules = {
  'no-undef': 'error',
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-unused-vars': [
    'warn',
    {
      args: 'after-used',
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      caughtErrors: 'none',
    },
  ],
  eqeqeq: ['warn', 'always', { null: 'ignore' }],
};

export default [
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    files: ['src/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: browserGlobals,
    },
    rules: sharedRules,
  },
  {
    files: ['scripts/**/*.js', 'tests/**/*.mjs', 'vite.config.js', 'eslint.config.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...nodeGlobals, ...browserGlobals },
    },
    rules: sharedRules,
  },
];
