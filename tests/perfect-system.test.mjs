import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Minimal browser globals for modules that bind UI helpers on import.
globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
};
globalThis.document = {
    body: { appendChild: () => {}, classList: { add: () => {}, remove: () => {} } },
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    activeElement: null,
    getElementById: () => null,
    createElement: () => ({
        style: {}, dataset: {}, classList: { add: () => {}, remove: () => {} },
        setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}
    }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
};
globalThis.localStorage = {
    getItem: () => null, setItem: () => {}, removeItem: () => {}
};

const { DEVICE_MODEL_GROUPS, DEVICE_MODELS, STOCK_IN_ITEMS } =
    await import('../src/core/constants.js');
const { buildSubmitPayload, collectDeviceSales, excludedSummary } =
    await import('../src/features/eod/submit.js');
const { excludedSummary: uiExcludedSummary } =
    await import('../src/features/eod/eod-ui.js');
const { canonicalizeTransaction, matchDay } =
    await import('../src/features/eod/matching.js');
const transfers = await import('../src/features/transfers.js');
const stockIn = await import('../src/features/stock-in.js');
const { UPDATE_NOTICES } = await import('../src/utils/update-notices.js');

test('device models: exact Items registry, dynamic catalog merge', () => {
    for (const model of ['GDL G2', 'Pocket Router', 'Modem',
        'Alo CC Camera', 'Nokia 110 Power']) {
        assert.ok(DEVICE_MODELS.includes(model), model);
        assert.ok(STOCK_IN_ITEMS.includes(model), model);
    }
    assert.equal(DEVICE_MODELS.length, 157);
    assert.deepEqual(DEVICE_MODEL_GROUPS.map(g => [g.label, g.models.length]),
        [['Handset', 149], ['Device', 2], ['Alo', 6]]);
    const options = transfers.deviceModelOptions({
        globalCatalog: {
            a: { name: 'BENCO V91', cat: 'device' },
            b: { name: 'Prime', cat: 'new-sim' }
        },
        globalInventoryGroups: ['Nokia 110', 'Prime']
    });
    assert.ok(options.includes('BENCO V91'));
    assert.ok(options.includes('Nokia 110'));
    assert.equal(options.filter(m => m === 'Prime').length, 0);
});

