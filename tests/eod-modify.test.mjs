import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  actionsForRow, addPrefill, applyPlanToLocal, auditPath, buildAuditRecord,
  buildSnapshot, canModifyTx, candidateTxs, catalogItemForCanonical,
  dateKeyOf, defaultModifyTx, idempotencyKey, isModifiableRow,
  modifyPrefill, nextIdempotencyKey, planAdd, planDelete, planModify,
  planUndo, resolveAgent, snapshotGate, snapshotPath, splitForModify,
  staleCheck, touchedEntryState, undoKey, undoStaleCheck, validateReason
} from '../src/features/eod/modify.js';
import { matchDay } from '../src/features/eod/matching.js';

const row = (over = {}) => ({
  agent: 'Sumon', slug: 'sumon', item: 'Djuice', status: 'missing-entry',
  reportQty: 3, reportAmount: 1200, appQty: 0, appAmount: 0,
  qtyDelta: -3, amountDelta: -1200, ...over
});
const tx = (over = {}) => ({
  docId: 'tx_1', id: 1, type: 'Item', name: 'Djuice', trackAs: 'Djuice',
  cat: 'new-sim', qty: 2, amount: 800, payment: 'Cash', cashAmt: 800,
  mfsAmt: 0, isDeleted: false, dateStr: '30/12/2026', time: '11:00',
  deskId: 'desk_sumon', sessionId: 'sess_desk_sumon_30_12_2026',
  agentId: 'uid-sumon', agentName: 'Sumon', ...over
});

test('modifiable rows: only missing/extra/qty/amount, never excluded/report-only/app-only/unmapped/matched', () => {
  for (const status of ['missing-entry', 'extra-entry', 'qty-diff', 'amount-diff']) {
    assert.ok(isModifiableRow(row({ status })), status);
  }
  for (const status of ['matched', 'report-only', 'app-only', 'excluded-info', 'unmapped-agent']) {
    assert.ok(!isModifiableRow(row({ status })), status);
    assert.deepEqual(actionsForRow(row({ status })), []);
  }
  assert.ok(!isModifiableRow(row({ item: 'Deactivation' })));
  assert.ok(!isModifiableRow(row({ item: 'My SIM' })));
  assert.ok(!isModifiableRow(row({ item: 'Ownership Transfer FOC' })));
});

test('actions per row status and direction', () => {
  assert.deepEqual(actionsForRow(row()), ['add']);
  assert.deepEqual(actionsForRow(row({ status: 'extra-entry', reportQty: 0, appQty: 2 })), ['delete']);
  assert.deepEqual(actionsForRow(row({ status: 'qty-diff', appQty: 1 })), ['add', 'modify']);
  assert.deepEqual(actionsForRow(row({ status: 'qty-diff', reportQty: 1, appQty: 3 })), ['modify', 'delete']);
  assert.deepEqual(actionsForRow(row({ status: 'amount-diff', appQty: 3, appAmount: 1000 })), ['modify']);
  assert.deepEqual(actionsForRow(row({
    item: 'ERS', status: 'amount-diff', reportQty: 5, appQty: 4, reportAmount: 2000, appAmount: 1500
  })), ['add', 'modify']);
  assert.deepEqual(actionsForRow(row({
    item: 'ERS', status: 'amount-diff', reportQty: 4, appQty: 5, reportAmount: 1500, appAmount: 2000
  })), ['modify', 'delete']);
});

test('reason required, short, bounded; undo defaults', () => {
  assert.equal(validateReason('').ok, false);
  assert.equal(validateReason('  ').error, 'Reason is required.');
  assert.equal(validateReason('ab').ok, false);
  assert.equal(validateReason('x'.repeat(121)).ok, false);
  assert.deepEqual(validateReason('  missed entry  '), { ok: true, reason: 'missed entry' });
  assert.deepEqual(validateReason('', { required: false }), { ok: true, reason: 'Undo' });
});

