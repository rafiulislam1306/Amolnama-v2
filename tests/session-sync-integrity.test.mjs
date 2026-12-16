// tests/session-sync-integrity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Minimal DOM harness for Node test runner
const elements = new Map();

function createMockElement(id = '', tagName = 'DIV') {
    const classes = new Set();
    const attrs = new Map();
    const el = {
        id,
        tagName,
        innerHTML: '',
        innerText: '',
        value: '',
        style: {},
        dataset: {},
        checked: false,
        disabled: false,
        scrollTop: 0,
        parentNode: null,
        classList: {
            add: (...cls) => cls.forEach(c => classes.add(c)),
            remove: (...cls) => cls.forEach(c => classes.delete(c)),
            toggle: (c, force) => {
                if (force === undefined) {
                    if (classes.has(c)) classes.delete(c);
                    else classes.add(c);
                } else if (force) {
                    classes.add(c);
                } else {
                    classes.delete(c);
                }
            },
            contains: (c) => classes.has(c)
        },
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
        focus: () => {},
        select: () => {},
        click: () => {}
    };
    if (id) elements.set(id, el);
    return el;
}

function getOrCreateEl(id, tagName = 'DIV') {
    if (!elements.has(id)) {
        return createMockElement(id, tagName);
    }
    return elements.get(id);
}

globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {}
};

Object.defineProperty(globalThis, 'navigator', {
    value: {
        onLine: false, // Keep autoHealDeskOrphanedTransactions offline in unit tests (no live Firestore writes)
        vibrate: () => {}
    },
    configurable: true
});

globalThis.window = {
    Amolnama: {},
    addEventListener: () => {},
    removeEventListener: () => {}
};

globalThis.document = {
    visibilityState: 'visible',
    activeElement: { tagName: 'BODY', getAttribute: () => null },
    body: createMockElement('body', 'BODY'),
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: (id) => getOrCreateEl(id),
    createElement: (tag) => createMockElement('', String(tag || 'DIV').toUpperCase()),
    addEventListener: () => {},
    removeEventListener: () => {}
};

globalThis.requestAnimationFrame = (cb) => cb();

// Import modules under test
const {
    getDeterministicSessionId,
    extractDateFromSessionId,
    isSessionForDate,
    txBelongsToDeskOnDate,
    findOrphanedDeskTransactions,
    isDesklessTransaction
} = await import('../src/utils/session-guard.js');

const { AppState } = await import('../src/core/state.js');
const { getStrictDate } = await import('../src/utils/helpers.js');
const { getAvailableStock, buildAvailableStockMap } = await import('../src/features/inventory.js');
const { renderDeskDashboard, renderPersonalReport } = await import('../src/features/reports.js');
const { renderTrash, showAuditTrail } = await import('../src/features/transactions.js');