test('device sales payload source: model/qty/price grouped, price variants separate', () => {
    const txs = [
        { type: 'Item', name: 'GDL G2', cat: 'device', deviceModel: 'GDL G2', qty: 2, amount: 2400, dateStr: '31/12/2026' },
        { type: 'Item', name: 'GDL G2', cat: 'device', deviceModel: 'GDL G2', qty: 1, amount: 1300, dateStr: '31/12/2026' },
        { type: 'Item', name: 'Pocket Router', cat: 'device', deviceModel: 'Pocket Router', qty: 1, amount: 2500, dateStr: '31/12/2026' },
        { type: 'adjustment', name: 'Handset Cash', handsetModel: 'Nokia 108', qty: 1, amount: 1500, dateStr: '31/12/2026' },
        { type: 'Item', name: 'Modem', cat: 'device', deviceModel: 'Modem', qty: 1, amount: 2000, dateStr: '30/12/2026' }
    ];
    assert.deepEqual(collectDeviceSales(txs, '31/12/2026'), [
        { item: 'GDL G2', qty: 2, price: 1200, source: 'App' },
        { item: 'GDL G2', qty: 1, price: 1300, source: 'App' },
        { item: 'Nokia 108', qty: 1, price: 1500, source: 'App' },
        { item: 'Pocket Router', qty: 1, price: 2500, source: 'App' }
    ]);
    const c = canonicalizeTransaction(txs[0]);
    assert.equal(c.kind, 'sale');
    assert.equal(c.item, 'GDL G2');
    const h = canonicalizeTransaction({
        type: 'adjustment', name: 'MFS Handover', qty: 1, amount: 500
    });
    assert.equal(h.kind, 'adjustment');

    const match = matchDay({
        agentWiseSummary: {
            sumon: {
                'Alo CC Camera': { qty: 1, amount: 3000 },
                'Pocket Router': { qty: 1, amount: 2500 }
            }
        },
        transactions: [{
            type: 'Item', name: 'Alo CC Camera A3A', cat: 'device',
            deviceModel: 'Alo CC Camera A3A', qty: 1, amount: 3200,
            agent: 'Sumon', dateStr: '31/12/2026'
        }],
        dateStr: '31/12/2026'
    });
    assert.equal(match.differences.length, 0);
    assert.ok(match.appOnly.some(r => r.item === 'Alo CC Camera A3A'));
    const { payload, errors } = buildSubmitPayload({
        dateStr: '31/12/2026', match,
        transactions: [{
            type: 'Item', name: 'Alo CC Camera A3A', cat: 'device',
            deviceModel: 'Alo CC Camera A3A', qty: 1, amount: 3200,
            dateStr: '31/12/2026'
        }]
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(payload.devices, [
        { item: 'Alo CC Camera A3A', qty: 1, price: 3200, source: 'App' },
        { item: 'Pocket Router', qty: 1, price: 2500, source: 'Report' }
    ]);
});

test('excluded summary: aggregated counts only', () => {
    const rows = [
        { item: 'Ownership Transfer FOC', reportQty: 40 },
        { item: 'Ownership Transfer FOC', reportQty: 39 },
        { item: 'SIM Verification', reportQty: 5 },
        { item: 'Prepaid Balance Refund', reportQty: 1 }
    ];
    const expected = [
        { item: 'Ownership Transfer FOC', qty: 79 },
        { item: 'Prepaid Balance Refund', qty: 1 },
        { item: 'SIM Verification', qty: 5 }
    ];
    assert.deepEqual(excludedSummary(rows), expected);
    assert.deepEqual(uiExcludedSummary(rows), expected);
    const match = matchDay({
        agentWiseSummary: {
            sumon: { 'Ownership Transfer FOC': { qty: 10, amount: 0 } },
            wahid: { 'Ownership Transfer FOC': { qty: 5, amount: 0 } }
        },
        transactions: [],
        dateStr: '31/12/2026'
    });
    assert.deepEqual(excludedSummary(match.excluded),
        [{ item: 'Ownership Transfer FOC', qty: 15 }]);
});

test('Stock In: roles, validation, deterministic id, POST type stock-in', async () => {
    assert.ok(stockIn.canStockIn('admin'));
    assert.ok(stockIn.canStockIn('manager'));
    assert.ok(stockIn.canStockIn('owner'));
    assert.ok(stockIn.canStockIn('center_manager'));
    assert.equal(stockIn.canStockIn('user'), false);

    const actor = { uid: 'uid-1', name: 'Rafi', role: 'admin' };
    const input = {
        date: '31/12/2026', item: 'GDL G2', qty: 3,
        liftingPrice: 1000, invoice: 'INV-1'
    };
    const a = stockIn.buildStockInPayload(input, actor, { todayStr: '31/12/2026' });
    const b = stockIn.buildStockInPayload(input, actor, { todayStr: '31/12/2026' });
    assert.ok(a.ok);
    assert.equal(a.payload.type, 'stock-in');
    assert.equal(a.payload.stockInId, b.payload.stockInId);
    assert.match(a.payload.stockInId, /^stockin_2026-12-31_[0-9a-f]{12}$/);
    assert.equal(a.payload.total, 3000);

    const bad = stockIn.buildStockInPayload(
        { ...input, invoice: '' }, actor, { todayStr: '31/12/2026' });
    assert.equal(bad.ok, false);
    assert.match(bad.errors[0], /invoice/i);
    const wrongMonth = stockIn.buildStockInPayload(
        { ...input, date: '30/11/2026' }, actor, { todayStr: '31/12/2026' });
    assert.equal(wrongMonth.ok, false);
    // Rolled back to Dec on 2 Jan: Dec date writes Dec, Jan blocked.
    const decActive = stockIn.buildStockInPayload(
        input, actor, { todayStr: '02/01/2027', activeMonthKey: '2026-12' });
    assert.ok(decActive.ok);
    assert.equal(decActive.payload.targetMonthKey, '2026-12');
    const janBlocked = stockIn.buildStockInPayload(
        { ...input, date: '02/01/2027' }, actor,
        { todayStr: '02/01/2027', activeMonthKey: '2026-12' });
    assert.equal(janBlocked.ok, false);
    assert.match(janBlocked.errors[0], /Active sheet is 2026-12/);

    let sent = null;
    const proof = await stockIn.postStockIn(
        { configured: true, url: 'https://script.google.com/x', secret: 's'.repeat(20) },
        a.payload,
        {
            fetchImpl: async (url, opts) => {
                sent = { url, body: JSON.parse(opts.body) };
                return {
                    json: async () => ({
                        ok: true, stockInId: a.payload.stockInId, hash: a.payload.hash
                    })
                };
            }
        });
    assert.equal(proof.ok, true);
    assert.equal(sent.body.type, 'stock-in');
    assert.equal(sent.body.secret.length, 20);

    const audit = stockIn.buildStockInAudit(a.payload, actor, 'verified');
    assert.equal(audit.action, 'stock-in-verified');
    assert.equal(audit.byUid, 'uid-1');
    assert.equal(audit.details.invoice, 'INV-1');
});

function mockSheet(initialRows = []) {
    const rows = initialRows.map(r => [...r]);
    return {
        rows,
        getAllValues: () => rows.map(r => [...r]),
        appendRow: (row) => { rows.push([...row]); },
        writeRow: (rowNum, row) => { rows[rowNum - 1] = [...row]; }
    };
}

test('Apps Script Stock In: appends once, idempotent, rejects bad role/month', () => {
    const code = fs.readFileSync('apps-script/EodSubmit.gs', 'utf8');
    const context = vm.createContext({ console });
    vm.runInContext(code, context);
    const actor = { uid: 'uid-1', name: 'Rafi', role: 'admin' };
    const { payload } = stockIn.buildStockInPayload({
        date: '31/12/2026', item: 'GDL G2', qty: 3,
        liftingPrice: 1000, invoice: 'INV-1'
    }, actor, { todayStr: '31/12/2026' });

    const stockSheet = mockSheet([
        ['Date', 'Invoice No', 'Item', 'Qty', 'Unit Lifting', 'Total']
    ]);
    const log = mockSheet([
        ['At', 'Mode', 'SubmitId', 'Date', 'Tab', 'Hash', 'By', 'PriorCells', 'Result', 'Note']
    ]);
    let backups = 0;
    const env = {
        secret: 's'.repeat(20),
        nowIso: () => '2026-12-31T00:00:00.000Z',
        getDaySheet: () => null,
        getStockInSheet: () => stockSheet,
        getWorkbookMonthKey: () => '2026-12',
        getLogSheet: () => log,
        backupOnce: () => (backups++ === 0 ? 'backup' : '')
    };
    const execute = context.eodExecute_;
    const first = execute({ ...payload, secret: env.secret }, env);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.row, 2);
    assert.equal(stockSheet.rows.length, 2);
    assert.equal(stockSheet.rows[1][1], 'INV-1');
    assert.equal(stockSheet.rows[1][2], 'GDL G2');
    assert.equal(stockSheet.rows[1][3], 3);
    assert.equal(stockSheet.rows[1][4], 1000);
    assert.equal(stockSheet.rows[1][5], '=ROUND(D2*E2,2)');
    assert.equal(log.rows[1][1], 'stockIn');

    const retry = execute({ ...payload, secret: env.secret }, env);
    assert.equal(retry.ok, true);
    assert.equal(retry.duplicate, true);
    assert.equal(stockSheet.rows.length, 2);
    assert.equal(backups, 1);

    const badRole = stockIn.buildStockInPayload({
        date: '31/12/2026', item: 'Modem', qty: 1,
        liftingPrice: 500, invoice: 'INV-2'
    }, { uid: 'uid-2', name: 'Agent', role: 'user' },
    { todayStr: '31/12/2026' }).payload;
    assert.equal(execute({ ...badRole, secret: env.secret }, env).ok, false);
    assert.equal(stockSheet.rows.length, 2);

    const wrongMonthEnv = { ...env, getWorkbookMonthKey: () => '2027-01' };
    const other = stockIn.buildStockInPayload({
        date: '31/12/2026', item: 'Modem', qty: 1,
        liftingPrice: 500, invoice: 'INV-3'
    }, actor, { todayStr: '31/12/2026' }).payload;
    const wrong = execute({ ...other, secret: env.secret }, wrongMonthEnv);
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /Wrong month/);
});

