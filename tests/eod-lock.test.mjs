import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    acceptedCount, buildDayDoc, buildDaySummary, buildLockAudit, buildVariance,
    canLockDay, canReopenDay, dayPath, finalSnapshotPath, isLockedState,
    lockAuditKey, lockChecklist, normalizeDayState, planAcceptVariance,
    planLock, planReopen, reopenAuditKey, unresolvedDifferences,
    varianceAuditKey, varianceKey
} from '../src/features/eod/lock.js';

const actor = { uid: 'u1', name: 'Rafi', role: 'admin' };
const at = '2026-12-31T05:00:00.000Z';
const diffRow = {
    agent: 'Sumon', item: 'Djuice', status: 'qty-diff',
    reportQty: 4, reportAmount: 1600, appQty: 3, appAmount: 1200
};
const match = {
    rows: [diffRow, { agent: 'Asha', item: 'My SIM', status: 'app-only', reportQty: 0, reportAmount: 0, appQty: 2, appAmount: 800 },
        { agent: 'Sumon', item: 'OT FOC', status: 'excluded-info', reportQty: 79, reportAmount: 0, appQty: 0, appAmount: 0 }],
    differences: [diffRow],
    appOnly: [{ agent: 'Asha', item: 'My SIM', status: 'app-only', appQty: 2 }],
    totals: { appSalesAmount: 2000, matchedCount: 5, differenceCount: 1 }
};
const aggregate = { recon: { sourceRows: 319, countedRows: 317, duplicateRows: 1, skippedRows: 1, reportGross: 19807.23 } };
const proof = { balanced: true };

test('roles: lock Admin/Manager/Owner, reopen Admin only', () => {
    for (const r of ['admin', 'manager', 'owner', 'center_manager']) assert.ok(canLockDay(r), r);
    assert.ok(!canLockDay('user') && !canLockDay(''));
    assert.ok(canReopenDay('admin'));
    assert.ok(!canReopenDay('manager') && !canReopenDay('owner'));
    assert.ok(isLockedState('locked') && isLockedState('submitted'));
    assert.ok(!isLockedState('checking') && !isLockedState('reopened') && !isLockedState(null));
});

test('checklist hard-blocks unresolved, unbalanced, unmapped, already locked', () => {
    let c = lockChecklist({ match, proof, variances: [] });
    assert.equal(c.ok, false);
    assert.equal(c.unresolved.length, 1);
    const variance = buildVariance({ row: diffRow, reason: 'Known', actor, at });
    c = lockChecklist({ match, proof, variances: [variance] });
    assert.equal(c.ok, true);
    assert.equal(c.accepted, 1);
    assert.equal(lockChecklist({ match, proof: { balanced: false }, variances: [variance] }).ok, false);
    assert.equal(lockChecklist({ match, proof, variances: [variance], unmappedItems: ['X'] }).ok, false);
    c = lockChecklist({ match, proof, variances: [variance], dayState: { state: 'locked' } });
    assert.equal(c.ok, false);
    assert.equal(c.alreadyLocked, true);
});

test('accepted variance binds exact values: changed entry unresolved again', () => {
    const variance = buildVariance({ row: diffRow, reason: 'Known', actor, at });
    assert.equal(unresolvedDifferences(match, [variance]).length, 0);
    assert.equal(acceptedCount(match, [variance]), 1);
    const changed = { ...match, differences: [{ ...diffRow, appQty: 2, appAmount: 800 }] };
    assert.equal(unresolvedDifferences(changed, [variance]).length, 1);
    assert.notEqual(varianceKey(diffRow), varianceKey(changed.differences[0]));
    // Deterministic audit key: double-tap same doc.
    assert.equal(varianceAuditKey('30/12/2026', diffRow), varianceAuditKey('30/12/2026', { ...diffRow }));
});

