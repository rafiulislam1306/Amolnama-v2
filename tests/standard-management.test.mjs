import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDeclare, validateFinalCount, identityKey, handoverSummary, expectedByAgent } from '../src/features/eod/handover.js';
import { findDuplicateGroups } from '../src/utils/user-management.js';
import { readFileSync } from 'node:fs';

test('standard: empty handover amount is not silent 0', () => {
    assert.equal(validateDeclare({ declaredCash: '', declaredMfs: '0' }).ok, false);
    assert.equal(validateDeclare({ declaredCash: '4189', declaredMfs: '0' }).value.declaredCash, 4189);
    assert.equal(validateFinalCount({ approvedCash: 0, approvedMfs: 0 }, { finalCashCount: '' }).ok, false);
});
test('standard: generic names never merge identities', () => {
    assert.notEqual(identityKey('User', 'uid1'), identityKey('User', 'uid2'));
    assert.notEqual(identityKey('Unknown', 'uid1'), identityKey('Unknown', 'uid2'));
    assert.equal(identityKey('Md. Sumon', 'u1'), identityKey('Md Sumon', 'u2'));
});
test('standard: single account nickname==displayName is not duplicate', () => {
    assert.equal(findDuplicateGroups([{ id: 'a', nickname: 'Sumon', displayName: 'Sumon' }]).length, 0);
    assert.equal(findDuplicateGroups([
        { id: 'a', nickname: 'Sumon' }, { id: 'b', displayName: 'sumon' }]).length, 1);
});
test('standard: handover summary from expected values, waiting once', () => {
    const txs = [{ agentId: 'u1', agentName: 'Shovon', dateStr: '31/12/2026', amount: 4189, payment: 'Cash', type: 'sale' }];
    const expected = expectedByAgent(txs, '31/12/2026');
    const s = handoverSummary([], [...expected.values()], null);
    assert.equal(s.rows.length, 1);
    assert.equal(s.rows[0].name, 'Shovon');
});
test('standard: submit threads handover summary, inputs captured before render', () => {
    const ui = readFileSync('src/features/eod/eod-ui.js', 'utf8');
    assert.ok(ui.includes('[...expected.values()]'));
    assert.ok(ui.includes('handoverSummary\n                })'));
    const store = readFileSync('src/features/eod/submit-store.js', 'utf8');
    assert.ok(store.includes('handoverSummary: ctx.handoverSummary'));
    const ho = readFileSync('src/features/eod/handover-ui.js', 'utf8');
    assert.ok(ho.indexOf("const declaredCash = val('#ho-cash')") < ho.indexOf('act(store => store.declareHandover'));
});

import { offlineBlock, connectionRequiredMessage } from '../src/utils/online-guard.js';
import { canApproveHandover } from '../src/features/eod/handover.js';

test('decision: offline cash/stock blocked with Connection required, never queued', () => {
    assert.equal(offlineBlock('Cash actions', { onLine: true }), null);
    assert.equal(offlineBlock('Cash actions', null), null);
    assert.match(offlineBlock('Stock In', { onLine: false }),
        /Stock In needs an internet connection\. Nothing was saved\./);
    assert.equal(connectionRequiredMessage('Cash Handover'),
        'Cash Handover needs an internet connection. Nothing was saved. Connect and try again.');
    const transfers = readFileSync('src/features/transfers.js', 'utf8');
    for (const action of ['Cash actions', 'Main stock entry', 'Stock return',
        'Desk-to-desk transfer', 'Force transfer']) {
        assert.ok(transfers.includes(`blockIfOffline('${action}')`), action);
    }
    assert.ok(readFileSync('src/features/stock-in.js', 'utf8')
        .includes("offlineBlock('Stock In')"));
    const store = readFileSync('src/features/eod/handover-store.js', 'utf8');
    assert.equal((store.match(/requireOnline\(\);/g) || []).length, 3);
    // Sales offline queue is untouched by this decision.
    assert.ok(readFileSync('src/features/recycle.js', 'utf8')
        .includes('amolnama_offline_txs'));
    const notices = readFileSync('src/utils/update-notices.js', 'utf8');
    assert.ok(notices.includes('2026-12-31-offline-cash-stock'));
});

test('decision: self-approve handover allowed for Admin/Manager/Owner', () => {
    assert.equal(canApproveHandover('admin'), true);
    assert.equal(canApproveHandover('manager'), true);
    assert.equal(canApproveHandover('owner'), true);
    assert.equal(canApproveHandover('user'), false);
    const store = readFileSync('src/features/eod/handover-store.js', 'utf8');
    assert.doesNotMatch(store, /uid === a\.uid|uid !== a\.uid.*approve|approve.*self/i);
    const rules = readFileSync('firestore.rules', 'utf8');
    assert.ok(rules.includes('self-approve allowed'));
    assert.doesNotMatch(rules, /cannot approve self/);
    // Approve button is not hidden for the manager's own row.
    const ui = readFileSync('src/features/eod/handover-ui.js', 'utf8');
    assert.ok(ui.includes('data-ho-approve'));
    assert.doesNotMatch(ui, /r\.uid !== me\.uid|r\.uid === me\.uid \? ''/);
});

test('decision: duplicate accounts use Disable/Delete guidance, no merge tool', () => {
    const admin = readFileSync('src/features/admin.js', 'utf8');
    assert.ok(admin.includes('Duplicate accounts:'));
    assert.ok(admin.includes('Disable or Delete the other'));
    assert.ok(admin.includes('History is never merged or deleted automatically.'));
    assert.doesNotMatch(admin, /mergeDuplicate|mergeAccounts|Merge accounts/);
});