test('Suite: Overnight Session Guard & Center-to-Drawer Reconciliation', async (t) => {
    await t.test('1. Pure session-guard helpers detect stale sessions and reconcile orphaned desk transactions', () => {
        const today = '30/11/2026';
        const yesterday = '29/11/2026';
        const deskId = 'personal_agent_1';

        const todaySid = getDeterministicSessionId(deskId, today);
        const yesterdaySid = getDeterministicSessionId(deskId, yesterday);

        assert.equal(todaySid, 'sess_personal_agent_1_30_11_2026');
        assert.equal(extractDateFromSessionId(todaySid), today);
        assert.equal(extractDateFromSessionId(yesterdaySid), yesterday);
        assert.equal(extractDateFromSessionId('random_legacy_sid_123'), null);

        // Session date freshness validation
        assert.equal(isSessionForDate(todaySid, '', today), true);
        assert.equal(isSessionForDate(yesterdaySid, today, today), false, 'Deterministic yesterday sessionId must be detected as stale even if local date says today');
        assert.equal(isSessionForDate('legacy_sid_abc', today, today), true);
        assert.equal(isSessionForDate('legacy_sid_abc', yesterday, today), false);
        assert.equal(isSessionForDate(null, today, today), false);

        // Transaction belonging checks
        const normalTx = { id: 1, docId: 'd1', deskId, sessionId: todaySid, dateStr: today, isDeleted: false };
        const staleSessionTx = { id: 2, docId: 'd2', deskId, sessionId: yesterdaySid, dateStr: today, isDeleted: false };
        const otherDeskTx = { id: 3, docId: 'd3', deskId: 'personal_agent_2', sessionId: 'sess_personal_agent_2_30_11_2026', dateStr: today, isDeleted: false };
        const desklessTx = { id: 4, docId: 'd4', deskId: null, sessionId: null, dateStr: today, isDeleted: false };
        const deletedStaleTx = { id: 5, docId: 'd5', deskId, sessionId: yesterdaySid, dateStr: today, isDeleted: true };

        assert.equal(txBelongsToDeskOnDate(normalTx, { deskId, sessionId: todaySid, dateStr: today }), true);
        assert.equal(txBelongsToDeskOnDate(staleSessionTx, { deskId, sessionId: todaySid, dateStr: today }), true, 'Stale-session tx with matching deskId + today dateStr must appear in Drawer');
        assert.equal(txBelongsToDeskOnDate(otherDeskTx, { deskId, sessionId: todaySid, dateStr: today }), false);
        assert.equal(txBelongsToDeskOnDate(desklessTx, { deskId, sessionId: todaySid, dateStr: today }), false, 'Desk-less manager cash action must NOT leak into agent drawer');
        assert.equal(txBelongsToDeskOnDate(deletedStaleTx, { deskId, sessionId: todaySid, dateStr: today }), false);

        assert.equal(isDesklessTransaction(desklessTx), true);
        assert.equal(isDesklessTransaction(staleSessionTx), false);

        // Orphan finder
        const orphans = findOrphanedDeskTransactions(
            [normalTx, staleSessionTx, otherDeskTx, desklessTx, deletedStaleTx],
            { deskId, activeSessionId: todaySid, dateStr: today }
        );
        assert.deepEqual(orphans.map(o => o.id), [2], 'Only non-deleted same-desk same-day transactions with mismatched sessionId are orphans');
    });

    await t.test('2. Drawer Dashboard, Center Report, and Stock Firewall recover stale-session transactions & badge desk-less actions', async () => {
        const todayStr = getStrictDate();
        const deskId = 'personal_agent_recover';
        const todaySid = getDeterministicSessionId(deskId, todayStr);
        const yesterdaySid = `sess_${deskId}_01_01_2020`;

        // Seed AppState
        AppState.currentUser = { uid: 'agent_recover' };
        AppState.currentUserRole = 'user';
        AppState.userNickname = 'Tariq';
        AppState.currentDeskId = deskId;
        AppState.viewingDeskId = deskId;
        AppState.currentSessionId = todaySid;
        AppState.currentSessionDate = todayStr;
        AppState.currentOpeningCash = 1000;
        AppState.currentOpeningInv = { 'Prime SIM': 10 };
        AppState.globalInventoryGroups = ['Prime SIM'];
        AppState.globalCatalog = {
            sim_prime: { name: 'Prime SIM', price: 300, cat: 'sim', trackAs: 'Prime SIM', isPhysical: true }
        };
        AppState.activeFloorSessions = [{
            id: todaySid,
            deskId,
            deskName: "Tariq's Drawer",
            agentId: 'agent_recover',
            agentName: 'Tariq',
            dateStr: todayStr,
            openingCash: 1000,
            openingInv: { 'Prime SIM': 10 }
        }];

        // Reset date picker so reports render for Today
        const picker = getOrCreateEl('report-date-picker', 'INPUT');
        picker.value = '';

        AppState.transactions = [
            {
                id: 101,
                docId: 'doc_stale_1',
                type: 'Item',
                name: 'Prime SIM',
                trackAs: 'Prime SIM',
                cat: 'sim',
                amount: 300,
                qty: 2,
                payment: 'Cash',
                cashAmt: 300,
                mfsAmt: 0,
                isDeleted: false,
                time: '09:15',
                dateStr: todayStr,
                deskId,
                sessionId: yesterdaySid, // Stale overnight session ID!
                agentId: 'agent_recover',
                agentName: 'Tariq'
            },
            {
                id: 102,
                docId: 'doc_deskless_1',
                type: 'adjustment',
                subType: 'manager_drop',
                name: 'Cash Drop (Center Safe)',
                amount: 500,
                qty: 1,
                payment: 'Cash',
                cashAmt: 500,
                mfsAmt: 0,
                isDeleted: false,
                time: '10:00',
                dateStr: todayStr,
                deskId: null,
                sessionId: null,
                agentId: 'mgr_uid',
                agentName: 'Manager'
            }
        ];

        // A) Stock firewall must count the recovered stale-session sale (10 - 2 = 8)
        assert.equal(getAvailableStock('Prime SIM'), 8, 'Stale-session sale must still deduct from available drawer stock');

        // B) Drawer dashboard must render the recovered transaction and include its cash in Expected Cash (1000 + 300 = 1,300)
        await renderDeskDashboard(deskId);
        const deskLogHtml = getOrCreateEl('desk-history-log').innerHTML;
        const dashboardHtml = getOrCreateEl('live-dashboard-wrapper').innerHTML;

        assert.ok(deskLogHtml.includes('Prime SIM'), 'Recovered stale-session transaction must appear in Drawer transaction log');
        assert.ok(!deskLogHtml.includes('Cash Drop (Center Safe)'), 'Desk-less manager cash action must not appear inside agent Drawer');
        assert.ok(dashboardHtml.includes('1,300'), 'Drawer expected cash should reflect opening (1000) + recovered cash sale (300)');

        // C) Center Report must render BOTH and tag the desk-less transaction with 'No Drawer'
        await renderPersonalReport();
        const centerLogHtml = getOrCreateEl('history-log').innerHTML;
        assert.ok(centerLogHtml.includes('Prime SIM'), 'Center report must show the Prime SIM transaction');
        assert.ok(centerLogHtml.includes('Cash Drop (Center Safe)'), 'Center report must show the desk-less cash drop');
        assert.ok(centerLogHtml.includes('No Drawer'), 'Center report must tag desk-less transactions with a No Drawer badge');
    });

    await t.test('3. Trash role-gating hides Permanent Delete & Empty All for regular agents and shows them for Admin/Owner', () => {
        AppState.trashTransactions = [{
            id: 505,
            docId: 'trash_doc_505',
            name: 'Prime SIM',
            qty: 1,
            amount: 300,
            time: '11:00',
            payment: 'Cash'
        }];

        // Regular user
        AppState.currentUserRole = 'user';
        renderTrash();
        const emptyBtn = getOrCreateEl('btn-empty-trash', 'BUTTON');
        let trashHtml = getOrCreateEl('trash-log').innerHTML;
        assert.equal(emptyBtn.style.display, 'none', 'Empty All button must be hidden for regular agents');
        assert.ok(trashHtml.includes('restoreTx('), 'Regular agents can still Restore items');
        assert.ok(!trashHtml.includes('permanentlyDeleteTx('), 'Permanent Delete button must be hidden for regular agents');

        // Admin
        AppState.currentUserRole = 'admin';
        renderTrash();
        trashHtml = getOrCreateEl('trash-log').innerHTML;
        assert.equal(emptyBtn.style.display, '', 'Empty All button must be visible for Admin');
        assert.ok(trashHtml.includes('permanentlyDeleteTx('), 'Permanent Delete button must be visible for Admin');

        // Owner
        AppState.currentUserRole = 'owner';
        renderTrash();
        trashHtml = getOrCreateEl('trash-log').innerHTML;
        assert.equal(emptyBtn.style.display, '', 'Empty All button must be visible for Owner');
        assert.ok(trashHtml.includes('permanentlyDeleteTx('), 'Permanent Delete button must be visible for Owner');
    });

    await t.test('4. Audit Trail uses case-insensitive Skitto matching for onboarding app label', () => {
        AppState.transactions = [{
            id: 777,
            receiptNo: 'RCP-777',
            name: 'Skitto MNP',
            agentName: 'Tariq',
            time: '12:00',
            onboarding: { firstCall: true, appReg: true }
        }];

        showAuditTrail(777);
        const alertMsg = getOrCreateEl('app-alert-message').innerText;
        assert.ok(alertMsg.includes('Skitto App Registration: Completed'), `Expected Skitto App Registration label, got: ${alertMsg}`);
        assert.ok(!alertMsg.includes('MyGP Registration'), 'Skitto MNP must not show MyGP Registration');
    });

    await t.test('5. Static security & resilience contracts across main.js, transfers.js, and firestore.rules', () => {
        const root = process.cwd();
        const mainSrc = fs.readFileSync(path.join(root, 'src/main.js'), 'utf8');
        const transfersSrc = fs.readFileSync(path.join(root, 'src/features/transfers.js'), 'utf8');
        const rulesSrc = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');

        // Esc key cleans up onboarding and edit modals
        assert.ok(mainSrc.includes("topModal.id === 'modal-sim-onboarding'") && mainSrc.includes('cancelSimOnboarding()'));
        assert.ok(mainSrc.includes("topModal.id === 'modal-edit-tx'") && mainSrc.includes('cancelTxEdit()'));

        // Search shortcut respects hidden Store tab for manager/owner
        assert.ok(mainSrc.includes("!['manager', 'owner'].includes(AppState.currentUserRole)"));

        // Overnight visibility/focus guard wired
        assert.ok(mainSrc.includes("document.addEventListener('visibilitychange', handleSessionFreshnessCheck)"));
        assert.ok(mainSrc.includes("window.addEventListener('focus', handleSessionFreshnessCheck)"));

        // Transfers escapes option HTML and refreshes stale sessions
        assert.ok(transfersSrc.includes('escapeHtml(deskData.deskId)') && transfersSrc.includes('escapeHtml(displayName)'));
        assert.ok(transfersSrc.includes('await ensureFreshTodaySession({ silent: true })'));

        // Firestore rules protect canPerformCashActions and agentId immutability
        assert.ok(rulesSrc.includes("'canPerformCashActions'"));
        assert.ok(rulesSrc.includes("unchanged(['agentId']) || isAdminOrOwner()")); // agentId immutable except admin heal
    });

    await t.test('6. High-volume stress test: buildAvailableStockMap matches getAvailableStock across 1,500 mixed transactions in <50ms', () => {
        const todayStr = getStrictDate();
        const deskId = 'personal_perf_desk';
        const todaySid = getDeterministicSessionId(deskId, todayStr);
        const staleSid = `sess_${deskId}_01_01_2020`;

        AppState.currentDeskId = deskId;
        AppState.currentSessionId = todaySid;
        AppState.currentSessionDate = todayStr;
        AppState.globalCatalog = {};
        AppState.globalInventoryGroups = [];
        AppState.currentOpeningInv = {};

        for (let i = 0; i < 40; i++) {
            const name = `Item ${i}`;
            const trackAs = i % 8 === 0 ? `Shared Group ${i / 8}` : name;
            AppState.globalCatalog[`k_${i}`] = { name, display: name, price: 200, cat: 'new-sim', trackAs };
            if (!AppState.globalInventoryGroups.includes(trackAs)) {
                AppState.globalInventoryGroups.push(trackAs);
                AppState.currentOpeningInv[trackAs] = 100;
            }
        }

        const txs = [];
        for (let i = 0; i < 1500; i++) {
            const idx = i % 40;
            const item = AppState.globalCatalog[`k_${idx}`];
            const mode = i % 7;
            const type = mode === 0 ? 'transfer_in' : (mode === 1 ? 'transfer_out' : (mode === 2 ? 'adjustment' : 'Item'));
            const isDeleted = mode === 3;
            const isStale = mode === 4;
            const isDeskless = mode === 5;
            txs.push({
                id: 50000 + i,
                type,
                name: item.name,
                trackAs: item.trackAs,
                qty: type === 'adjustment' ? 2 : 1,
                amount: 200,
                payment: 'Cash',
                cashAmt: 200,
                mfsAmt: 0,
                isDeleted,
                dateStr: todayStr,
                deskId: isDeskless ? null : deskId,
                sessionId: isDeskless ? null : (isStale ? staleSid : todaySid)
            });
        }
        AppState.transactions = txs;

        const t0 = performance.now();
        const stockMap = buildAvailableStockMap();
        const mapValues = [];
        for (let i = 0; i < 40; i++) {
            mapValues.push(stockMap.get(`Item ${i}`));
        }
        const fastMs = performance.now() - t0;

        for (let i = 0; i < 40; i++) {
            assert.equal(mapValues[i], getAvailableStock(`Item ${i}`), `Stock mismatch for Item ${i}`);
        }
        assert.ok(fastMs < 50, `Expected O(C+T) buildAvailableStockMap to finish in <50ms, took ${fastMs.toFixed(1)}ms`);
    });
});
