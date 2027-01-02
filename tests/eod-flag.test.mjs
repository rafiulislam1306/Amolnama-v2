import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isEodEnabled } from '../src/features/eod/eod-ui.js';

// Eric, 2027-01-02: Day Close + Month Setup ON by default for
// Admin/Manager/Owner. Only an explicit Settings OFF hides them;
// agents never see Manager Tools (center-menu role gate).
test('Day Close defaults ON; explicit Settings OFF hides it', () => {
  const state = fs.readFileSync('src/core/state.js', 'utf8');
  assert.match(state, /eodReconciliation: true/);
  const init = fs.readFileSync('src/core/app-init.js', 'utf8');
  assert.match(init, /gData\.dayCloseEnabled !== false/);
  const admin = fs.readFileSync('src/features/admin.js', 'utf8');
  assert.match(admin, /dayCloseEnabled: eodEnabled/);
  assert.match(admin, /eodEnabledInput\.checked = AppState\.eodReconciliation === true/);
  const loc = (search) => ({ search });
  assert.equal(isEodEnabled({}, loc(''), null), true);
  assert.equal(isEodEnabled({ eodReconciliation: true }, loc(''), null), true);
  assert.equal(isEodEnabled({ eodReconciliation: false }, loc(''), null), false);
  assert.equal(isEodEnabled({ eodReconciliation: false }, loc('?eod=1'), null), true);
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
