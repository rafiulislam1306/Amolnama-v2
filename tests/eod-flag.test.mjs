import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Phase 1 reversibility contract: flag OFF = today's app.
test('EOD flag defaults OFF in state and root starts hidden', () => {
  const state = fs.readFileSync('src/core/state.js', 'utf8');
  assert.match(state, /eodReconciliation: false/);
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="eod-reconciliation-root" style="display: none;"/);
});

test('EOD UI has no write paths in Phase 1', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  for (const banned of ['setDoc', 'updateDoc', 'addDoc', 'deleteDoc', 'writeBatch', 'runTransaction']) {
    assert.ok(!ui.includes(banned), `Phase 1 must not use ${banned}`);
  }
  assert.match(ui, /disabled title="Phase 2"/);
  assert.match(ui, /disabled title="Phase 4"/);
});