test('plans: lock version, reopen reason+Admin, accept reason+row', () => {
    const variance = buildVariance({ row: diffRow, reason: 'Known', actor, at });
    const checklist = lockChecklist({ match, proof, variances: [variance], dayState: { state: 'reopened', version: 2 } });
    assert.deepEqual(planLock({ role: 'manager', checklist, dayState: { state: 'reopened', version: 2 } }),
        { ok: true, version: 3 });
    assert.equal(planLock({ role: 'user', checklist }).ok, false);
    assert.equal(planLock({ role: 'admin', checklist: lockChecklist({ match, proof }) }).ok, false);
    assert.equal(planReopen({ role: 'manager', dayState: { state: 'locked', version: 1 }, reason: 'Fix' }).ok, false);
    assert.equal(planReopen({ role: 'admin', dayState: { state: 'checking', version: 1 }, reason: 'Fix' }).ok, false);
    assert.equal(planReopen({ role: 'admin', dayState: { state: 'locked', version: 1 }, reason: 'x' }).ok, false);
    assert.deepEqual(planReopen({ role: 'admin', dayState: { state: 'locked', version: 1 }, reason: 'Wrong file' }),
        { ok: true, reason: 'Wrong file', version: 2 });
    assert.equal(planAcceptVariance({ role: 'owner', row: diffRow, reason: 'Known' }).ok, true);
    assert.equal(planAcceptVariance({ role: 'admin', row: { ...diffRow, status: 'matched' }, reason: 'Known' }).ok, false);
    assert.equal(planAcceptVariance({ role: 'admin', row: diffRow, reason: 'Known', dayState: { state: 'locked' } }).ok, false);
});

test('shapes match published rules schema; paths deterministic per version', () => {
    assert.equal(dayPath('30/12/2026'), 'reconciliations/2026-12-30');
    assert.equal(finalSnapshotPath('30/12/2026', 3),
        'reconciliations/2026-12-30/snapshots/submit_2026-12-30_3');
    assert.equal(lockAuditKey('30/12/2026', 3), 'lock_2026-12-30_3');
    assert.equal(reopenAuditKey('30/12/2026', 4), 'reopen_2026-12-30_4');
    const summary = buildDaySummary({ match, aggregate, variances: [] });
    assert.equal(summary.mysimQty, 2);
    assert.equal(summary.quantities.length, 2); // excluded-info omitted
    assert.equal(summary.totals.reportGross, 19807.23);
    assert.equal(summary.result.proofBalanced, true);
    const doc = buildDayDoc({
        dateStr: '30/12/2026', state: 'locked', version: 1, actor, at, summary,
        previous: { v: 1, date: '30/12/2026', state: 'checking', version: 0, keep: true }
    });
    assert.equal(doc.v, 1);
    assert.equal(doc.date, '30/12/2026');
    assert.equal(doc.by.uid, 'u1');
    assert.equal(doc.keep, true);
    const audit = buildLockAudit({
        dateStr: '30/12/2026', act: 'lock', reason: 'Day locked', actor, at,
        key: 'lock_2026-12-30_1', before: { state: 'checking' }, after: { state: 'locked' }
    });
    assert.equal(audit.key, 'lock_2026-12-30_1');
    assert.ok(audit.reason.length >= 3 && audit.agent === '' && audit.item === '');
    assert.deepEqual(normalizeDayState(null), null);
    assert.equal(normalizeDayState({ state: 'locked', version: 2 }).locked, true);
    assert.equal(normalizeDayState({ state: 'reopened', version: 3 }).locked, false);
});

test('UI/store contract: locked hides modify, checklist gates Lock, lazy store, no Sheet write', () => {
    const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
    assert.match(ui, /🔒 Locked/);
    assert.match(ui, /data-eod-lock/);
    assert.match(ui, /data-eod-reopen/);
    assert.match(ui, /Accept variance/);
    assert.match(ui, /import\('\.\/lock-store\.js'\)/);
    assert.match(ui, /if \(!canModify \|\| locked\(\)\) return \[\]/);
    assert.match(ui, /data-eod-submit/); // Phase 4 Final Submit enabled
  assert.ok(!ui.includes('disabled title="Phase 4"'), 'Phase 4 submit is enabled');
    for (const banned of ['setDoc', 'updateDoc', 'runTransaction']) {
        assert.ok(!ui.includes(banned), `eod-ui must not use ${banned}`);
    }
    const store = fs.readFileSync('src/features/eod/lock-store.js', 'utf8');
    assert.match(store, /runTransaction/);
    assert.ok(!store.includes('script.google') && !store.includes('spreadsheets'));
    const modifyStore = fs.readFileSync('src/features/eod/modify-store.js', 'utf8');
    assert.match(modifyStore, /Day is locked\. Admin must reopen it first\./);
});
