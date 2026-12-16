// tests/upgrade-reports.test.mjs — reports audit fixes (P1-7, P2-11, P2-12).
// reports.js pulls in browser/Firebase modules, so stub the browser globals
// it touches at import time, then import it dynamically.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = globalThis;
globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ style: {}, classList: { add() {}, toggle() {} }, setAttribute() {} })
};
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const {
    pickOpeningSession,
    pickOpeningSessionsByDesk,
    dedupeOfflineTransactions,
    mergeTransactionsForDate,
    pickLatestEodReport,
    isPrivilegedRole
} = await import('../src/features/reports.js');

const ts = (millis) => ({ toMillis: () => millis });

test('pickOpeningSession: earliest openedAt per desk wins (P2-11)', () => {
    const sessions = [
        { id: 'reopen', deskId: 'desk_1', openedAt: ts(5000), openingBalances: { cash: 999 } },
        { id: 'morning', deskId: 'desk_1', openedAt: ts(1000), openingBalances: { cash: 500 } },
        { id: 'other', deskId: 'desk_2', openedAt: ts(500), openingBalances: { cash: 1 } }
    ];
    assert.equal(pickOpeningSession(sessions, 'desk_1').id, 'morning');
    assert.equal(pickOpeningSession(sessions, 'desk_2').id, 'other');
    assert.equal(pickOpeningSession(sessions, 'missing'), null);
    assert.equal(pickOpeningSession([], 'desk_1'), null);
    assert.equal(pickOpeningSession(null, 'desk_1'), null);
});

test('pickOpeningSession: pending (missing) openedAt never beats a valid morning session', () => {
    const sessions = [
        { id: 'pending', deskId: 'desk_1', openedAt: null },
        { id: 'morning', deskId: 'desk_1', openedAt: { seconds: 1700000000 } }
    ];
    assert.equal(pickOpeningSession(sessions, 'desk_1').id, 'morning');
    // All missing / tied: deterministic by id, regardless of input order.
    const tied = [
        { id: 'b', deskId: 'desk_1', openedAt: ts(1000) },
        { id: 'a', deskId: 'desk_1', openedAt: ts(1000) }
    ];
    assert.equal(pickOpeningSession(tied, 'desk_1').id, 'a');
    assert.equal(pickOpeningSession([...tied].reverse(), 'desk_1').id, 'a');
    const allMissing = [
        { id: 'z', deskId: 'desk_1' },
        { id: 'y', deskId: 'desk_1', openedAt: undefined }
    ];
    assert.equal(pickOpeningSession(allMissing, 'desk_1').id, 'y');
});

test('pickOpeningSessionsByDesk: one earliest session per desk', () => {
    const sessions = [
        { id: 'd1-late', deskId: 'desk_1', openedAt: ts(9000) },
        { id: 'd1-early', deskId: 'desk_1', openedAt: ts(1000) },
        { id: 'd2-early', deskId: 'desk_2', openedAt: ts(2000) },
        { id: 'd2-late', deskId: 'desk_2', openedAt: ts(8000) }
    ];
    assert.deepEqual(
        pickOpeningSessionsByDesk(sessions).map(s => s.id).sort(),
        ['d1-early', 'd2-early']
    );
});

test('dedupeOfflineTransactions: clientTxId/docId/composite identity (P1-7)', () => {
    const snapshot = [
        { docId: 'uuid-1', clientTxId: 'uuid-1', agentId: 'u1', id: 111, receiptNo: 'TXN-1' },
        { docId: 'doc-2', agentId: 'u2', id: 222, receiptNo: 'TXN-2' }
    ];
    const offline = [
        { clientTxId: 'uuid-1', agentId: 'u1', id: 111, receiptNo: 'TXN-1' }, // synced already
        { docId: 'doc-2', agentId: 'u2', id: 999, receiptNo: 'TXN-X' },       // same doc
        { agentId: 'u2', id: 222, receiptNo: 'TXN-2' },                       // legacy composite
        { clientTxId: 'uuid-3', agentId: 'u1', id: 333, receiptNo: 'TXN-3' }, // genuinely queued
        { clientTxId: 'uuid-3', agentId: 'u1', id: 333, receiptNo: 'TXN-3' }  // queued twice
    ];
    const kept = dedupeOfflineTransactions(snapshot, offline);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].clientTxId, 'uuid-3');
    // No identity keys at all: kept (cannot prove it is a duplicate).
    assert.equal(dedupeOfflineTransactions(snapshot, [{ amount: 5 }]).length, 1);
    assert.deepEqual(dedupeOfflineTransactions(null, null), []);
});

