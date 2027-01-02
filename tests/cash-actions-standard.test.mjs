import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    CASH_ACTIONS, buildCashAction, classifyCashAction,
    deviceSaleTotal, isCashDropTx, isHandoverTx, normalizeCashAction
} from '../src/features/cash-actions.js';
import { collectHandovers } from '../src/features/eod/submit.js';
import { expectedByAgent } from '../src/features/eod/handover.js';
import { matchesLedgerCategory } from '../src/utils/ledger-filters.js';
import { UPDATE_NOTICES } from '../src/utils/update-notices.js';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('standard: exactly three big actions, no handover action', () => {
    assert.deepEqual(CASH_ACTIONS.map(a => a.label),
        ['Device Sale', 'Cash Drop', 'Receive Cash']);
    assert.equal(normalizeCashAction('cash_handover'), '');
    assert.equal(normalizeCashAction('mfs_handover'), '');
    assert.equal(normalizeCashAction('drop_manager'), '');
    // Same-meaning legacy aliases still map; handover never maps
    // to Cash Drop (different money meaning).
    assert.equal(normalizeCashAction('handset_cash'), 'device_sale');
    assert.equal(normalizeCashAction('receive_float'), 'receive_cash');
    const rejected = buildCashAction({ action: 'cash_handover', amount: 500 });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /Cash Handover is in Center/);
    assert.match(rejected.error, /Cash Drop is separate/);
});

test('Cash Drop: recipient recorded, drawer cash decreases, distinct label', () => {
    const built = buildCashAction({
        action: 'cash_drop', amount: 5000, recipient: 'Manager'
    });
    assert.equal(built.ok, true);
    assert.deepEqual(built.fields, {
        type: 'adjustment', name: 'Cash Drop', trackAs: 'Physical Cash',
        amount: 5000, qty: 1, payment: 'Cash Drop to Manager',
        cashAmt: -5000, mfsAmt: 0,
        cashAction: 'cash_drop', recipientRole: 'Manager'
    });
    const owner = buildCashAction({
        action: 'cash_drop', amount: 100, recipient: 'owner'
    });
    assert.equal(owner.fields.recipientRole, 'Owner');
    assert.equal(owner.fields.payment, 'Cash Drop to Owner');
    assert.equal(buildCashAction({ action: 'cash_drop', amount: 100 }).ok, false);
    assert.equal(buildCashAction({
        action: 'cash_drop', amount: 100, recipient: 'Agent'
    }).field, 'counterparty');
    assert.equal(buildCashAction({
        action: 'cash_drop', amount: 0, recipient: 'Manager'
    }).ok, false);
    assert.equal(isCashDropTx(built.fields), true);
    assert.equal(isHandoverTx(built.fields), false);
    assert.equal(classifyCashAction(built.fields), 'cash_drop');
});

test('Receive Cash: source Manager/Owner recorded, drawer increases', () => {
    const mgr = buildCashAction({
        action: 'receive_cash', amount: 2000, source: 'Manager'
    });
    assert.equal(mgr.fields.name, 'Receive Cash from Manager');
    assert.equal(mgr.fields.cashAmt, 2000);
    assert.equal(mgr.fields.sourceRole, 'Manager');
    assert.equal(mgr.fields.payment, 'Cash In');
    const owner = buildCashAction({
        action: 'receive_float', amount: 2000, source: 'Owner'
    });
    assert.equal(owner.fields.name, 'Receive Cash from Owner');
    assert.equal(owner.fields.sourceRole, 'Owner');
    assert.equal(buildCashAction({
        action: 'receive_cash', amount: 10
    }).field, 'counterparty');
    assert.equal(classifyCashAction(mgr.fields), 'receive_float');
});

