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
