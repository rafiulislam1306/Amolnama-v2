// tests/upgrade-recycle-rates.test.mjs — upgrade chunk D contracts
// Recycle (P1-11, P1-6, P2-9, P2-11, P2-17), Rates (P1-4, P2-9, P3-10),
// Catalog (P2-17, numeric XSS coercion). Static contracts: these modules
// pull in Firebase/DOM, so behavior is pinned by source shape here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundMoney } from '../src/utils/helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');
const recycle = read('src', 'features', 'recycle.js');
const rates = read('src', 'features', 'rates.js');
const catalog = read('src', 'features', 'catalog.js');

test('recycle sale is one transaction with status re-check (P1-11)', () => {
    assert.match(recycle, /runTransaction\(db, async \(txn\) => \{/);
    assert.match(recycle, /const simSnap = await txn\.get\(simRef\)/);
    assert.match(recycle, /\['arrived', 'scheduled'\]\.includes\(previousStatus\)/);
    assert.match(recycle, /txn\.set\(doc\(db, 'transactions', docId\), tx\)/);
    assert.match(recycle, /txn\.update\(simRef, \{/);
    assert.match(recycle, /previousStatus,/);
    assert.match(recycle, /history: arrayUnion\(\{/);
    assert.match(recycle, /historyId: generateUuid\(\)/);
    // No fire-and-forget sale write / separate SIM update remains.
    assert.doesNotMatch(recycle, /addDoc\(collection\(db, 'transactions'\)/);
});

test('recycle tx uses deterministic id, rounded money, impersonation meta (P1-6/P2-6)', () => {
    assert.match(recycle, /const clientTxId = generateUuid\(\)/);
    assert.match(recycle, /const docId = `tx_\$\{clientTxId\}`/);
    assert.match(recycle, /id: generateTxId\(\),\s*\n\s*clientTxId,\s*\n\s*docId,/);
    assert.match(recycle, /const safeAmount = roundMoney\(num\(amount\)\)/);
    assert.match(recycle, /getImpersonationAuditMeta\(AppState\)/);
});

test('recycle offline queues ONE recycle_sale entry; permission errors roll back', () => {
    assert.match(recycle, /kind: 'recycle_sale'/);
    assert.match(recycle, /queuedByUid: AppState\.currentUser\.uid/);
    assert.match(recycle, /delete safeTx\.timestamp/);
    assert.match(recycle, /isOfflineFirestoreError\(e\)/);
    assert.match(recycle, /rollbackOptimistic\(\)/);
    assert.match(recycle, /e\?\.code === 'permission-denied'/);
    // Dedupe guard so a retry cannot queue the same sale twice.
    assert.match(recycle, /offlineTxs\.some\(entry => entry\?\.clientTxId === clientTxId/);
});

test('recycle guards, archive warning, debounce, Dhaka dates, tel sanitize', () => {
    assert.match(recycle, /RECYCLE_DELETE_ROLES = \['admin', 'super_admin', 'owner'\]/); // old rule + super_admin
    assert.match(recycle, /requireApprovedLoggedIn\(\)/);
    assert.match(recycle, /limit\(101\)/);
    assert.match(recycle, /Archive: latest 100/);
    assert.match(recycle, /debounce\(\(\) => renderRecycleList\(\), 150\)/);
    assert.match(recycle, /getBusinessTomorrowISODate\(\)/);
    assert.match(recycle, /sanitizePhoneForTel\(sim\.alternativeNumber\)/);
    assert.match(recycle, /history: arrayUnion\(historyItem\)/);
    assert.doesNotMatch(recycle, /history: \[\.\.\.\(sim\.history/);
});

test('rates save/delete are real-role guarded transactional merges (P1-4/P2-9)', () => {
    assert.match(rates, /RATES_MANAGER_ROLES = \['center_manager', 'admin', 'super_admin', 'owner'\]/);
    assert.match(rates, /AppState\.realUser \? AppState\.realUserRole : null/);
    assert.equal((rates.match(/runTransaction\(db, async \(txn\) => \{/g) || []).length, 3);
    assert.match(rates, /current\.filter\(item => String\(item\?\.packageName \|\| ''\) !== packageName\)/);
    assert.doesNotMatch(rates, /setDoc\(doc\(db, 'global', 'rates'\), \{ packages: activeRatesList \}/);
    assert.match(rates, /collection\(db, 'audit_logs'\)/);
});

test('rates validation caps and rounded tax calc (P3-10)', () => {
    assert.match(rates, /MAX_RATE_VALUE = 999999/);
    assert.match(rates, /baseRaw <= MAX_RATE_VALUE/);
    assert.match(rates, /tariffExceptTax: roundMoney\(baseRaw\)/);
    assert.match(rates, /roundMoney\(baseValue \* 1\.3889\)\.toFixed\(2\)/);
    assert.equal(roundMoney(1.5 * 1.3889).toFixed(2), '2.08');
    assert.match(rates, /debounce\(\(\) => renderRatesList\(\), 150\)/);
    assert.match(rates, /aria-label', 'Select operator'/);
});

test('catalog search debounces only while typing; numerics coerced', () => {
    assert.match(catalog, /debounce\(\(\) => filterStoreCatalog\(null, \{ immediate: true \}\), 150\)/);
    assert.match(catalog, /document\.activeElement === searchEl/);
    assert.match(catalog, /roundMoney\(Math\.min\(999999, Math\.max\(0, num\(item\.price\)\)\)\)/);
    assert.match(catalog, /currentStockCount = rawStock === undefined \? Infinity : num\(rawStock\)/);
    // managerOnly gate unchanged (strict center_manager rule + static test).
    assert.match(catalog, /if \(item\.managerOnly && normalizeRole\(AppState\.currentUserRole\) !== 'center_manager'\) return;/);
});