test('add plan + prefill: exact gap, ERS amount-only, payment split', () => {
  assert.deepEqual(addPrefill(row()), { qty: 3, amount: 1200 });
  const plan = planAdd({ row: row(), qty: 3, amount: 1200, payment: 'MFS' });
  assert.ok(plan.ok);
  assert.equal(plan.cashAmt, 0);
  assert.equal(plan.mfsAmt, 1200);
  assert.deepEqual(plan.before, { q: 0, a: 0 });
  assert.deepEqual(plan.after, { q: 3, a: 1200, c: 0, m: 1200 });
  const ersRow = row({ item: 'ERS', reportQty: 5, reportAmount: 2029, appQty: 0, appAmount: 0 });
  assert.deepEqual(addPrefill(ersRow), { qty: 1, amount: 2029 });
  assert.equal(planAdd({ row: ersRow, qty: 9, amount: 2029 }).qty, 1);
  assert.equal(planAdd({ row: ersRow, qty: 1, amount: 0 }).ok, false);
  assert.equal(planAdd({ row: row(), qty: 0, amount: 10 }).ok, false);
  assert.equal(planAdd({ row: row(), qty: 1.5, amount: 10 }).ok, false);
  assert.equal(planAdd({ row: row({ status: 'matched' }), qty: 1, amount: 10 }).ok, false);
});

test('modify plan: prefill closes gap, no-change blocked, split ratio preserved', () => {
  const r = row({ status: 'qty-diff', appQty: 2, appAmount: 800 });
  assert.deepEqual(modifyPrefill(r, tx()), { qty: 3, amount: 1200 });
  const plan = planModify({ row: r, tx: tx(), qty: 3, amount: 1200 });
  assert.ok(plan.ok);
  assert.deepEqual(plan.before, { q: 2, a: 800, c: 800, m: 0 });
  assert.deepEqual(plan.after, { q: 3, a: 1200, c: 1200, m: 0 });
  assert.equal(planModify({ row: r, tx: tx(), qty: 2, amount: 800 }).error,
    'No change. Edit quantity or amount first.');
  const splitTx = tx({ payment: 'Split', cashAmt: 300, mfsAmt: 500 });
  assert.deepEqual(splitForModify(splitTx, 1200), { payment: 'Split', cashAmt: 450, mfsAmt: 750 });
  assert.deepEqual(splitForModify(tx({ payment: 'MFS', cashAmt: 0, mfsAmt: 800 }), 900),
    { payment: 'MFS', cashAmt: 0, mfsAmt: 900 });
});

test('delete plan: soft-delete after-state', () => {
  const r = row({ status: 'extra-entry', reportQty: 0, reportAmount: 0, appQty: 2, appAmount: 800 });
  const plan = planDelete({ row: r, tx: tx() });
  assert.ok(plan.ok);
  assert.deepEqual(plan.after, { q: 0, a: 0, del: true });
});

test('candidates: live sale entries for agent+item only; Pair SIM weight', () => {
  const list = [
    tx(), tx({ docId: 'tx_2', isDeleted: true }),
    tx({ docId: 'tx_3', agentName: 'Rakiba', agentId: 'uid-rakiba' }),
    tx({ docId: 'tx_4', type: 'transfer_out' }),
    tx({ docId: 'tx_5', name: 'Skitto', trackAs: 'Skitto' }),
    tx({ docId: 'tx_6', dateStr: '29/12/2026' })
  ];
  assert.deepEqual(candidateTxs(row(), list, '30/12/2026').map(t => t.docId), ['tx_1']);
  const pairRow = row({ item: 'No. 1 Plan', status: 'qty-diff', reportQty: 5, appQty: 4, reportAmount: 2000, appAmount: 1600 });
  const pair = tx({ docId: 'tx_p', name: 'Pair SIM', qty: 2, amount: 1600 });
  const plain = tx({ docId: 'tx_n', name: 'No. 1 Plan', trackAs: 'No. 1 Plan', qty: 1, amount: 400 });
  assert.equal(defaultModifyTx(pairRow, [pair, plain]).docId, 'tx_n');
});