test('mergeTransactionsForDate: offline tx already in snapshot is not double-counted', () => {
    const raw = [{ docId: 'uuid-1', clientTxId: 'uuid-1', agentId: 'u1', id: 1, receiptNo: 'R1', amount: 100, dateStr: '16/12/2026' }];
    const offline = [
        { clientTxId: 'uuid-1', agentId: 'u1', id: 1, receiptNo: 'R1', amount: 100, dateStr: '16/12/2026' },
        { clientTxId: 'uuid-2', agentId: 'u1', id: 2, receiptNo: 'R2', amount: 50, dateStr: '16/12/2026' },
        { clientTxId: 'uuid-3', agentId: 'u1', id: 3, receiptNo: 'R3', amount: 9, dateStr: '15/12/2026' }
    ];
    const { transactions } = mergeTransactionsForDate(raw, offline, {
        targetDateStr: '16/12/2026', uid: 'u1', role: 'user'
    });
    assert.equal(transactions.length, 2);
    assert.equal(transactions.reduce((sum, tx) => sum + tx.amount, 0), 150);
});

test('trash visibility: privileged see all deleted, agents own only (P2-12)', () => {
    const raw = [
        { docId: 'a', agentId: 'u1', isDeleted: true, dateStr: '16/12/2026' },
        { docId: 'b', agentId: 'u2', isDeleted: true, dateStr: '16/12/2026' },
        { docId: 'c', agentId: 'u2', isDeleted: false, dateStr: '16/12/2026' }
    ];
    const offline = [
        { clientTxId: 'q1', queuedByUid: 'u1', agentId: 'u2', isDeleted: true, dateStr: '16/12/2026' },
        { clientTxId: 'q2', queuedByUid: 'u2', agentId: 'u2', isDeleted: true, dateStr: '16/12/2026' },
        { clientTxId: 'q3', agentId: 'u1', isDeleted: true, dateStr: '16/12/2026' }
    ];
    const agent = mergeTransactionsForDate(raw, offline, { targetDateStr: '16/12/2026', uid: 'u1', role: 'user' });
    assert.deepEqual(agent.trashTransactions.map(tx => tx.docId || tx.clientTxId).sort(), ['a', 'q1', 'q3']);
    assert.equal(agent.transactions.length, 1);

    for (const role of ['admin', 'owner', 'manager', 'center_manager']) {
        assert.ok(isPrivilegedRole(role));
        const priv = mergeTransactionsForDate(raw, offline, { targetDateStr: '16/12/2026', uid: 'u1', role });
        // Snapshot: all deleted. Offline: still only own queued entries.
        assert.deepEqual(priv.trashTransactions.map(tx => tx.docId || tx.clientTxId).sort(), ['a', 'b', 'q1', 'q3']);
    }
    assert.ok(!isPrivilegedRole('user'));
    assert.ok(!isPrivilegedRole(undefined));
});

test('pickLatestEodReport: latest createdAt, deterministic tie-break', () => {
    const docs = [
        { id: 'old', data: () => ({ createdAt: ts(1000), variance: 1 }) },
        { id: 'new', data: () => ({ createdAt: ts(3000), variance: 2 }) },
        { id: 'mid', data: () => ({ createdAt: { seconds: 2 }, variance: 3 }) }
    ];
    assert.equal(pickLatestEodReport(docs).id, 'new');
    assert.equal(pickLatestEodReport([...docs].reverse()).id, 'new');
    const tied = [
        { id: 'a', createdAt: ts(1000) },
        { id: 'b', createdAt: ts(1000) }
    ];
    assert.equal(pickLatestEodReport(tied).id, 'b');
    assert.equal(pickLatestEodReport([]), null);
});