test('UI contracts: no Expense option, model select, Stock In, notice, Day Close default ON', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    assert.doesNotMatch(html, /Expense \/ Donation|value="expense"/);
    // Cash Actions standard: big buttons, handover only Center link.
    assert.match(html, /data-cash-action="device_sale"[^>]*>Device Sale/);
    assert.match(html, /data-cash-action="cash_drop"[^>]*>Cash Drop/);
    assert.match(html, /data-cash-action="receive_cash"[^>]*>Receive Cash/);
    assert.doesNotMatch(html, /value="cash_handover"|value="mfs_handover"/);
    assert.match(html, /class="cash-handover-link"/);
    assert.match(html, /<input type="text" id="mgr-cash-handset-model"/);
    assert.match(html, /id="mgr-cash-device-qty"/);
    assert.match(html, /id="modal-stock-in"/);
    assert.match(html, /id="stock-in-bar"/);
    assert.match(html, /onclick="openStockInModal\(\)"/);
    const state = fs.readFileSync('src/core/state.js', 'utf8');
    assert.match(state, /eodReconciliation: true/);
    const notice = UPDATE_NOTICES.find(n => n.id === '2026-12-31-device-handover');
    assert.ok(notice);
    assert.deepEqual(notice.lines, [
        'Device Sale: select the model, quantity, selling price, and Cash or MFS.',
        'Use Cash Handover or MFS Handover. There is no Expense option.'
    ]);
});

test('Stock In timeout fix: scoped repair + longer app timeout', () => {
    const script = fs.readFileSync('apps-script/EodSubmit.gs', 'utf8');
    assert.doesNotMatch(script, /eodRepairFormulas_\(env, \['Stock In', 'Master Database'\]\)/);
    assert.match(fs.readFileSync('src/features/stock-in.js', 'utf8'),
        /timeoutMs = 90000/);
    assert.match(fs.readFileSync('src/features/eod/submit-store.js', 'utf8'),
        /timeoutMs = 120000/);
});