test('agent resolution: day entry desk/session, users fallback, unresolved blocks', () => {
  const fromDay = resolveAgent(row(), [tx()], [], '30/12/2026');
  assert.equal(fromDay.agentId, 'uid-sumon');
  assert.equal(fromDay.deskId, 'desk_sumon');
  assert.equal(fromDay.source, 'day-entry');
  const fromUsers = resolveAgent(row(), [], [{ uid: 'u1', nickname: 'Sumon' }], '30/12/2026');
  assert.equal(fromUsers.agentId, 'u1');
  assert.equal(fromUsers.deskId, null);
  assert.equal(resolveAgent(row(), [], [], '30/12/2026').agentId, null);
  // anjam alias: row agent Shovon resolves from Shovon entries
  const shovon = resolveAgent(row({ agent: 'Shovon' }),
    [tx({ agentName: 'Shovon', agentId: 'uid-shovon' })], [], '30/12/2026');
  assert.equal(shovon.agentId, 'uid-shovon');
});

test('catalog mapping: canonical to app item, live catalog wins, unknown blocked', () => {
  assert.equal(catalogItemForCanonical('Regular Kit').name, 'Regular Replacement');
  assert.equal(catalogItemForCanonical('Regular Kit').trackAs, 'Regular Kit');
  assert.equal(catalogItemForCanonical('ERS').type, 'ERS');
  assert.equal(catalogItemForCanonical('Death ToF').name, 'Death TOF');
  const live = catalogItemForCanonical('Djuice', { x: { name: 'Djuice', trackAs: 'Djuice', cat: 'new-sim', price: 450 } });
  assert.equal(live.price, 450);
  assert.ok(live.inCatalog);
  assert.equal(catalogItemForCanonical('Unknown Widget'), null);
});

test('canModifyTx mirrors permissions, stricter for EOD', () => {
  assert.ok(canModifyTx(tx(), { role: 'manager', uid: 'other' }).ok);
  assert.ok(canModifyTx(tx(), { role: 'owner', uid: 'other' }).ok);
  assert.equal(canModifyTx(tx(), { role: 'user', uid: 'other' }).ok, false);
  assert.ok(canModifyTx(tx(), { role: 'user', uid: 'uid-sumon' }).ok);
  assert.equal(canModifyTx(tx({ type: 'transfer_out' }), { role: 'admin', uid: 'a' }).ok, false);
  assert.equal(canModifyTx(tx({ type: 'adjustment' }), { role: 'admin', uid: 'a' }).ok, false);
  assert.equal(canModifyTx(tx({ isDeleted: true }), { role: 'admin', uid: 'a' }).ok, false);
  assert.equal(canModifyTx(tx({ isOffline: true }), { role: 'admin', uid: 'a' }).ok, false);
});

test('idempotency: deterministic, changes with before-values, redo suffix', () => {
  const plan = planAdd({ row: row(), qty: 3, amount: 1200 });
  const k1 = idempotencyKey({ dateStr: '30/12/2026', row: row(), plan });
  const k2 = idempotencyKey({ dateStr: '30/12/2026', row: row(), plan });
  assert.equal(k1, k2);
  assert.match(k1, /^eod_[a-z0-9]+$/);
  const afterFirst = row({ appQty: 3, appAmount: 1200 });
  assert.notEqual(idempotencyKey({ dateStr: '30/12/2026', row: afterFirst, plan }), k1);
  assert.notEqual(idempotencyKey({ dateStr: '29/12/2026', row: row(), plan }), k1);
  assert.equal(nextIdempotencyKey(k1, []), k1);
  assert.equal(nextIdempotencyKey(k1, [k1]), `${k1}_r1`);
  assert.equal(nextIdempotencyKey(k1, [k1, `${k1}_r1`]), `${k1}_r2`);
  assert.equal(undoKey(k1), `undo_${k1}`);
});

