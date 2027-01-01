// tests/upgrade-money-core.test.mjs
// Upgrade chunk A: money core (read-cache generations, signed ledger totals,
// inventory opening no-double-count, drawer cash) + source invariants for
// deterministic transaction writes / historical lock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

globalThis.window = globalThis.window || { addEventListener: () => {}, removeEventListener: () => {} };
globalThis.document = globalThis.document || {
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ style: {}, classList: { add: () => {}, remove: () => {} } }),
    addEventListener: () => {},
    removeEventListener: () => {},
    body: { appendChild: () => {} }
};
try {
    Object.defineProperty(globalThis, 'navigator', {
        value: { onLine: true, vibrate: () => {} },
        configurable: true
    });
} catch (_) { /* navigator already defined */ }

const { createReadCache, invalidateAfterTxMutation, invalidateHistoricalTxCache } =
    await import('../src/utils/read-cache.js');
const { computeFilteredLedgerTotal } = await import('../src/utils/ledger-filters.js');
const { AppState } = await import('../src/core/state.js');
const { getStrictDate } = await import('../src/utils/helpers.js');
const { getAvailableStock, buildAvailableStockMap, getDrawerCash, getDrawerMfs, getOpeningStockFor } =
    await import('../src/features/inventory.js');

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

test('read-cache: in-flight fetch does not repopulate after invalidate', async () => {
    const cache = createReadCache();
    const gate = deferred();
    const pending = cache.getOrFetch('historical_txs:01/01/2026', 60_000, () => gate.promise);
    cache.invalidate('historical_txs:01/01/2026');
    gate.resolve(['stale']);
    assert.deepEqual(await pending, ['stale'], 'caller still receives the fetched value');
    assert.equal(cache.get('historical_txs:01/01/2026', 60_000), undefined, 'stale result must not be cached');

    let fetches = 0;
    const fresh = await cache.getOrFetch('historical_txs:01/01/2026', 60_000, async () => { fetches++; return ['fresh']; });
    assert.deepEqual(fresh, ['fresh']);
    assert.equal(fetches, 1);
    assert.deepEqual(cache.get('historical_txs:01/01/2026', 60_000), ['fresh']);
});

test('read-cache: invalidatePrefix and clear also block in-flight repopulation', async () => {
    const cache = createReadCache();
    const gateA = deferred();
    const pendingA = cache.getOrFetch('sessions_date:01/01/2026', 60_000, () => gateA.promise);
    cache.invalidatePrefix('sessions_date:');
    gateA.resolve(['stale-a']);
    await pendingA;
    assert.equal(cache.get('sessions_date:01/01/2026', 60_000), undefined);

    const gateB = deferred();
    const pendingB = cache.getOrFetch('desk_doc:d1', 60_000, () => gateB.promise);
    cache.clear();
    gateB.resolve({ stale: true });
    await pendingB;
    assert.equal(cache.get('desk_doc:d1', 60_000), undefined);

    // Unrelated prefix invalidation must not block a fetch.
    const gateC = deferred();
    const pendingC = cache.getOrFetch('user_doc:u1', 60_000, () => gateC.promise);
    cache.invalidatePrefix('sessions_date:');
    gateC.resolve({ ok: true });
    await pendingC;
    assert.deepEqual(cache.get('user_doc:u1', 60_000), { ok: true });
});

test('read-cache: explicit set wins over older in-flight fetch', async () => {
    const cache = createReadCache();
    const gate = deferred();
    const pending = cache.getOrFetch('k', 60_000, () => gate.promise);
    cache.set('k', 'newer');
    gate.resolve('older');
    await pending;
    assert.equal(cache.get('k', 60_000), 'newer');
});

test('read-cache: invalidateAfterTxMutation clears historical/sessions/desk keys', () => {
    const cache = createReadCache();
    cache.set('historical_txs:02/01/2026', [1]);
    cache.set('sessions_date:02/01/2026', [2]);
    cache.set('open_sessions:02/01/2026', [3]);
    cache.set('historical_txs:03/01/2026', [4]);
    invalidateAfterTxMutation({ dateStr: '02/01/2026' }, cache);
    assert.equal(cache.get('historical_txs:02/01/2026', 60_000), undefined);
    assert.equal(cache.get('sessions_date:02/01/2026', 60_000), undefined);
    assert.equal(cache.get('open_sessions:02/01/2026', 60_000), undefined);
    assert.deepEqual(cache.get('historical_txs:03/01/2026', 60_000), [4]);

    invalidateHistoricalTxCache('03/01/2026', cache);
    assert.equal(cache.get('historical_txs:03/01/2026', 60_000), undefined);
});

