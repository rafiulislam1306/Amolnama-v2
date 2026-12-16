// Behavior tests for pure helpers (audit P2-23: call real functions and
// assert on outputs, instead of regex-matching source text).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getStrictDate, getBusinessISODate, roundMoney, toPaisa, num,
    safeImageUrl, sanitizePhoneForTel, isApprovedUser, debounce,
    safeJsonParse, generateTxId, generateReceiptNo, generateUuid
} from '../src/utils/helpers.js';
import { computeFilteredLedgerTotal, sortLedgerTransactions, matchesLedgerCategory } from '../src/utils/ledger-filters.js';

test('business date is Asia/Dhaka regardless of device timezone (P2-8)', () => {
    // 2026-12-16 20:30 UTC = 2026-12-17 02:30 in Dhaka (UTC+6)
    assert.equal(getStrictDate(new Date('2026-12-16T20:30:00Z')), '17/12/2026');
    assert.equal(getBusinessISODate(new Date('2026-12-16T20:30:00Z')), '2026-12-17');
    assert.equal(getStrictDate(new Date('2026-12-16T10:00:00Z')), '16/12/2026');
});

test('money rounding is exact paisa half-up (P2-6)', () => {
    assert.equal(roundMoney(457.505), 457.51);
    assert.equal(roundMoney(0.1 + 0.2), 0.3);
    assert.equal(roundMoney(-10.005), -10.01);
    assert.equal(roundMoney('abc'), 0);
    assert.equal(roundMoney(Infinity), 0);
    assert.equal(toPaisa(12.34), 1234);
    assert.equal(toPaisa('x'), 0);
    // split parts rounded separately still sum to the rounded total here
    assert.equal(roundMoney(33.335) + roundMoney(66.665), 100.01);
});

test('num() coerces type-confused stored values safely (P0-3)', () => {
    assert.equal(num('<img src=x onerror=alert(1)>'), 0);
    assert.equal(num('42.5'), 42.5);
    assert.equal(num(null), 0);
    assert.equal(num(undefined, 7), 7);
    assert.equal(num(NaN, 3), 3);
});

test('approval gate grandfathers existing users (P0-1)', () => {
    assert.equal(isApprovedUser({ role: 'user' }), true); // legacy doc, no field
    assert.equal(isApprovedUser({ approved: true }), true);
    assert.equal(isApprovedUser({ approved: false }), false);
    assert.equal(isApprovedUser({ approved: true, disabled: true }), false);
    assert.equal(isApprovedUser(null), true);
});

test('safeImageUrl / sanitizePhoneForTel allowlists (P3-1)', () => {
    assert.equal(safeImageUrl('https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(safeImageUrl('javascript:alert(1)'), '');
    assert.equal(safeImageUrl('data:text/html;base64,PHNjcmlwdD4='), '');
    assert.equal(safeImageUrl('data:image/png;base64,iVBOR'), 'data:image/png;base64,iVBOR');
    assert.equal(sanitizePhoneForTel('+880 1712-345678'), '+8801712345678');
    assert.equal(sanitizePhoneForTel('017"><script>'), '017');
});

test('safeJsonParse never throws on corrupted storage', () => {
    assert.deepEqual(safeJsonParse('{"a":1}'), { a: 1 });
    assert.equal(safeJsonParse('{broken', 'fb'), 'fb');
    assert.equal(safeJsonParse('', 'fb'), 'fb');
    assert.equal(safeJsonParse(null, 'fb'), 'fb');
});

test('ids are unique/monotonic enough for idempotent writes (P1-6)', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generateTxId()));
    assert.equal(ids.size, 1000);
    assert.match(generateReceiptNo(), /^TXN-\d{4}-[A-Z0-9]{8}$/);
    assert.notEqual(generateUuid(), generateUuid());
});

test('debounce collapses rapid calls to the last one', async () => {
    const calls = [];
    const fn = debounce((v) => calls.push(v), 10);
    fn(1); fn(2); fn(3);
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual(calls, [3]);
});

test('ledger total is signed and split-aware (P2-11)', () => {
    const txs = [
        { amount: 100, cashAmt: 60, mfsAmt: 40, payment: 'Split' },
        { amount: -30, cashAmt: -30, mfsAmt: 0, payment: 'Cash' },
        { amount: 'x', payment: 'Cash' },
        null
    ];
    assert.equal(computeFilteredLedgerTotal(txs, 'all'), 70);
    assert.equal(computeFilteredLedgerTotal(txs, 'Cash'), 30);
    assert.equal(computeFilteredLedgerTotal(txs, 'MFS'), 40);
});

test('ledger sort + category matching behave on real data', () => {
    // Sort key is the monotonic numeric tx id (generateTxId), newest first;
    // Firestore timestamp is only a fallback for non-numeric ids.
    const txs = [
        { id: 100, type: 'sale' },
        { id: 300, type: 'sale' },
        { id: 200, type: 'adjustment' }
    ];
    assert.deepEqual(sortLedgerTransactions(txs, 'newest').map(t => t.id), [300, 200, 100]);
    assert.deepEqual(sortLedgerTransactions(txs, 'oldest').map(t => t.id), [100, 200, 300]);
    assert.equal(matchesLedgerCategory({ type: 'adjustment' }, 'cash_actions'), true);
    assert.equal(matchesLedgerCategory({ type: 'sale' }, 'cash_actions'), false);
});
