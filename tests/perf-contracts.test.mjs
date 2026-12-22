// tests/perf-contracts.test.mjs — startup/sale performance guard contracts.
// Source-level contracts (same style as other upgrade contract tests) so a
// future edit cannot silently re-serialize the startup waterfall or
// re-add the duplicate stock scan to the sale path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('startup: global settings prefetch starts before user doc resolves', () => {
    const src = read('src/core/app-init.js');
    const prefetch = src.indexOf('globalSettingsPromise');
    const userDoc = src.indexOf('await getDoc(realUserDocRef)');
    assert.ok(prefetch > -1 && userDoc > -1 && prefetch < userDoc);
    assert.match(src, /await globalSettingsPromise/);
});

test('startup: profile sync write is conditional and never awaited', () => {
    const src = read('src/core/app-init.js');
    assert.doesNotMatch(src, /await setDoc\(realUserDocRef, \{ email:/);
    assert.match(src, /realUserData\.email !== \(realUser\.email/);
});

test('startup: recycle listener deferred, store catalog not built at boot', () => {
    const src = read('src/core/app-init.js');
    assert.match(src, /setTimeout\(\(\) => \{\s*try \{ initRecycleListener\(\)/);
    assert.doesNotMatch(src, /window\.renderAppUI\(\)/);
});

test('sale: no duplicate verifyStockBeforeWrite scan in addTransactionToCloud', () => {
    const src = read('src/features/transactions.js');
    const start = src.indexOf('export async function addTransactionToCloud');
    const end = src.indexOf('// --- Offline queue helpers', start);
    const body = src.slice(start, end);
    assert.doesNotMatch(body, /verifyStockBeforeWrite\(tx\)/);
    // Optimistic injection + instant flash before the guarded write.
    assert.ok(body.indexOf('AppState.transactions.push(optimisticTx)') < body.indexOf('writeGuardedTransactions([tx])'));
    assert.match(body, /showFlashMessage\(confirmMsg\)/);
});

test('sale: renderTxViews renders only the active tab', () => {
    const src = read('src/features/transactions.js');
    const start = src.indexOf('function renderTxViews');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    assert.match(body, /isActive\('tab-desk'\)/);
    assert.match(body, /isActive\('tab-report'\)/);
    assert.match(body, /isActive\('tab-store'\)/);
    assert.match(body, /needsRender\.desk = true/);
});

test('guard: transaction reads are parallel', () => {
    const src = read('src/features/stock-guard-write.js');
    assert.match(src, /Promise\.all\(groups\.map\(group => txn\.get/);
    assert.match(src, /Promise\.all\(guarded\.map\(tx => txn\.get/);
});

test('index: fonts async + firestore preconnect', () => {
    const html = read('index.html');
    assert.match(html, /rel="preload" as="style" href="https:\/\/fonts\.googleapis\.com/);
    assert.match(html, /rel="preconnect" href="https:\/\/firestore\.googleapis\.com"/);
});
