// tests/deep-resilience-stress.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// --- Lightweight DOM & Storage Harness ---
class MockClassList {
    constructor() { this.classes = new Set(); }
    add(...names) { names.forEach(n => this.classes.add(n)); }
    remove(...names) { names.forEach(n => this.classes.delete(n)); }
    toggle(name, force) {
        if (force === true) { this.classes.add(name); return true; }
        if (force === false) { this.classes.delete(name); return false; }
        if (this.classes.has(name)) { this.classes.delete(name); return false; }
        this.classes.add(name);
        return true;
    }
    contains(name) { return this.classes.has(name); }
}

class MockElement {
    constructor(tag = 'div', id = '') {
        this.tagName = tag.toUpperCase();
        this.id = id;
        this.classList = new MockClassList();
        this.style = {};
        this.dataset = {};
        this.attributes = new Map();
        this.children = [];
        this.parentNode = null;
        this.listeners = new Map();
        this.value = '';
        this.innerText = '';
        this.innerHTML = '';
        this.disabled = false;
        this.selectedIndex = -1;
        this.options = [];
        this.isConnected = true;
    }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    insertBefore(newNode, refNode) {
        newNode.parentNode = this;
        const idx = this.children.indexOf(refNode);
        if (idx >= 0) this.children.splice(idx, 0, newNode);
        else this.children.push(newNode);
        return newNode;
    }
    remove() {
        if (this.parentNode) {
            const idx = this.parentNode.children.indexOf(this);
            if (idx >= 0) this.parentNode.children.splice(idx, 1);
            this.parentNode = null;
        }
    }
    closest() { return null; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
            if (sel === '.custom-options.open' && n.classList.contains('custom-options') && n.classList.contains('open')) res.push(n);
            if (sel === '.custom-trigger-text' && n.classList.contains('custom-trigger-text')) res.push(n);
            n.children.forEach(walk);
        };
        this.children.forEach(walk);
        return res;
    }
    addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
    }
    focus() {}
    scrollIntoView() {}
}

const storageMap = new Map();
let throwOnStorageSet = false;

globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => {
        if (throwOnStorageSet) throw new Error('QuotaExceededError');
        storageMap.set(k, String(v));
    },
    removeItem: (k) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); }
};

const domById = new Map();
const docEventListeners = new Map();
const windowEventListeners = new Map();
let mockQueryAllMap = new Map();

function ensureEl(id, tag = 'div') {
    if (!domById.has(id)) domById.set(id, new MockElement(tag, id));
    return domById.get(id);
}

const mockBody = new MockElement('body');

globalThis.window = {
    Amolnama: {},
    innerHeight: 900,
    addEventListener: (ev, fn) => {
        if (!windowEventListeners.has(ev)) windowEventListeners.set(ev, []);
        windowEventListeners.get(ev).push(fn);
    },
    removeEventListener: () => {},
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', overflowY: 'visible' })
};

globalThis.document = {
    body: mockBody,
    documentElement: new MockElement('html'),
    activeElement: mockBody,
    getElementById: (id) => ensureEl(id),
    createElement: (tag) => new MockElement(tag),
    querySelector: (sel) => {
        if (sel === '#modal-manager-cash .btn-primary-full') return ensureEl('mgr-cash-submit', 'button');
        if (sel === '#modal-main-stock .btn-primary-full') return ensureEl('main-stock-submit', 'button');
        if (sel === '#modal-return-stock .btn-primary-full') return ensureEl('return-stock-submit', 'button');
        if (sel === '#modal-edit-tx .btn-primary-full') return ensureEl('edit-tx-submit', 'button');
        return null;
    },
    querySelectorAll: (sel) => mockQueryAllMap.get(sel) || [],
    addEventListener: (ev, fn) => {
        if (!docEventListeners.has(ev)) docEventListeners.set(ev, []);
        docEventListeners.get(ev).push(fn);
    },
    removeEventListener: () => {}
};

try {
    Object.defineProperty(globalThis, 'navigator', {
        value: { onLine: true, vibrate: () => true },
        configurable: true,
        writable: true
    });
} catch (_) {
    globalThis.navigator.onLine = true;
}

globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
};
globalThis.requestAnimationFrame = (fn) => fn();

// Imports under test
const helpers = await import('../src/utils/helpers.js');
const uiHelpers = await import('../src/utils/ui-helpers.js');
const { AppState, resetAppState } = await import('../src/core/state.js');
const transfers = await import('../src/features/transfers.js');
const transactions = await import('../src/features/transactions.js');
const reports = await import('../src/features/reports.js');
const authMod = await import('../src/features/auth.js');
const { ReadCache } = await import('../src/utils/read-cache.js');
const ledgerFilters = await import('../src/utils/ledger-filters.js');
const stockAlerts = await import('../src/utils/stock-alerts.js');
const sessionGuard = await import('../src/utils/session-guard.js');

test('Deep Resilience & Adversarial Stress Suite', async (t) => {

    await t.test('1. Monotonic Tx ID burst: 10,000 synchronous IDs have zero collisions', () => {
        const seen = new Set();
        let prev = 0;
        for (let i = 0; i < 10000; i++) {
            const id = helpers.generateTxId();
            assert.ok(Number.isSafeInteger(id), 'ID must be a safe integer');
            assert.ok(id > prev, `ID ${id} must be strictly greater than previous ${prev}`);
            seen.add(id);
            prev = id;
        }
        assert.equal(seen.size, 10000);
    });

    await t.test('2. Corrupted & QuotaExceeded localStorage never crashes storage, network banner, or Profile Hub', () => {
        storageMap.clear();
        const corruptPayloads = ['{broken', '[1,2,', 'undefined', 'null', '', '"just a string"', '12345'];

        for (const bad of corruptPayloads) {
            storageMap.set('amolnama_offline_txs', bad);
            storageMap.set('amolnama_offline_sessions', bad);
            storageMap.set('amolnama_cache_session_sess_corrupt', bad);

            assert.doesNotThrow(() => uiHelpers.initNetworkStatus());
            assert.doesNotThrow(() => {
                if (typeof window.updateNetworkStatus === 'function') window.updateNetworkStatus();
            });
        }

        // Verify openProfileHub survives corrupt cached session JSON
        AppState.currentUser = { uid: 'u1', email: 'test@example.com', photoURL: '' };
        AppState.userDisplayName = 'Test Agent';
        AppState.currentUserRole = 'user';
        AppState.currentSessionId = 'sess_corrupt';
        storageMap.set('amolnama_cache_session_sess_corrupt', '{not-valid-json');
        assert.doesNotThrow(() => authMod.openProfileHub());
        assert.equal(ensureEl('hub-db-status').innerText, 'Online');

        // Verify QuotaExceededError on setItem does not throw
        throwOnStorageSet = true;
        try {
            assert.equal(helpers.safeStorageSet('k1', { a: 1 }), false);
        } finally {
            throwOnStorageSet = false;
        }
        storageMap.clear();
    });

    await t.test('3. Confirm dialog double-tap & Cancel/Escape cannot double-fire destructive callbacks', () => {
        let count = 0;
        uiHelpers.showAppAlert('Delete', 'Proceed?', true, () => { count++; }, 'Confirm');

        // Rapid 5x confirm taps
        for (let i = 0; i < 5; i++) {
            uiHelpers.executeAlertConfirm();
        }
        assert.equal(count, 1, 'Confirm callback must fire at most once even under 5x rapid taps');

        // Open then cancel via closeModal -> executeAlertConfirm must NOT fire stale callback
        let staleFired = false;
        uiHelpers.showAppAlert('Nuke', 'Proceed?', true, () => { staleFired = true; }, 'Confirm');
        uiHelpers.closeModal('modal-app-alert');
        uiHelpers.executeAlertConfirm();
        assert.equal(staleFired, false, 'Cancelling/closing alert modal must clear pending callback');
    });

    await t.test('4. Repeated initCustomDropdowns & setupBottomSheetDrag do not leak event listeners', () => {
        docEventListeners.clear();
        const sheet = new MockElement('div');
        sheet.classList.add('bottom-sheet');
        mockQueryAllMap.set('.bottom-sheet, .modal-content', [sheet]);
        mockQueryAllMap.set('select.settings-input', []);

        for (let i = 0; i < 100; i++) {
            uiHelpers.initCustomDropdowns();
            uiHelpers.setupBottomSheetDrag();
        }

        assert.equal((docEventListeners.get('click') || []).length, 1, 'Document click listener bound exactly once across 100 initCustomDropdowns calls');
        assert.equal((sheet.listeners.get('touchstart') || []).length, 1, 'touchstart bound once across 100 calls');
        assert.equal((sheet.listeners.get('touchmove') || []).length, 1, 'touchmove bound once across 100 calls');
        assert.equal((sheet.listeners.get('touchend') || []).length, 1, 'touchend bound once across 100 calls');
        mockQueryAllMap.clear();
    });

    await t.test('5. Transfers validation & isSaving deadlock immunity under hostile inputs', async () => {
        resetAppState();
        AppState.currentUser = { uid: 'mgr_1', displayName: 'Manager' };
        AppState.currentUserRole = 'admin';
        AppState.currentSessionId = 'sess_desk_1_today';
        AppState.currentSessionDate = helpers.getStrictDate();
        AppState.currentDeskId = 'desk_1';
        ensureEl('report-date-picker').value = '';

        // 5a. Infinity / NaN / negative amount rejected
        for (const badAmt of ['Infinity', '-Infinity', 'NaN', '0', '-500', 'abc']) {
            ensureEl('mgr-cash-amount').value = badAmt;
            ensureEl('mgr-cash-action').value = 'cash_drop';
            await transfers.saveManagerCash();
            assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Input', `Amount "${badAmt}" must be rejected`);
        }

        // 5b. Unknown action rejected (not silently logged as ৳0 Cash Adjustment)
        ensureEl('mgr-cash-amount').value = '500';
        ensureEl('mgr-cash-action').value = 'forged_unknown_action';
        await transfers.saveManagerCash();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Selection');

        // 5c. Device Sale Split must add up to Total; a mismatched
        // split (and a legacy handover action) is rejected, not saved.
        ensureEl('mgr-cash-amount').value = '1000';
        ensureEl('mgr-cash-action').value = 'device_sale';
        ensureEl('mgr-cash-payment').value = 'Split';
        ensureEl('mgr-cash-split-cash').value = '600';
        ensureEl('mgr-cash-split-mfs').value = '300';
        ensureEl('mgr-cash-device-qty').value = '1';
        ensureEl('mgr-cash-handset-model').value = 'GDL G2';
        await transfers.saveManagerCash();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Input', 'Mismatched split must be rejected');
        ensureEl('mgr-cash-action').value = 'cash_handover';
        await transfers.saveManagerCash();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Selection', 'Handover is not a Cash Action');

        // 5d. Malformed targetVal & selectedIndex = -1 in executeDeskTransfer must not throw or deadlock isSaving
        const targetSelect = ensureEl('desk-transfer-target', 'select');
        targetSelect.value = 'malformed_without_pipe';
        targetSelect.selectedIndex = -1;
        targetSelect.options = [];
        ensureEl('desk-transfer-qty').value = '2';
        ensureEl('desk-transfer-item').value = 'GP Prime SIM';
        await transfers.executeDeskTransfer();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Desk');

        // 5e. Verify isSaving was released (another validation call still runs immediately!)
        ensureEl('desk-transfer-qty').value = '0';
        await transfers.executeDeskTransfer();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Input', 'isSaving must NOT be deadlocked');

        // 5f. Missing currentUser in saveManagerCash / saveMainStock / saveReturnStock / executeDeskTransfer
        AppState.currentUser = null;
        ensureEl('mgr-cash-amount').value = '100';
        await transfers.saveManagerCash();
        assert.equal(ensureEl('app-alert-title').innerText, 'Session Expired');
        await transfers.saveMainStock();
        assert.equal(ensureEl('app-alert-title').innerText, 'Desk Closed');
        await transfers.saveReturnStock();
        assert.equal(ensureEl('app-alert-title').innerText, 'Desk Closed');
        await transfers.executeDeskTransfer();
        assert.equal(ensureEl('app-alert-title').innerText, 'Desk Closed');
    });

    await t.test('6. ERS NaN bypass, closed-desk preservation, and Infinity edit rejection', async () => {
        resetAppState();
        ensureEl('report-date-picker').value = '';
        AppState.currentUser = { uid: 'u1', displayName: 'Agent 1' };
        AppState.currentSessionId = null;

        // NaN ERS amount rejected
        AppState.ui.currentErsAmount = 'not-a-number';
        transactions.saveErs('Cash');
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Input');

        // Valid ERS amount with closed desk MUST alert and MUST NOT wipe typed amount
        AppState.ui.currentErsAmount = '750';
        transactions.saveErs('Cash');
        assert.equal(ensureEl('app-alert-title').innerText, 'Desk Closed');
        assert.equal(AppState.ui.currentErsAmount, '750', 'Typed ERS amount must be preserved when desk is closed');

        // saveTxEdit rejects Infinity amount and Infinity split
        AppState.currentSessionId = 'sess_1';
        AppState.transactions = [{
            id: 999, docId: 'doc_999', type: 'Item', name: 'SIM Card', amount: 200, qty: 1,
            payment: 'Cash', cashAmt: 200, mfsAmt: 0, deskId: 'desk_1', sessionId: 'sess_1', dateStr: helpers.getStrictDate()
        }];
        AppState.ui.currentEditTxId = 999;
        ensureEl('edit-tx-qty').value = '1';
        ensureEl('edit-tx-amount').value = 'Infinity';
        ensureEl('edit-tx-payment').value = 'Cash';
        await transactions.saveTxEdit();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Edit', 'Infinity edit amount must be rejected');

        ensureEl('edit-tx-amount').value = '200';
        ensureEl('edit-tx-payment').value = 'Split';
        ensureEl('edit-tx-cash').value = 'Infinity';
        ensureEl('edit-tx-mfs').value = '-Infinity';
        await transactions.saveTxEdit();
        assert.equal(ensureEl('app-alert-title').innerText, 'Invalid Split', 'Non-finite split must be rejected');
    });

    await t.test('7. High-volume 2,500-tx ledger stress + remapped inventory + signed negative adjustment + XSS escaping', async () => {
        resetAppState();
        const today = helpers.getStrictDate();
        // Force offline mode so renderPersonalReport & renderDeskDashboard run pure deterministic local calculation without Firestore network calls
        globalThis.navigator.onLine = false;

        try {
            AppState.currentUser = { uid: 'u1', displayName: 'Stress Agent' };
            AppState.userNickname = 'Stress';
            AppState.currentUserRole = 'admin';
            AppState.currentDeskId = 'desk_1';
            AppState.currentSessionId = `sess_desk_1_${today.replace(/\//g, '_')}`;
            AppState.currentSessionDate = today;
            AppState.currentOpeningInv = { 'Prime SIM': 5000 };
            // Include a group in globalInventoryGroups whose catalog item remaps trackAs to Prime SIM (so getPhysicalItems() omits Legacy SIM)
            AppState.globalInventoryGroups = ['Prime SIM', 'Legacy SIM'];
            AppState.globalCatalog = {
                sim_prime: { name: 'Prime SIM', price: 200, cat: 'new-sim', trackAs: 'Prime SIM', isActive: true },
                sim_legacy: { name: 'Legacy SIM', price: 200, cat: 'new-sim', trackAs: 'Prime SIM', isActive: true }
            };

            const txs = [];
            for (let i = 0; i < 2497; i++) {
                const isErs = i % 3 === 0;
                const isMfs = i % 5 === 0;
                txs.push({
                    id: helpers.generateTxId(),
                    docId: `doc_${i}`,
                    type: isErs ? 'ERS' : 'Item',
                    name: isErs ? 'ERS Flexiload' : 'Prime SIM',
                    trackAs: isErs ? '' : 'Prime SIM',
                    amount: isErs ? 100 : 200,
                    qty: 1,
                    payment: isMfs ? 'MFS' : 'Cash',
                    cashAmt: isMfs ? 0 : (isErs ? 100 : 200),
                    mfsAmt: isMfs ? (isErs ? 100 : 200) : 0,
                    isDeleted: false,
                    time: '10:00',
                    dateStr: today,
                    deskId: 'desk_1',
                    sessionId: AppState.currentSessionId,
                    agentId: 'u1',
                    agentName: 'Stress Agent'
                });
            }
            // Add a signed NEGATIVE inventory adjustment (-10 Prime SIM)
            txs.push({
                id: helpers.generateTxId(), docId: 'doc_adj_neg', type: 'adjustment', name: 'Damaged SIM Write-off',
                trackAs: 'Prime SIM', amount: 0, qty: -10, payment: 'Adjustment', cashAmt: 0, mfsAmt: 0,
                isDeleted: false, time: '11:00', dateStr: today, deskId: 'desk_1', sessionId: AppState.currentSessionId,
                agentId: 'u1', agentName: 'Stress Agent'
            });
            // Add an XSS payload tx
            txs.push({
                id: helpers.generateTxId(), docId: 'doc_xss', type: 'adjustment', name: '<script>alert(1)</script>',
                trackAs: 'Physical Cash', amount: 50, qty: 1, payment: 'Cash Out', cashAmt: -50, mfsAmt: 0,
                notes: '<img src=x onerror=alert(2)>', handsetModel: '<b>EvilPhone</b>',
                isDeleted: false, time: '11:05', dateStr: today, deskId: 'desk_1', sessionId: AppState.currentSessionId,
                agentId: 'u1', agentName: '<script>bad</script>'
            });
            // Add a tx referencing a remapped group that would have crashed previously if floorInvStats[trackAs] was undefined
            txs.push({
                id: helpers.generateTxId(), docId: 'doc_remap', type: 'Item', name: 'Legacy SIM',
                trackAs: 'Legacy SIM', amount: 200, qty: 1, payment: 'Cash', cashAmt: 200, mfsAmt: 0,
                isDeleted: false, time: '11:10', dateStr: today, deskId: 'desk_1', sessionId: AppState.currentSessionId,
                agentId: 'u1', agentName: 'Stress Agent'
            });

            AppState.transactions = txs;
            ensureEl('report-date-picker').value = '';

            const t0 = performance.now();
            await reports.renderPersonalReport();
            await reports.renderDeskDashboard('desk_1');
            const elapsedMs = performance.now() - t0;

            assert.ok(elapsedMs < 1500, `2,500-tx dual report render should finish quickly (took ${elapsedMs.toFixed(1)}ms)`);

            // Verify XSS payloads were escaped in rendered history
            const historyHtml = ensureEl('history-log').innerHTML;
            assert.ok(!historyHtml.includes('<script>alert(1)</script>'), 'XSS script tag must be escaped');
            assert.ok(!historyHtml.includes('<img src=x onerror=alert(2)>'), 'XSS img tag must be escaped');
            assert.ok(historyHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Escaped script entity present');

            // Verify buildLifecycleText treats negative adjustment as Out (-10), not In (+10)
            const lifecycle = reports.buildLifecycleText([
                { type: 'adjustment', name: 'Damaged SIM', trackAs: 'Prime SIM', qty: -10, isDeleted: false }
            ], { 'Prime SIM': 50 });
            assert.match(lifecycle, /Start 50 · In \+0 · Out -10/);
            assert.match(lifecycle, /Sold 0 · Expected 40/);
        } finally {
            globalThis.navigator.onLine = true;
        }
    });

    await t.test('8. Concurrent ReadCache stampede, ledger-filters, stock-alerts & session-guard fuzzing', async () => {
        ReadCache.clear();
        let fetchCount = 0;
        const slowFetch = () => new Promise(resolve => {
            fetchCount++;
            setTimeout(() => resolve({ ok: true, n: fetchCount }), 15);
        });

        // 50 concurrent callers for the same cache key -> fetcher executes ONCE
        const results = await Promise.all(
            Array.from({ length: 50 }, () => ReadCache.getOrFetch('stampede_key', 10000, slowFetch))
        );
        assert.equal(fetchCount, 1, 'ReadCache must deduplicate 50 concurrent in-flight fetches');
        assert.ok(results.every(r => r.n === 1));

        // Failure must clear in-flight promise so retry succeeds
        let attempt = 0;
        await assert.rejects(() => ReadCache.getOrFetch('flaky_key', 10000, async () => {
            attempt++;
            throw new Error('transient');
        }));
        const recovered = await ReadCache.getOrFetch('flaky_key', 10000, async () => {
            attempt++;
            return 'recovered';
        });
        assert.equal(recovered, 'recovered');
        assert.equal(attempt, 2);

        // Stock alerts boundary fuzzing
        const disabledThreshold = stockAlerts.resolveItemLowStockThreshold({ lowStockThreshold: 0 }, 5);
        assert.equal(disabledThreshold, 0, 'Per-item threshold 0 must override global threshold');
        const alertDisabled = stockAlerts.getItemStockStatus(2, disabledThreshold);
        assert.equal(alertDisabled.isLowStock, false, 'Threshold 0 must disable low-stock alert');
        assert.equal(alertDisabled.level, 'ok');
        const alertNegativeStock = stockAlerts.getItemStockStatus(-3, stockAlerts.resolveItemLowStockThreshold({}, 5));
        assert.equal(alertNegativeStock.isOutOfStock, true, 'Negative stock must report out-of-stock');
        assert.equal(alertNegativeStock.level, 'out');
        const alertUntracked = stockAlerts.getItemStockStatus(NaN, 5);
        assert.equal(alertUntracked.level, 'untracked', 'Non-finite stock must report untracked');

        // Ledger filters fuzzing on 1,000 rows
        const bulk = Array.from({ length: 1000 }, (_, i) => ({
            id: i + 1,
            type: i % 4 === 0 ? 'ERS' : (i % 4 === 1 ? 'adjustment' : 'Item'),
            name: i % 4 === 0 ? 'ERS Flexiload' : `Product ${i % 10}`,
            amount: (i % 100) * 10,
            cashAmt: i % 2 === 0 ? (i % 100) * 10 : 0,
            mfsAmt: i % 2 === 1 ? (i % 100) * 10 : 0,
            payment: i % 2 === 0 ? 'Cash' : 'MFS',
            agentName: `Agent ${i % 5}`,
            dateStr: '30/11/2026',
            deskId: 'desk_1',
            sessionId: 'sess_desk_1_30_11_2026',
            isDeleted: false
        }));
        const filter = { ...ledgerFilters.createDefaultLedgerFilters(), payment: 'Cash', minAmt: '100', maxAmt: '500', sort: 'amount_desc' };
        const matched = ledgerFilters.sortLedgerTransactions(bulk.filter(tx => ledgerFilters.matchesLedgerFilters(tx, filter, {})), filter.sort);
        assert.ok(matched.length > 0);
        for (let i = 1; i < matched.length; i++) {
            assert.ok(matched[i - 1].amount >= matched[i].amount, 'amount_desc sort must be monotonic');
        }
        assert.equal(sessionGuard.txBelongsToDeskOnDate(bulk[0], { deskId: 'desk_1', sessionId: 'sess_desk_1_30_11_2026', dateStr: '30/11/2026' }), true);
    });

    await t.test('9. Auth & blocking-modal bypass protection in main.js (switchTab & keyboard shortcuts)', async () => {
        const fs = await import('node:fs');
        const mainSrc = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');

        assert.match(
            mainSrc,
            /export function switchTab[\s\S]*?modal-auth[\s\S]*?splash-screen[\s\S]*?return;/,
            'switchTab must refuse to run while #modal-auth or #splash-screen is active'
        );
        assert.match(
            mainSrc,
            /!\['modal-auth',\s*'splash-screen',\s*'modal-desk-select',\s*'pending-approval-screen',\s*'modal-pending-approval'\]\.includes\(m\.id\)/,
            'switchTab must never strip .active from blocking auth/splash/desk-select modals'
        );
        assert.match(
            mainSrc,
            /if\s*\(!AppState\.currentUser\s*\|\|\s*hasActiveModal\)\s*return;/,
            'Global workspace keyboard shortcuts (/, Ctrl+F, Ctrl+M, ERS keys) must be blocked when unauthenticated or when any modal is active'
        );
    });
});
