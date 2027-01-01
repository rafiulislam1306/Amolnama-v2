// Round 2 P0-4: transactional stock/cash guard pure-logic tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    mergeGuardEntries,
    computeGuardBalances,
    evaluateGuard,
    pruneGuardEntries,
    normalizeGuardEntry
} from '../src/utils/stock-guard.js';

const sale = (qty, cash = 0) => ({ t: 'GP SIM', s: -qty, c: cash, m: 0 });

test('guard: last-unit sale passes, second concurrent sale is rejected', () => {
    const opening = { openingInventory: { 'GP SIM': 1 } };
    const first = evaluateGuard({ ...opening, guardEntries: {}, newEntries: { tx_a: sale(1, 50) } });
    assert.equal(first.ok, true);
    assert.equal(first.after.stock['GP SIM'], 0);
    // Second device retries its transaction after contention: guard now
    // contains tx_a, so its own sale must be rejected.
    const second = evaluateGuard({
        ...opening,
        guardEntries: first.mergedEntries,
        newEntries: { tx_b: sale(1, 50) }
    });
    assert.equal(second.ok, false);
    assert.equal(second.violations[0].kind, 'stock');
    assert.equal(second.violations[0].availableBefore, 0);
});

test('guard: mixed-version old-client decrement is reconciled from query', () => {
    // Old client sold the last unit without touching the guard; the fresh
    // query sees it, so the new client must not oversell.
    const result = evaluateGuard({
        openingInventory: { 'GP SIM': 1 },
        guardEntries: {},
        queriedEntries: { legacy_doc: sale(1, 50) },
        newEntries: { tx_new: sale(1, 50) }
    });
    assert.equal(result.ok, false);
});

test('guard: mixed-version old-client increment unblocks a sale', () => {
    // Guard says 0 left (new-client sale), but old client received main
    // stock (+5) which only the query sees.
    const result = evaluateGuard({
        openingInventory: { 'GP SIM': 1 },
        guardEntries: { tx_a: sale(1, 50) },
        queriedEntries: { tx_a: sale(1, 50), legacy_in: { t: 'GP SIM', s: 5, c: 0, m: 0 } },
        newEntries: { tx_b: sale(3, 150) }
    });
    assert.equal(result.ok, true);
    assert.equal(result.after.stock['GP SIM'], 2);
});

test('guard: queried truth overrides stale guard entry (old-client delete/edit)', () => {
    const merged = mergeGuardEntries(
        { tx_a: sale(2, 100) },
        { tx_a: { t: '', s: 0, c: 0, m: 0 } } // deleted by old client
    );
    const balances = computeGuardBalances({ openingInventory: { 'GP SIM': 2 }, entries: merged });
    assert.equal(balances.stock['GP SIM'], 2);
    assert.equal(balances.cash, 0);
});

test('guard: guard-only entry survives query that missed it', () => {
    const result = evaluateGuard({
        openingInventory: { 'GP SIM': 1 },
        guardEntries: { tx_a: sale(1, 50) },
        queriedEntries: {}, // query snapshot taken before tx_a landed
        newEntries: { tx_b: sale(1, 50) }
    });
    assert.equal(result.ok, false);
});

test('guard: drawer cash floor blocks drop beyond cash, override allows', () => {
    const base = {
        openingInventory: {},
        // Cash comes from entries only: 100 received + 200 sale = 300.
        guardEntries: {
            tx_receive: { t: '', s: 0, c: 100, m: 0 },
            tx_sale: { t: '', s: 0, c: 200, m: 0 }
        }
    };
    const blocked = evaluateGuard({ ...base, newEntries: { tx_drop: { t: '', s: 0, c: -500, m: 0 } } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.violations[0].kind, 'cash');
    assert.equal(blocked.violations[0].availableBefore, 300);
    const overridden = evaluateGuard({
        ...base,
        allowNegativeCash: true,
        newEntries: { tx_drop: { t: '', s: 0, c: -500, m: 0 } }
    });
    assert.equal(overridden.ok, true);
});

test('guard: MFS floor blocks expense beyond MFS balance', () => {
    const result = evaluateGuard({
        guardEntries: { tx_ers: { t: '', s: 0, c: 0, m: 100 } },
        newEntries: { tx_exp: { t: '', s: 0, c: 0, m: -150 } }
    });
    assert.equal(result.ok, false);
    assert.equal(result.violations[0].kind, 'mfs');
});

test('guard: improving an already-negative balance is allowed', () => {
    // Offline oversell left stock at -1; receiving stock and deleting the
    // oversold sale must not be blocked.
    const base = {
        openingInventory: { 'GP SIM': 0 },
        guardEntries: { tx_over: sale(1, 50) }
    };
    const receive = evaluateGuard({ ...base, newEntries: { tx_in: { t: 'GP SIM', s: 5, c: 0, m: 0 } } });
    assert.equal(receive.ok, true);
    const deleteOversold = evaluateGuard({ ...base, newEntries: { tx_over: { t: '', s: 0, c: 0, m: 0 } } });
    assert.equal(deleteOversold.ok, true);
    // But worsening it further is blocked.
    const worsen = evaluateGuard({ ...base, newEntries: { tx_more: sale(1, 50) } });
    assert.equal(worsen.ok, false);
});

test('guard: edit increasing qty beyond stock is rejected, decreasing passes', () => {
    const base = {
        openingInventory: { 'GP SIM': 3 },
        guardEntries: { tx_a: sale(2, 100) }
    };
    const grow = evaluateGuard({ ...base, newEntries: { tx_a: sale(4, 200) } });
    assert.equal(grow.ok, false);
    const shrink = evaluateGuard({ ...base, newEntries: { tx_a: sale(1, 50) } });
    assert.equal(shrink.ok, true);
    assert.equal(shrink.after.stock['GP SIM'], 2);
});

test('guard: transfer pair entries net correctly across sessions', () => {
    const sender = evaluateGuard({
        openingInventory: { 'GP SIM': 2 },
        newEntries: { tx_out: { t: 'GP SIM', s: -2, c: 0, m: 0 } }
    });
    assert.equal(sender.ok, true);
    const receiver = evaluateGuard({
        openingInventory: { 'GP SIM': 0 },
        newEntries: { tx_in: { t: 'GP SIM', s: 2, c: 0, m: 0 } }
    });
    assert.equal(receiver.ok, true);
    assert.equal(receiver.after.stock['GP SIM'], 2);
});

test('guard: type-confused entries are coerced safely', () => {
    assert.deepEqual(normalizeGuardEntry({ t: 42, s: 'x', c: '10.005', m: null }), { t: '', s: 0, c: 10.01, m: 0 });
    assert.deepEqual(normalizeGuardEntry(null), { t: '', s: 0, c: 0, m: 0 });
});

test('guard: prune removes zero tombstones only when oversized', () => {
    const small = { a: sale(1), b: { t: '', s: 0, c: 0, m: 0 } };
    assert.equal(Object.keys(pruneGuardEntries(small)).length, 2);
    const big = {};
    for (let i = 0; i < 900; i++) big[`tx_${i}`] = i % 2 ? sale(1) : { t: '', s: 0, c: 0, m: 0 };
    const pruned = pruneGuardEntries(big);
    assert.equal(Object.keys(pruned).length, 450);
});
