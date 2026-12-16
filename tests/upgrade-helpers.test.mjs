// tests/upgrade-helpers.test.mjs — audit-fix helper behavior (P0-1, P0-3, P1-6, P2-6, P2-8, P3-1)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getStrictDate, getBusinessISODate, roundMoney, toPaisa, num,
    generateUuid, generateReceiptNo, escapeHtml, escapeJsSingleQuote,
    safeImageUrl, sanitizePhoneForTel, isApprovedUser, debounce
} from '../src/utils/helpers.js';

test('business date is Asia/Dhaka regardless of device timezone (P2-8)', () => {
    // 2026-12-16T20:30:00Z = 2026-12-17 02:30 in Dhaka (UTC+6)
    assert.equal(getStrictDate(new Date('2026-12-16T20:30:00Z')), '17/12/2026');
    assert.equal(getBusinessISODate(new Date('2026-12-16T20:30:00Z')), '2026-12-17');
    // 2026-12-16T17:00:00Z = 23:00 Dhaka same day
    assert.equal(getStrictDate(new Date('2026-12-16T17:00:00Z')), '16/12/2026');
});

test('roundMoney/toPaisa exact paisa rounding (P2-6)', () => {
    assert.equal(roundMoney(457.505), 457.51);
    assert.equal(roundMoney(0.1 + 0.2), 0.3);
    assert.equal(roundMoney(-12.345), -12.35);
    assert.equal(roundMoney('abc'), 0);
    assert.equal(roundMoney(null), 0);
    assert.equal(toPaisa(457.50), 45750);
    assert.equal(toPaisa(0.01), 1);
    // split equality after rounding
    const total = roundMoney(100.005);
    const cash = roundMoney(60.005);
    assert.equal(roundMoney(cash + roundMoney(total - cash)), total);
});

test('num coerces type-confused stored values (P0-3)', () => {
    assert.equal(num('<img src=x onerror=alert(1)>'), 0);
    assert.equal(num('250'), 250);
    assert.equal(num(undefined), 0);
    assert.equal(num(NaN, 7), 7);
    assert.equal(num(Infinity), 0);
});

test('uuid + receipt uniqueness shape (P1-6)', () => {
    const ids = new Set(Array.from({ length: 500 }, () => generateUuid()));
    assert.equal(ids.size, 500);
    assert.match(generateReceiptNo(), /^TXN-\d{4}-[A-Z0-9]{8}$/);
});

test('escaping covers single quotes and JS contexts (P3-1)', () => {
    assert.equal(escapeHtml(`a'b"c<d>&`), 'a&#39;b&quot;c&lt;d&gt;&amp;');
    assert.equal(escapeJsSingleQuote(`';alert(1);//`), '\\x27;alert(1);//');
    assert.ok(!escapeJsSingleQuote('</script>').includes('</'));
});

test('safeImageUrl / sanitizePhoneForTel allowlists (P3-1)', () => {
    assert.equal(safeImageUrl('https://example.com/a.png'), 'https://example.com/a.png');
    assert.equal(safeImageUrl('javascript:alert(1)', 'fb'), 'fb');
    assert.equal(safeImageUrl('data:text/html;base64,x', 'fb'), 'fb');
    assert.equal(sanitizePhoneForTel('+880 1712-345678'), '+8801712345678');
    assert.equal(sanitizePhoneForTel('017" onclick="x'), '017');
});

test('approval gate grandfathers existing users (P0-1)', () => {
    assert.equal(isApprovedUser({ role: 'user' }), true);          // legacy doc, no field
    assert.equal(isApprovedUser({ approved: true }), true);
    assert.equal(isApprovedUser({ approved: false }), false);      // newly provisioned
    assert.equal(isApprovedUser({ disabled: true }), false);
    assert.equal(isApprovedUser(null), true);
});

test('debounce coalesces calls (P2-17)', async () => {
    let calls = 0;
    const fn = debounce(() => { calls++; }, 20);
    fn(); fn(); fn();
    await new Promise(r => setTimeout(r, 60));
    assert.equal(calls, 1);
});
