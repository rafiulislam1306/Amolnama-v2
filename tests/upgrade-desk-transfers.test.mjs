// tests/upgrade-desk-transfers.test.mjs
// Chunk B: desk rollover/closing + transfers guards (audit P1-4/8/9/10/13, P0-4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dummyElement = {
    classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
    style: {}, innerText: '', value: '', dataset: {},
    addEventListener: () => {}, focus: () => {}
};
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
globalThis.document = {
    querySelectorAll: () => [],
    querySelector: () => dummyElement,
    getElementById: () => dummyElement,
    createElement: () => ({ ...dummyElement }),
    addEventListener: () => {}, removeEventListener: () => {}
};

const desk = await import('../src/features/desk.js');
const transfers = await import('../src/features/transfers.js');
const { AppState } = await import('../src/core/state.js');

const deskSrc = readFileSync(new URL('../src/features/desk.js', import.meta.url), 'utf8');
const transfersSrc = readFileSync(new URL('../src/features/transfers.js', import.meta.url), 'utf8');

test('computeClosingVariance: shortage, surplus, retained float', () => {
    assert.deepEqual(
        desk.computeClosingVariance({ expectedCash: 1000, actualCash: 950, retainedFloat: 200 }),
        { expectedCash: 1000, actualCash: 950, retainedFloat: 200, variance: -50, managerDrop: 750 }
    );
    assert.equal(desk.computeClosingVariance({ expectedCash: 100, actualCash: 120.555 }).variance, 20.56);
    // retained float larger than counted cash -> drop floors at 0, never negative
    assert.equal(desk.computeClosingVariance({ expectedCash: 0, actualCash: 50, retainedFloat: 80 }).managerDrop, 0);
    // type-confused stored values coerce instead of producing NaN/string math
    assert.equal(desk.computeClosingVariance({ expectedCash: 'x', actualCash: '10' }).variance, 10);
});

test('computeExpectedClosing: opening + tx cash/mfs/inventory, deleted ignored', () => {
    AppState.globalInventoryGroups = ['SIM Kit'];
    AppState.globalCatalog = {};
    const expected = desk.computeExpectedClosing(
        { openingBalances: { cash: 500, inventory: { 'SIM Kit': 10 } } },
        [
            { type: 'Item', name: 'SIM', trackAs: 'SIM Kit', qty: 3, cashAmt: 300, mfsAmt: 0 },
            { type: 'transfer_in', name: 'SIM Kit', trackAs: 'SIM Kit', qty: 5, cashAmt: 0, mfsAmt: 0 },
            { type: 'ERS', name: 'ERS Flexiload', trackAs: 'ERS Flexiload', qty: 1, cashAmt: 0, mfsAmt: 200 },
            { type: 'Item', name: 'SIM', trackAs: 'SIM Kit', qty: 99, cashAmt: 9999, isDeleted: true },
            { type: 'adjustment', name: 'Manager Drop', trackAs: 'Physical Cash', qty: 1, cashAmt: '-100' }
        ]
    );
    assert.equal(expected.cash, 700);
    assert.equal(expected.mfs, 200);
    assert.equal(expected.inventory['SIM Kit'], 12);
});

test('canUserPerformCashActions: pre-upgrade rule — open desk grants cash', () => {
    const reset = () => {
        AppState.currentUserRole = 'user';
        AppState.canPerformCashActions = false;
        AppState.currentSessionId = 'sess_desk_1_16_12_2026';
    };
    reset();
    assert.equal(transfers.canUserPerformCashActions(), true, 'floor agent with open session (old rule)');
    AppState.currentSessionId = null;
    assert.equal(transfers.canUserPerformCashActions(), false, 'floor agent without desk');
    AppState.canPerformCashActions = true;
    assert.equal(transfers.canUserPerformCashActions(), false, 'permission alone does not grant agent cash (old rule)');
    for (const role of ['manager', 'center_manager', 'admin', 'owner']) {
        reset();
        AppState.currentUserRole = role;
        AppState.currentSessionId = null;
        const expected = role === 'admin';
        assert.equal(transfers.canUserPerformCashActions(), expected, `${role} without desk (old rule)`);
        assert.equal(transfers.isPrivilegedRole(role), true);
    }
    reset();
    AppState.currentUserRole = 'manager';
    AppState.currentSessionId = null;
    AppState.canPerformCashActions = true;
    assert.equal(transfers.canUserPerformCashActions(), true, 'manager with explicit permission');
    assert.equal(transfers.isPrivilegedRole('user'), false);
    reset();
});

test('desk source invariants: P1-8/9/10 fixes present, zeroing gone', () => {
    assert.doesNotMatch(deskSrc, /openingBalances\.cash['"]?\s*:\s*0/);
    assert.match(deskSrc, /AppState\.currentOpeningCash = dbCash/);
    assert.match(deskSrc, /rolloverClaimDate/);
    assert.match(deskSrc, /runTransaction\(db, async \(tx\) => \{\s*const snap = await tx\.get\(sysDocRef\)/);
    assert.match(deskSrc, /handover_\$\{deskId\}_/);
    assert.match(deskSrc, /existingHandover\.exists\(\)/);
    assert.match(deskSrc, /closingSnapshotValid: true/);
    assert.match(deskSrc, /lastClosingInventory: countedInv/);
    assert.match(deskSrc, /eod_\$\{sessionId\}/);
    assert.match(deskSrc, /id="close-actual-cash"/);
    assert.match(deskSrc, /close-count-input/);
    assert.match(deskSrc, /negative expected/);
    assert.match(deskSrc, /i \+= 450/);
    assert.match(deskSrc, /ROLLOVER_DATE_STORAGE_KEY/);
    assert.match(deskSrc, /resolveCarryOverFromDeskDoc/);
    assert.match(deskSrc, /getBusinessISODate\(\)/);
});

test('transfers source invariants: deterministic ids, guards, revalidation', () => {
    assert.doesNotMatch(transfersSrc, /addDoc/);
    assert.match(transfersSrc, /clientTxId/);
    assert.match(transfersSrc, /tx_\$\{clientTxId\}/);
    assert.match(transfersSrc, /createdByUid: realUid\(\)/);
    assert.match(transfersSrc, /getDrawerCash\(\)/);
    assert.match(transfersSrc, /overrideReason/);
    assert.match(transfersSrc, /MAX_CASH_AMOUNT = 999999/);
    assert.match(transfersSrc, /MAX_TRANSFER_QTY = 10000/);
    assert.match(transfersSrc, /targetData\.status !== 'open'/);
    assert.match(transfersSrc, /sentByUid: realUid\(\)/);
    assert.match(transfersSrc, /forceTransfer: true/);
    assert.doesNotMatch(transfersSrc, /deskId: AppState\.currentDeskId \|\| "Admin"/);
    assert.match(transfersSrc, /invalidateDeskCaches\(\)/);
});
