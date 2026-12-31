import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Reversibility contract: flag OFF = today's app (Phase 1 + Phase 2).
test('EOD flag defaults OFF in state and root starts hidden', () => {
  const state = fs.readFileSync('src/core/state.js', 'utf8');
  assert.match(state, /eodReconciliation: false/);
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="eod-reconciliation-root" style="display: none;"/);
});

test('EOD writes live only in the lazy Phase 2 store; Final Submit enabled in Phase 4', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  for (const banned of ['setDoc', 'updateDoc', 'addDoc', 'deleteDoc', 'writeBatch', 'runTransaction']) {
    assert.ok(!ui.includes(banned), `always-loaded eod-ui must not use ${banned}`);
  }
  assert.ok(ui.includes("import('./modify-store.js')"));
  assert.ok(!ui.includes('disabled title="Phase 2"'), 'Phase 2 modify is enabled');
  assert.match(ui, /data-eod-submit/); // Phase 4 Final Submit enabled
  assert.ok(!ui.includes('disabled title="Phase 4"'), 'Phase 4 submit is enabled');
});