test('audit + snapshot shapes are compact; paths under reconciliations/{date}', () => {
  const plan = planAdd({ row: row(), qty: 3, amount: 1200 });
  const audit = buildAuditRecord({
    dateStr: '30/12/2026', plan, reason: 'missed entry',
    actor: { uid: 'u-admin', name: 'Rafi', role: 'admin' },
    txDocId: 'tx_eod_x', key: 'eod_x', at: '2026-12-31T10:00:00.000Z'
  });
  assert.equal(audit.act, 'add');
  assert.equal(audit.by.role, 'admin');
  assert.equal(audit.tx, 'tx_eod_x');
  assert.ok(JSON.stringify(audit).length < 400, 'audit stays small for Spark');
  assert.equal(dateKeyOf('30/12/2026'), '2026-12-30');
  assert.equal(snapshotPath('30/12/2026'), 'reconciliations/2026-12-30/snapshots/pre');
  assert.equal(auditPath('30/12/2026', 'eod_x'), 'reconciliations/2026-12-30/audit/eod_x');
  const snap = buildSnapshot({
    dateStr: '30/12/2026',
    match: { rows: [row(), row({ agent: 'Rakiba', item: 'ERS', status: 'matched' })] },
    actor: { uid: 'u', name: 'Rafi', role: 'admin' }, at: '2026-12-31T10:00:00.000Z'
  });
  assert.equal(snap.agg.length, 2);
  assert.deepEqual(snap.touched, {});
  assert.ok(!('transactions' in snap), 'no full day copy in snapshot');
  const touched = touchedEntryState(tx());
  assert.equal(touched.q, 2);
  assert.equal(touched.deskId, 'desk_sumon');
});

test('snapshot gate: exists or write-ok proceeds, failure hard-blocks', () => {
  assert.ok(snapshotGate({ exists: true }).ok);
  assert.ok(snapshotGate({ exists: false, writeOk: true }).ok);
  const denied = snapshotGate({ exists: false, writeOk: false, error: { code: 'permission-denied' } });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /Nothing was changed/);
  assert.match(denied.error, /rules/i);
  assert.equal(snapshotGate({}).ok, false);
});

test('undo inverse + stale checks', () => {
  const addAudit = { key: 'eod_1', act: 'add', agent: 'Sumon', item: 'Djuice', tx: 'tx_eod_1', before: { q: 0, a: 0 }, after: { q: 3, a: 1200, c: 1200, m: 0 } };
  const undoAdd = planUndo(addAudit);
  assert.equal(undoAdd.inverse, 'delete');
  assert.ok(undoStaleCheck(addAudit, tx({ qty: 3, amount: 1200 })).ok);
  assert.equal(undoStaleCheck(addAudit, tx({ qty: 2, amount: 800 })).ok, false);
  const delAudit = { ...addAudit, key: 'eod_2', act: 'delete', before: { q: 2, a: 800 }, after: { q: 0, a: 0, del: true } };
  assert.equal(planUndo(delAudit).inverse, 'restore');
  assert.ok(undoStaleCheck(delAudit, tx({ isDeleted: true })).ok);
  assert.equal(undoStaleCheck(delAudit, tx({ isDeleted: false })).ok, false);
  assert.equal(planUndo({ ...addAudit, act: 'undo' }).ok, false);
  const modPlan = planModify({ row: row({ status: 'qty-diff', appQty: 2, appAmount: 800 }), tx: tx(), qty: 3, amount: 1200 });
  assert.ok(staleCheck(modPlan, tx()).ok);
  assert.equal(staleCheck(modPlan, tx({ qty: 5 })).ok, false);
});