test('Device Sale: Model Qty Price Payment Total, split Cash/MFS', () => {
    const cash = buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 2,
        amount: 3099, payment: 'Cash'
    });
    assert.equal(cash.fields.amount, 6198);
    assert.equal(cash.fields.cashAmt, 6198);
    assert.equal(cash.fields.mfsAmt, 0);
    assert.equal(cash.fields.unitPrice, 3099);
    assert.equal(cash.fields.type, 'Item');
    assert.equal(cash.fields.cat, 'device');

    const split = buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1,
        amount: 3099, payment: 'Split', splitCash: 2000, splitMfs: 1099
    });
    assert.equal(split.ok, true);
    assert.equal(split.fields.payment, 'Split');
    assert.equal(split.fields.cashAmt + split.fields.mfsAmt,
        split.fields.amount);
    assert.equal(deviceSaleTotal(1, 3099), 3099);
    assert.equal(deviceSaleTotal(2, 3099), 6198);
    assert.equal(deviceSaleTotal(0, 3099), 0);

    // Split must add up to Total; negative sides rejected.
    assert.equal(buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1, amount: 3099,
        payment: 'Split', splitCash: 2000, splitMfs: 1000
    }).field, 'split');
    assert.equal(buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1, amount: 3099,
        payment: 'Split', splitCash: -1, splitMfs: 3100
    }).field, 'split');
    // One-sided split is labelled honestly as Cash/MFS.
    assert.equal(buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1, amount: 3099,
        payment: 'Split', splitCash: 3099, splitMfs: 0
    }).fields.payment, 'Cash');
    assert.equal(buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1, amount: 3099,
        payment: 'Split', splitCash: '', splitMfs: 3099
    }).field, 'split');
    assert.equal(buildCashAction({
        action: 'device_sale', model: '', qty: 1, amount: 10, payment: 'Cash'
    }).field, 'model');
    assert.equal(buildCashAction({
        action: 'device_sale', model: 'Nokia 151', qty: 1, amount: 10
    }).field, 'payment');
    assert.equal(classifyCashAction(split.fields), 'device_sale');
});

test('Cash Drop never duplicates into Final Submit handover aggregation', () => {
    const drop = buildCashAction({
        action: 'cash_drop', amount: 5000, recipient: 'Manager'
    }).fields;
    const txs = [
        { ...drop, dateStr: '02/01/2027' },
        // Legacy labels still aggregate exactly as before.
        { type: 'adjustment', name: 'Cash Handover', amount: 600,
            cashAmt: -600, mfsAmt: 0, dateStr: '02/01/2027' },
        { type: 'adjustment', name: 'Manager Drop', amount: 50,
            cashAmt: -50, mfsAmt: 0, dateStr: '02/01/2027' },
        { type: 'adjustment', name: 'MFS Handover', amount: 700,
            cashAmt: 0, mfsAmt: -700, dateStr: '02/01/2027' },
        { type: 'adjustment', name: 'Receive Cash from Owner',
            amount: 2000, cashAmt: 2000, mfsAmt: 0, dateStr: '02/01/2027' }
    ];
    assert.deepEqual(collectHandovers(txs, '02/01/2027'), [
        { name: 'Cash Handover', amount: 650, source: 'App' },
        { name: 'MFS Handover', amount: 700, source: 'App' }
    ]);
    // A drop alone produces no handover row at all.
    assert.deepEqual(collectHandovers([txs[0]], '02/01/2027'), []);
});

test('handover expected: drop lowers remaining, receive raises, handover excluded', () => {
    const txs = [
        { agentId: 'a1', agentName: 'Sumon', dateStr: '02/01/2027',
            name: 'Prime', type: 'Item', cashAmt: 10000, mfsAmt: 0 },
        { agentId: 'a1', agentName: 'Sumon', dateStr: '02/01/2027',
            name: 'Cash Drop', type: 'adjustment', cashAction: 'cash_drop',
            recipientRole: 'Manager', cashAmt: -5000, mfsAmt: 0 },
        { agentId: 'a1', agentName: 'Sumon', dateStr: '02/01/2027',
            name: 'Receive Cash from Owner', type: 'adjustment',
            cashAction: 'receive_cash', sourceRole: 'Owner',
            cashAmt: 2000, mfsAmt: 0 },
        { agentId: 'a1', agentName: 'Sumon', dateStr: '02/01/2027',
            name: 'Cash Handover', type: 'adjustment',
            cashAmt: -7000, mfsAmt: 0 }
    ];
    const row = [...expectedByAgent(txs, '02/01/2027').values()][0];
    assert.equal(row.expectedCash, 7000);
});