test('ledger total is signed: cash-out subtracts, rounded to 2dp', () => {
    const txs = [
        { amount: 500, cashAmt: 500, mfsAmt: 0, payment: 'Cash' },
        { amount: -200, cashAmt: -200, mfsAmt: 0, payment: 'Manager Drop' },
        { amount: 100.1, cashAmt: 40.1, mfsAmt: 60, payment: 'Split' },
        { amount: -30, cashAmt: 0, mfsAmt: -30, payment: 'MFS' }
    ];
    assert.equal(computeFilteredLedgerTotal(txs, 'all'), 370.1);
    assert.equal(computeFilteredLedgerTotal(txs, 'Cash'), 340.1);
    assert.equal(computeFilteredLedgerTotal(txs, 'MFS'), 30);
    // Legacy rows without cashAmt/mfsAmt fall back to signed amount.
    assert.equal(computeFilteredLedgerTotal([
        { amount: 250, payment: 'Cash' },
        { amount: -50, payment: 'Cash' }
    ], 'Cash'), 200);
    assert.equal(computeFilteredLedgerTotal([{ amount: 0.1 }, { amount: 0.2 }], 'all'), 0.3);
    assert.equal(computeFilteredLedgerTotal([{ amount: '<img src=x>' }], 'all'), 0);
});

test('inventory opening stock never double-counts trackAs + itemName keys', () => {
    AppState.globalCatalog = {
        esim_prepaid: { name: 'eSIM Prepaid', trackAs: 'eSIM Kit', price: 100 }
    };
    AppState.globalInventoryGroups = ['eSIM Kit'];
    AppState.currentDeskId = 'desk_1';
    AppState.currentSessionId = 'sess_desk_1_today';
    AppState.transactions = [];

    AppState.currentOpeningInv = { 'eSIM Kit': 5, 'eSIM Prepaid': 5 };
    assert.equal(getAvailableStock('eSIM Prepaid'), 5, 'both keys present: trackAs wins, no double count');
    assert.equal(buildAvailableStockMap().get('eSIM Prepaid'), 5);

    AppState.currentOpeningInv = { 'eSIM Prepaid': 7 };
    assert.equal(getAvailableStock('eSIM Prepaid'), 7, 'itemName fallback when trackAs key absent');

    AppState.currentOpeningInv = { 'eSIM Kit': 0, 'eSIM Prepaid': 9 };
    assert.equal(getAvailableStock('eSIM Prepaid'), 0, 'trackAs present as 0 is authoritative');

    assert.equal(getOpeningStockFor({ A: '4' }, 'A', 'B'), 4, 'type-confused values coerced');
    assert.equal(getOpeningStockFor({ A: '<script>' }, 'A', 'B'), 0);
});

test('drawer cash/mfs: signed amounts only, deleted/other-desk ignored', () => {
    const today = getStrictDate();
    AppState.currentDeskId = 'desk_1';
    AppState.currentSessionId = 'sess_desk_1_today';
    AppState.transactions = [
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: 200, mfsAmt: 0, amount: 200, payment: 'Cash', isDeleted: false },
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: -300, mfsAmt: 0, amount: -300, type: 'adjustment', isDeleted: false },
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: 50, mfsAmt: 150, amount: 200, payment: 'Split', isDeleted: false },
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: 999, mfsAmt: 999, amount: 999, isDeleted: true },
        { deskId: 'desk_2', sessionId: 'sess_desk_2_today', dateStr: today, cashAmt: 777, mfsAmt: 777, amount: 777, isDeleted: false },
        { deskId: 'desk_1', sessionId: 'sess_old', dateStr: '01/01/2020', cashAmt: 555, mfsAmt: 555, amount: 555, isDeleted: false }
    ];
    assert.equal(getDrawerCash(), -50);
    assert.equal(getDrawerMfs(), 150);
    // Legacy stored cash passed by an old caller is ignored.
    assert.equal(getDrawerCash({ openingCash: 1000 }), -50);
});

test('transactions source: deterministic writes, queue binding, historical lock', () => {
    const src = fs.readFileSync(path.resolve('src/features/transactions.js'), 'utf-8');
    assert.ok(src.includes("writeGuardedTransactions([tx])"), 'deterministic guarded write (P0-4)');
    assert.ok(src.includes('const docId = `tx_${clientTxId}`'), 'tx_<clientTxId> doc id');
    assert.ok(!src.includes("addDoc(collection(db, 'transactions')"), 'no random-id addDoc for transactions');
    assert.ok(src.includes('queuedByUid'), 'offline queue entries are UID-bound');
    assert.ok(src.includes("entry.kind === 'recycle_sale'"), 'recycle combined queue entries handled');
    assert.ok(src.includes('arrayUnion(prevTxState)'), 'edit history appends via arrayUnion');
    assert.ok(src.includes('historicalEditReason') && src.includes('historicalDeleteReason'), 'historical reasons stamped');
    assert.ok(src.includes('closingSnapshotValid: false'), 'historical mutation invalidates closing snapshot');
    assert.ok(src.includes("'trash_audit'"), 'permanent delete writes tombstone');
    assert.ok(!src.includes('for 30 days'), 'no false 30-day trash claim');
    assert.ok(src.includes('num(tx.qty)') && src.includes('num(tx.amount)'), 'trash numerics coerced (XSS)');
});
