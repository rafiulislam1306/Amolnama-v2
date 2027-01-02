// Opening Cash removal (Eric): drawer/expected cash counts today's
// transactions only. Stored legacy session cash is ignored, never
// displayed, and never carried into a new session. Opening stock stays.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const reports = await import('../src/features/reports.js');
const { AppState } = await import('../src/core/state.js');
const { getDrawerCash } = await import('../src/features/inventory.js');
const { getStrictDate } = await import('../src/utils/helpers.js');
const { computeGuardBalances, evaluateGuard } = await import('../src/utils/stock-guard.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOTICE_LINE = "Opening Cash removed. Drawer cash now counts today's entries only.";

function uiFiles() {
    const files = [path.join(ROOT, 'index.html')];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js') || entry.name.endsWith('.css')) files.push(full);
        }
    };
    walk(path.join(ROOT, 'src'));
    return files;
}

test('guard: no Opening Cash / Morning Open / Retained Float UI or state', () => {
    const banned = /Opening Cash|Morning Open|Retained Float|currentOpeningCash/;
    const problems = [];
    for (const file of uiFiles()) {
        // The one allowed occurrence is the What's New notice itself.
        const source = fs.readFileSync(file, 'utf8').replaceAll(NOTICE_LINE, '');
        source.split('\n').forEach((line, index) => {
            if (banned.test(line)) {
                problems.push(`${path.relative(ROOT, file)}:${index + 1} ${line.trim().slice(0, 120)}`);
            }
        });
    }
    assert.deepEqual(problems, [], `removed Opening Cash text/state found:\n${problems.join('\n')}`);
    assert.equal('currentOpeningCash' in AppState, false);
});

test('drawer cash ignores stored legacy cash, counts entries only', () => {
    const today = getStrictDate();
    AppState.currentDeskId = 'desk_1';
    AppState.currentSessionId = 'sess_desk_1_today';
    AppState.transactions = [
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: 300, amount: 300, payment: 'Cash', isDeleted: false },
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: -100, amount: 100, type: 'adjustment', isDeleted: false },
        // Receive Cash from Manager is an explicit entry and counts.
        { deskId: 'desk_1', sessionId: 'sess_desk_1_today', dateStr: today, cashAmt: 500, amount: 500, type: 'adjustment', name: 'Receive Cash from Manager', payment: 'Cash In', isDeleted: false }
    ];
    assert.equal(getDrawerCash(), 700);
    assert.equal(getDrawerCash({ openingCash: 9999 }), 700);
});

test('expected closing ignores stored cash, keeps opening stock', () => {
    AppState.globalInventoryGroups = ['SIM Kit'];
    AppState.globalCatalog = {};
    const expected = desk.computeExpectedClosing(
        { openingBalances: { cash: 5000, inventory: { 'SIM Kit': 10 } } },
        [
            { type: 'Item', name: 'SIM', trackAs: 'SIM Kit', qty: 2, cashAmt: 200, mfsAmt: 0 },
            { type: 'adjustment', name: 'Cash Handover', trackAs: 'Physical Cash', qty: 1, cashAmt: -50 }
        ]
    );
    assert.equal(expected.cash, 150);
    assert.equal(expected.inventory['SIM Kit'], 8);
});

test('closing manager drop equals counted cash', () => {
    assert.deepEqual(
        desk.computeClosingVariance({ expectedCash: 150, actualCash: 140 }),
        { expectedCash: 150, actualCash: 140, retainedFloat: 0, variance: -10, managerDrop: 140 }
    );
});

test('left-open prior day cash is transaction sum only', () => {
    const total = desk.computeTransactionCashTotal([
        { cashAmt: 400, payment: 'Cash' },
        { cashAmt: -150, type: 'adjustment' },
        { amount: 100, payment: 'Cash' },
        { cashAmt: 9999, isDeleted: true },
        { amount: 700, payment: 'MFS' }
    ]);
    assert.equal(total, 350);
});

test('stock guard cash is entries only', () => {
    const balances = computeGuardBalances({
        openingInventory: { 'GP SIM': 3 },
        openingCash: 9999,
        entries: { tx_a: { t: 'GP SIM', s: -1, c: 50, m: 0 } }
    });
    assert.equal(balances.cash, 50);
    assert.equal(balances.stock['GP SIM'], 2);
    const blocked = evaluateGuard({
        openingInventory: {},
        openingCash: 9999,
        guardEntries: { tx_a: { t: '', s: 0, c: 50, m: 0 } },
        newEntries: { tx_b: { t: '', s: 0, c: -100, m: 0 } }
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.violations[0].availableBefore, 50);
});

test('desk dashboard HTML has no opening row, expected is entries only', () => {
    const html = reports.generateDashboardHTML(
        { opening: 9999, sales: 300, adjustments: -100, adjustmentLog: {}, expected: 200 },
        0,
        { count: 0, total: 0 },
        {},
        {}
    );
    assert.doesNotMatch(html, /Opening Cash/);
    assert.match(html, /Expected Cash/);
    assert.match(html, /৳200/);
});

test('source: new sessions cash 0, receive-cash entry, desk alerts', () => {
    const deskSrc = fs.readFileSync(path.join(ROOT, 'src/features/desk.js'), 'utf8');
    const creations = deskSrc.match(/openingBalances: \{ cash: [^,]+,/g) || [];
    assert.ok(creations.length >= 3, 'rollover/manual/offline session creations');
    for (const c of creations) assert.match(c, /cash: 0,/);
    assert.doesNotMatch(deskSrc, /close-retained-float/);
    assert.match(deskSrc, /Manager drop = counted cash\./);
    assert.match(deskSrc, /priorDayCash = computeTransactionCashTotal\(rolloverTxs\)/);

    const transfersSrc = fs.readFileSync(path.join(ROOT, 'src/features/cash-actions.js'), 'utf8');
    assert.match(transfersSrc, /name: `Receive Cash from \$\{sourceRole\}`/);
    assert.match(transfersSrc, /payment: 'Cash In'/);
    assert.doesNotMatch(transfersSrc, /Manager Float|Cash In \(Float\)/);

    for (const rel of ['src/features/transactions.js', 'src/features/recycle.js']) {
        const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
        assert.doesNotMatch(src, /verify float/);
        assert.match(src, /Open your desk first\./);
    }

    const txSrc = fs.readFileSync(path.join(ROOT, 'src/features/transactions.js'), 'utf8');
    assert.match(txSrc, /dataToSync\.openingBalances = \{\s*cash: 0,/);
});