test('history/report compatibility: legacy labels keep their buckets', () => {
    assert.equal(classifyCashAction(
        { type: 'adjustment', name: 'Cash Handover' }), 'cash_handover');
    assert.equal(classifyCashAction(
        { type: 'adjustment', name: 'MFS Handover' }), 'mfs_handover');
    assert.equal(classifyCashAction(
        { type: 'adjustment', name: 'Manager Drop' }), 'cash_handover');
    assert.equal(classifyCashAction(
        { type: 'adjustment', name: 'Receive Cash from Manager' }),
        'receive_float');
    assert.equal(classifyCashAction(
        { type: 'adjustment', name: 'Handset Cash', handsetModel: 'GDL G2' }),
        'device_sale');
    assert.equal(isHandoverTx({ name: 'Manager Drop' }), true);
    assert.equal(isHandoverTx({ name: 'Cash Drop' }), false);
    // Ledger Cash Actions filter: adjustments + device sales.
    assert.equal(matchesLedgerCategory(
        { type: 'adjustment', name: 'Cash Drop' }, 'cash_actions'), true);
    assert.equal(matchesLedgerCategory(
        { type: 'Item', cashAction: 'device_sale' }, 'cash_actions'), true);
    assert.equal(matchesLedgerCategory(
        { type: 'Item', name: 'Prime' }, 'cash_actions'), false);
});

test('UI: big buttons, handover link only, device field order', () => {
    const html = read('../index.html');
    const modal = html.slice(
        html.indexOf('id="modal-manager-cash"'),
        html.indexOf('id="modal-stock-in"'));
    // Three big buttons in order; no dropdown, no handover option.
    const order = ['device_sale', 'cash_drop', 'receive_cash']
        .map(id => modal.indexOf(`data-cash-action="${id}"`));
    assert.ok(order.every(i => i >= 0));
    assert.ok(order[0] < order[1] && order[1] < order[2]);
    assert.match(modal, /class="cash-action-btn"[^>]*>Device Sale/);
    assert.match(modal, /class="cash-action-btn"[^>]*>Cash Drop/);
    assert.match(modal, /class="cash-action-btn"[^>]*>Receive Cash/);
    assert.doesNotMatch(modal, /value="cash_handover"|value="mfs_handover"/);
    assert.doesNotMatch(modal, /<option value="receive_float"/);
    assert.doesNotMatch(modal, /id="mgr-cash-action" class="settings-input"/);
    // Handover only as a Center link.
    assert.match(modal,
        /class="cash-handover-link" onclick="openCashHandoverFromCashActions\(\)">Cash Handover →/);
    assert.match(modal, /Center tab · Declare · Approve · Final count/);
    // Device order: Model, Qty, Price, Payment, Total.
    const fields = ['mgr-cash-handset-model', 'mgr-cash-device-qty',
        'mgr-cash-amount', 'mgr-cash-payment', 'mgr-cash-total']
        .map(id => modal.indexOf(`id="${id}"`));
    assert.ok(fields.every(i => i >= 0));
    assert.deepEqual([...fields].sort((a, b) => a - b), fields);
    assert.match(modal, /<option value="Split">Split — Cash \+ MFS<\/option>/);
    assert.match(modal, /id="mgr-cash-split-cash"/);
    assert.match(modal, /id="mgr-cash-split-mfs"/);
    assert.match(modal, /id="mgr-cash-counterparty"/);
    assert.match(modal, /<option value="Manager">Manager<\/option>/);
    assert.match(modal, /<option value="Owner">Owner<\/option>/);
    // Center handover card still exists (the link target).
    assert.match(html, /id="cash-handover-root"/);

    const transfers = read('../src/features/transfers.js');
    assert.match(transfers, /export function selectManagerCashAction/);
    assert.match(transfers, /export function openCashHandoverFromCashActions/);
    assert.match(transfers, /switchTab\('report', 'Center Report'\)/);
    // Permissions unchanged: same gate as before.
    assert.match(transfers, /export function canUserPerformCashActions\(\) \{\n    if \(AppState\.currentSessionId\) return true;/);
    assert.match(transfers, /canPerformCashActions/);
    const main = read('../src/main.js');
    assert.match(main, /selectManagerCashAction, openCashHandoverFromCashActions/);

    const reports = read('../src/features/reports.js');
    assert.match(reports, /\{ key: 'cash_drop', title: 'Cash Drop' \}/);
    assert.match(reports, /\{ key: 'cash_handover', title: 'Cash Handover' \}/);
    assert.match(reports, /\{ key: 'mfs_handover', title: 'MFS Handover' \}/);

    const notice = UPDATE_NOTICES.find(n => n.id === '2027-01-02-cash-actions');
    assert.ok(notice);
    assert.deepEqual(notice.lines, [
        'Cash Actions: Device Sale, Cash Drop, Receive Cash.',
        'Cash Handover is in Center. Cash Drop is separate.'
    ]);
});
