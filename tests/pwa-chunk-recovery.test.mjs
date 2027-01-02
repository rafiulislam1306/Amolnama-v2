import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isStaleChunkError } from '../src/utils/chunk-error.js';

const pwa = readFileSync(new URL('../src/features/pwa.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const handoverUi = readFileSync(new URL('../src/features/eod/handover-ui.js', import.meta.url), 'utf8');

test('stale chunk errors are recognised, ordinary errors are not', () => {
  assert.equal(isStaleChunkError(new Error('Failed to fetch dynamically imported module: https://x/assets/handover-store-Abc.js')), true);
  assert.equal(isStaleChunkError(new Error('Importing a module script failed.')), true);
  assert.equal(isStaleChunkError(new Error('permission-denied')), false);
  assert.equal(isStaleChunkError(null), false);
});

test('chunk recovery reloads once and never over unsaved work', () => {
  assert.match(pwa, /vite:preloadError/);
  assert.match(pwa, /unhandledrejection/);
  assert.match(pwa, /CHUNK_RELOAD_GUARD_MS/);
  assert.match(pwa, /hasDirtyInput\(\) \|\| recentlyReloaded/);
  assert.match(pwa, /showUpdateBanner\(true\)/);
});

test('service worker keeps previous build cache for open pages', () => {
  assert.match(sw, /const previous = ours\.filter/);
  assert.match(sw, /name !== previous/);
  assert.match(sw, /await caches\.match\(event\.request\)/);
  assert.match(sw, /return cached \|\| response/);
});

test('failed handover store import is not cached forever', () => {
  assert.match(handoverUi, /handover-store\.js'\)\.catch\(err => \{ storePromise = null; throw err; \}\)/);
});