test('local apply + re-match closes the difference without refetch', () => {
  const summary = { sumon: { Djuice: { qty: 3, amount: 1200 } } };
  const before = matchDay({ agentWiseSummary: summary, transactions: [], dateStr: '30/12/2026' });
  assert.equal(before.differences.length, 1);
  const plan = planAdd({ row: before.rows[0], qty: 3, amount: 1200 });
  const created = tx({ docId: 'tx_eod_1', qty: 3, amount: 1200, cashAmt: 1200 });
  const local = applyPlanToLocal([], plan, created);
  const after = matchDay({ agentWiseSummary: summary, transactions: local, dateStr: '30/12/2026' });
  assert.equal(after.differences.length, 0);
  assert.equal(after.rows[0].status, 'matched');
  // undo of the add soft-deletes locally and the difference returns
  const undoPlan = planUndo({
    key: 'eod_1', act: 'add', agent: 'Sumon', item: 'Djuice', tx: 'tx_eod_1',
    before: { q: 0, a: 0 }, after: { q: 3, a: 1200, c: 1200, m: 0 }
  });
  const undone = applyPlanToLocal(local, undoPlan, null);
  assert.equal(undone[0].isDeleted, true);
  assert.equal(matchDay({ agentWiseSummary: summary, transactions: undone, dateStr: '30/12/2026' }).differences.length, 1);
});

test('UI contract: English, reason required, delete confirm, Final Submit disabled, flag-off unchanged', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  for (const label of ['Add entry', 'Modify', 'Delete entry', 'Reason (required)',
    'Moves the entry to Trash', 'History', 'Undo', 'Saved · re-checked']) {
    assert.ok(ui.includes(label), `missing label: ${label}`);
  }
  assert.match(ui, /data-eod-submit/); // Phase 4 Final Submit enabled
  assert.ok(!ui.includes('disabled title="Phase 4"'), 'Phase 4 submit is enabled');
  assert.ok(!ui.includes('disabled title="Phase 2"'), 'Phase 2 modify enabled');
  // Write paths live only in the lazy store, never in the always-loaded UI.
  for (const banned of ['setDoc', 'updateDoc', 'addDoc', 'deleteDoc', 'writeBatch', 'runTransaction']) {
    assert.ok(!ui.includes(banned), `eod-ui must not use ${banned}`);
  }
  assert.match(ui, /import\('\.\/modify-store\.js'\)/);
  assert.match(ui, /import\('\.\/modify\.js'\)/);
  const banglish = ['File dao', 'Sob matched', 'Mileche', 'khujo', 'korchi', 'hobe na', 'check koro'];
  for (const word of banglish) assert.ok(!ui.includes(word), `Banglish remains: ${word}`);
  // Flag OFF contract (Phase 1, unchanged)
  const state = fs.readFileSync('src/core/state.js', 'utf8');
  assert.match(state, /eodReconciliation: false/);
  assert.match(ui, /if \(!isEodEnabled\(\) \|\| !canUseEod\(AppState\.currentUserRole\)\)/);
});

test('store contract: snapshot gate before write, guarded mutation, no listeners, no day refetch', () => {
  const store = fs.readFileSync('src/features/eod/modify-store.js', 'utf8');
  assert.match(store, /ensureSnapshot/);
  assert.match(store, /runGuardedMutation/);
  assert.match(store, /isTransactionModifiable/);
  assert.match(store, /arrayUnion/);
  assert.ok(!store.includes('onSnapshot'), 'no extra listeners (Spark)');
  assert.ok(!/where\('dateStr'/.test(store), 'no day refetch after modify (Spark)');
  // Snapshot ensure is awaited before the guarded write in executePlan.
  const planBody = store.slice(store.indexOf('export async function executePlan'));
  assert.ok(planBody.indexOf('ensureSnapshot') < planBody.indexOf('runGuardedMutation'));
  // Caps stay in sync with transactions.js
  const txs = fs.readFileSync('src/features/transactions.js', 'utf8');
  assert.match(txs, /MAX_TX_AMOUNT = 999999/);
  assert.match(txs, /MAX_TX_QTY = 10000/);
});
