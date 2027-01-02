import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    expectedByAgent, handoverRoster, handoverSummary, validateApprove, validateDeclare,
    validateFinalCount
} from '../src/features/eod/handover.js';
import { buildSubmitPayload, submitChecklist } from '../src/features/eod/submit.js';

const txs = [
    { agentId: 'a1', agentName: 'Sumon', dateStr: '31/12/2026', name: 'Prime', cashAmt: 400, mfsAmt: 0 },
    { agentId: 'a1', agentName: 'Sumon', dateStr: '31/12/2026', name: 'Cash Handover', type: 'adjustment', cashAmt: -400, mfsAmt: 0 },
    { agentId: 'a2', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 0, mfsAmt: 500 }
];

test('expected excludes handover entries; declare may differ from app cash', () => {
    const exp = expectedByAgent(txs, '31/12/2026');
    assert.equal([...exp.values()].find(r => r.uid === 'a1').expectedCash, 400);
    assert.equal(validateDeclare({ declaredCash: 350, declaredMfs: 0 }).ok, true);
    assert.equal(validateDeclare({ declaredCash: 450, declaredMfs: 0 }).ok, true);
    assert.equal(validateDeclare({ declaredCash: -1 }).ok, false);
});

test('approve exact, correct needs reason', () => {
    const rec = { status: 'declared', declaredCash: 350, declaredMfs: 0 };
    assert.equal(validateApprove(rec, {}).value.corrected, false);
    assert.equal(validateApprove(rec, { receivedCash: 340 }).ok, false);
    const fixed = validateApprove(rec, { receivedCash: 340, reason: 'Counted less' });
    assert.equal(fixed.ok, true);
    assert.equal(fixed.value.corrected, true);
});

test('ready only when all approved + final count; sheet rows from final count', () => {
    const records = [
        { uid: 'a1', name: 'Sumon', status: 'corrected', expectedCash: 400, expectedMfs: 0, declaredCash: 350, declaredMfs: 0, receivedCash: 340, receivedMfs: 0 },
        { uid: 'a2', name: 'Wahid', status: 'declared', expectedCash: 0, expectedMfs: 500, declaredCash: 0, declaredMfs: 500 }
    ];
    let s = handoverSummary(records, ['a1', 'a2'], { finalCashCount: 340 });
    assert.equal(s.ready, false);
    assert.match(s.detail, /Wahid/);
    records[1] = { ...records[1], status: 'approved', receivedCash: 0, receivedMfs: 500 };
    s = handoverSummary(records, ['a1', 'a2'], null);
    assert.equal(s.ready, false);
    assert.match(s.detail, /Final count missing/);
    assert.equal(validateFinalCount(s, { finalCashCount: 335 }).ok, false);
    s = handoverSummary(records, ['a1', 'a2'],
        { finalCashCount: 335, finalMfsCount: 500 });
    assert.equal(s.ready, true);
    assert.deepEqual(s.sheetHandovers.map(h => [h.name, h.amount]),
        [['Cash Handover', 335], ['MFS Handover', 500]]);
    assert.equal(s.rows[0].varianceCash, -50);
});

test('Final Submit hard-blocks incomplete handover, uses approved rows only', () => {
    const match = { rows: [], differences: [], totals: {} };
    const blocked = { ready: false, sheetHandovers: [], detail: 'Waiting: Wahid' };
    const { payload } = buildSubmitPayload({
        dateStr: '31/12/2026', match, transactions: txs, handoverSummary: blocked
    });
    assert.deepEqual(payload.handovers, []);
    const check = submitChecklist({
        match, proof: { balanced: true }, config: { configured: true },
        payload, handoverSummary: blocked
    });
    assert.equal(check.ok, false);
    assert.equal(check.items.find(i => i.id === 'handover').ok, false);
});

test('Stock In + Cash Handover live in Center tab, notice added', () => {
    const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.ok(center.includes('id="stock-in-bar"'));
    assert.ok(center.includes('id="cash-handover-root"'));
    const floor = html.slice(html.indexOf('id="tab-floor"'));
    assert.ok(!floor.includes('id="stock-in-bar"'));
    const notices = fs.readFileSync(
        new URL('../src/utils/update-notices.js', import.meta.url), 'utf8');
    assert.match(notices, /Cash Handover is now in the Center tab/);
    const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    assert.match(rules, /match \/cash_handovers\/\{dateKey\}/);
});

test('names never raw UID; expected rows carry nickname', () => {
    const exp = expectedByAgent([
        { agentId: '3IfRzUsbKoMno8B7HancbD9tWvL2', agentName: 'Rafi', dateStr: '31/12/2026', name: 'Prime', cashAmt: 400, mfsAmt: 0 },
        { agentId: 'x9', dateStr: '31/12/2026', name: 'ERS', cashAmt: 100, mfsAmt: 0 }
    ], '31/12/2026');
    const s = handoverSummary([], [...exp.values()], null);
    assert.deepEqual(s.rows.map(r => r.name).sort(), ['Agent', 'Rafi']);
    assert.ok(!s.detail.includes('3IfRz'));
    const ui = fs.readFileSync(new URL('../src/features/eod/handover-ui.js', import.meta.url), 'utf8');
    assert.ok(!ui.includes("dataset.hoInit"));
});

test('double Sumon: two agentIds, one merged row, approve covers both', () => {
    const exp = expectedByAgent([
        { agentId: 'sumon-uid', agentName: 'Sumon', dateStr: '31/12/2026', name: 'Prime', cashAmt: 400, mfsAmt: 0 },
        { agentId: 'desk-stamp', agentName: ' sumon ', dateStr: '31/12/2026', name: 'ERS', cashAmt: 100, mfsAmt: 50 },
        { agentId: 'a2', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 0, mfsAmt: 500 }
    ], '31/12/2026');
    assert.equal(exp.size, 2);
    const sumon = [...exp.values()].find(r => r.name === 'Sumon');
    assert.deepEqual(sumon.uids.sort(), ['desk-stamp', 'sumon-uid']);
    assert.equal(sumon.expectedCash, 500);
    assert.equal(sumon.expectedMfs, 50);
    // Record on one uid only: still one Sumon row, waiting, no raw UID.
    let s = handoverSummary([
        { uid: 'sumon-uid', name: 'Sumon', status: 'declared', expectedCash: 500, expectedMfs: 50, declaredCash: 480, declaredMfs: 50 }
    ], [...exp.values()], null);
    assert.equal(s.rows.filter(r => r.name === 'Sumon').length, 1);
    const row = s.rows.find(r => r.name === 'Sumon');
    assert.equal(row.status, 'declared');
    assert.deepEqual(row.pendingUids, ['desk-stamp']);
    assert.equal(row.varianceCash, -20);
    assert.ok(!s.detail.includes('desk-stamp'));
    // Both underlying records approved (primary total, duplicate 0): ready.
    s = handoverSummary([
        { uid: 'sumon-uid', name: 'Sumon', status: 'corrected', expectedCash: 500, expectedMfs: 50, declaredCash: 480, declaredMfs: 50, receivedCash: 480, receivedMfs: 50 },
        { uid: 'desk-stamp', name: 'Sumon', status: 'approved', expectedCash: 0, expectedMfs: 0, declaredCash: 0, declaredMfs: 0, receivedCash: 0, receivedMfs: 0 },
        { uid: 'a2', name: 'Wahid', status: 'approved', expectedCash: 0, expectedMfs: 500, declaredCash: 0, declaredMfs: 500, receivedCash: 0, receivedMfs: 500 }
    ], [...exp.values()], { finalCashCount: 480, finalMfsCount: 550 });
    assert.equal(s.ready, true);
    assert.equal(s.approvedCash, 480);
    assert.equal(s.rows.find(r => r.name === 'Sumon').status, 'corrected');
    const ui = fs.readFileSync(new URL('../src/features/eod/handover-ui.js', import.meta.url), 'utf8');
    assert.match(ui, /pendingUids/);
});

test('double Shovon: unnamed tx uid renamed by record merges into named row', () => {
    const exp = expectedByAgent([
        { agentId: 'shovon-uid', agentName: 'Shovon', dateStr: '31/12/2026', name: 'Prime', cashAmt: 4000, mfsAmt: 0 },
        { agentId: 'desk-uid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 189, mfsAmt: 0 },
        { agentId: 'a2', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4518, mfsAmt: 0 }
    ], '31/12/2026');
    const s = handoverSummary([
        { uid: 'desk-uid', name: 'Shovon', status: 'declared', expectedCash: 189, expectedMfs: 0, declaredCash: 4189, declaredMfs: 0 }
    ], [...exp.values()], null);
    assert.equal(s.rows.filter(r => r.name === 'Shovon').length, 1);
    const row = s.rows.find(r => r.name === 'Shovon');
    assert.deepEqual(row.uids.sort(), ['desk-uid', 'shovon-uid']);
    assert.equal(row.expectedCash, 4189);
    assert.equal(s.detail.match(/Shovon/g).length, 1);
});

test('Sumon with zero day activity still shows once (roster, not tx-only)', () => {
    const users = [
        { uid: 'sumon-uid', nickname: 'Sumon', role: 'user', approved: true },
        { uid: 'sumon-dup', displayName: 'Sumon', role: 'user', approved: true },
        { uid: 'wahid-uid', nickname: 'Wahid', role: 'user', approved: true },
        { uid: 'razu-uid', nickname: 'Razu Vai', role: 'manager', approved: true },
        { uid: 'rana-uid', nickname: 'Rana Vai', role: 'owner', approved: true },
        { uid: 'pend-uid', nickname: 'New', role: 'user', approved: false },
        { uid: 'dis-uid', nickname: 'Gone', role: 'user', approved: true, disabled: true },
        { uid: 'rafi-uid', nickname: 'Rafi', role: 'admin', approved: true }
    ];
    const exp = expectedByAgent([
        { agentId: 'wahid-uid', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4518, mfsAmt: 0 }
    ], '31/12/2026');
    const s = handoverSummary([], handoverRoster(users, [...exp.values()]), null);
    assert.deepEqual(s.rows.map(r => r.name), ['Rafi', 'Sumon', 'Wahid']);
    const sumon = s.rows.find(r => r.name === 'Sumon');
    assert.equal(sumon.status, 'pending');
    assert.equal(sumon.expectedCash, 0);
    assert.equal(s.rows.find(r => r.name === 'Wahid').expectedCash, 4518);
    assert.match(s.detail, /Sumon/);
    const ui = fs.readFileSync(new URL('../src/features/eod/handover-ui.js', import.meta.url), 'utf8');
    assert.match(ui, /handoverRoster\(rosterUsers/);
});

test('Sumon live shape: pending duplicate + manager-role copy still shows once', () => {
    // Eric screenshot 31/12: Waiting Asha,Rafi,Rakiba,Shovon,Wahid —
    // no Sumon. Per-account filtering drops every duplicate copy when
    // one is pending and the other carries an approver-role label.
    const users = [
        { uid: 'sumon-a', nickname: 'Sumon', role: 'center_manager', approved: true },
        { uid: 'sumon-b', displayName: 'Sumon', role: 'user', approved: false },
        { uid: 'asha', nickname: 'Asha', role: 'user', approved: true },
        { uid: 'rafi', nickname: 'Rafi', role: 'admin', approved: true },
        { uid: 'rakiba', nickname: 'Rakiba', role: 'agent', approved: true },
        { uid: 'shovon', nickname: 'Shovon', role: 'Employee', approved: true },
        { uid: 'wahid', nickname: 'Wahid', role: 'user', approved: true },
        { uid: 'razu', nickname: 'Razu Vai', role: 'manager', approved: true },
        { uid: 'rana', nickname: 'Rana Vai', role: 'System Owner', approved: true }
    ];
    const exp = expectedByAgent([
        { agentId: 'shovon', agentName: 'Shovon', dateStr: '31/12/2026', name: 'ERS', cashAmt: 8451, mfsAmt: 0 },
        { agentId: 'wahid', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4218, mfsAmt: 0 }
    ], '31/12/2026');
    const s = handoverSummary([], handoverRoster(users, [...exp.values()]), null);
    assert.deepEqual(s.rows.map(r => r.name),
        ['Asha', 'Rafi', 'Rakiba', 'Shovon', 'Sumon', 'Wahid']);
    const sumon = s.rows.find(r => r.name === 'Sumon');
    assert.deepEqual(sumon.uids.sort(), ['sumon-a', 'sumon-b']);
    assert.equal(sumon.status, 'pending');
    assert.equal(s.detail.match(/Sumon/g).length, 1);
    // Roster load failure must surface, never silently hide agents.
    const store = fs.readFileSync(new URL('../src/features/eod/handover-store.js', import.meta.url), 'utf8');
    assert.match(store, /rosterError/);
    assert.doesNotMatch(store, /loadRosterUsers\(\)\.catch\(\(\) => \[\]\)/);
});

test('Sumon exact live shape: one Approved Floor Agent shows once', () => {
    // Live inspection 31/12: exactly one Sumon account, Approved,
    // not disabled, Role Floor Agent, Personal Drawer today; roster
    // showed Asha,Rafi,Rakiba,Shovon,Wahid with no Sumon.
    const users = [
        { uid: 'asha', nickname: 'Asha', role: 'user', approved: true, disabled: false },
        { uid: 'rafi', nickname: 'Rafi', role: 'admin', approved: true, disabled: false },
        { uid: 'rakiba', nickname: 'Rakiba', role: 'agent', approved: true, disabled: false },
        { uid: 'shovon', nickname: 'Shovon', role: 'Employee', approved: true, disabled: false },
        { uid: 'sumon', nickname: 'Sumon', role: 'Floor Agent', approved: true, disabled: false },
        { uid: 'wahid', nickname: 'Wahid', role: 'user', approved: true, disabled: false },
        { uid: 'razu', nickname: 'Razu Vai', role: 'manager', approved: true, disabled: false },
        { uid: 'rana', nickname: 'Rana Vai', role: 'owner', approved: true, disabled: false }
    ];
    const exp = expectedByAgent([
        { agentId: 'shovon', agentName: 'Shovon', dateStr: '31/12/2026', name: 'ERS', cashAmt: 8451, mfsAmt: 0 },
        { agentId: 'wahid', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4218, mfsAmt: 0 }
    ], '31/12/2026');
    const s = handoverSummary([], handoverRoster(users, [...exp.values()]), null);
    assert.deepEqual(s.rows.map(r => r.name),
        ['Asha', 'Rafi', 'Rakiba', 'Shovon', 'Sumon', 'Wahid']);
    assert.equal(s.rows.filter(r => r.name === 'Sumon').length, 1);
    assert.equal(s.detail.match(/Sumon/g).length, 1);
    // Every agent-role label variant is roster-eligible.
    for (const role of ['user', 'agent', 'employee', 'floor_agent', 'Floor Agent']) {
        const r = handoverRoster(
            [{ uid: 'x', nickname: 'Sumon', role, approved: true }], []);
        assert.equal(r.length, 1, role);
    }
});

test('super_admin actor: roster loads, Sumon shows once (role variants)', async () => {
    const { canApproveHandover } = await import('../src/features/eod/handover.js');
    const { canUseEod } = await import('../src/features/eod/eod-ui.js');
    const { canLockDay, canReopenDay } = await import('../src/features/eod/lock.js');
    for (const role of ['super_admin', 'Super Admin', 'super-admin', ' SUPER_ADMIN ']) {
        assert.equal(canApproveHandover(role), true, role);
        assert.equal(canUseEod(role), true, role);
        assert.equal(canLockDay(role), true, role);
        assert.equal(canReopenDay(role), true, role);
    }
    assert.equal(canApproveHandover('user'), false);
    assert.equal(canReopenDay('manager'), false);
    // loadHandovers gate: super_admin actor must take the manager
    // branch (roster load), not the own-doc-only branch.
    const store = fs.readFileSync('src/features/eod/handover-store.js', 'utf8');
    assert.match(store, /canApproveHandover\(a\.role\)/);
    assert.match(store, /normalizeRole\(AppState\.currentUserRole\)/);
    assert.match(fs.readFileSync('src/features/stock-in.js', 'utf8'),
        /export const canStockIn = isManagerRole;/);
    const users = [
        { uid: 'rafi', nickname: 'Rafi', role: 'super_admin', approved: true },
        { uid: 'sumon', nickname: 'Sumon', role: 'user', approved: true },
        { uid: 'wahid', nickname: 'Wahid', role: 'user', approved: true }
    ];
    const s = handoverSummary([], handoverRoster(users, []), null);
    assert.equal(s.rows.filter(r => r.name === 'Sumon').length, 1);
    assert.match(s.detail, /Sumon/);
});


test('handover diagnostic + every manager UI role alias loads roster', async () => {
    const { canApproveHandover } = await import('../src/features/eod/handover.js');
    for (const role of ['admin', 'super_admin', 'superadmin', 'Super Admin',
        'center_admin', 'manager', 'floor_manager', 'shop_manager',
        'owner', 'system_owner', 'center_owner', 'center_manager']) {
        assert.equal(canApproveHandover(role), true, role);
    }
    const store = fs.readFileSync('src/features/eod/handover-store.js', 'utf8');
    assert.match(store, /rosterLoadedCount: rosterUsers\.length/);
    assert.match(store, /actorRole: a\.role/);
    assert.match(store, /rosterErrorCode = String\(err\?\.code/);
    const ui = fs.readFileSync('src/features/eod/handover-ui.js', 'utf8');
    // Diagnostic line removed 2027-01-01 card perfect; roster
    // load failure still surfaces as a visible error, never silent.
    assert.doesNotMatch(ui, /data-ho-diagnostic|Diag · Roster:/);
    assert.match(ui, /rosterError/);
});

test('live diag: Sumon uid in expected under Shovon name still shows once', () => {
    // Diag live 31/12: Roster 8 loaded, Rows 5, Role admin, Error
    // none — Asha,Rafi,Rakiba,Shovon,Wahid, Sumon missing. Sumon's
    // uid sat in an expected row under another agentName and the
    // seenUids skip dropped him; summary also merged by uid first.
    const users = [
        { uid: 'uid-asha', nickname: 'Asha', role: 'user', approved: true },
        { uid: 'uid-rafi', nickname: 'Rafi', role: 'admin', approved: true },
        { uid: 'uid-rakiba', nickname: 'Rakiba', role: 'agent', approved: true },
        { uid: 'uid-shovon', nickname: 'Shovon', role: 'Employee', approved: true },
        { uid: 'uid-sumon', nickname: 'Sumon', role: 'Floor Agent', approved: true, disabled: false },
        { uid: 'uid-wahid', nickname: 'Wahid', role: 'user', approved: true },
        { uid: 'uid-razu', nickname: 'Razu Vai', role: 'manager', approved: true },
        { uid: 'uid-rana', nickname: 'Rana Vai', role: 'owner', approved: true }
    ];
    const exp = expectedByAgent([
        { agentId: 'uid-asha', agentName: 'Asha', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4280, mfsAmt: 0 },
        { agentId: 'uid-rafi', agentName: 'Rafi', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4175, mfsAmt: 0 },
        { agentId: 'uid-rakiba', agentName: 'Rakiba', dateStr: '31/12/2026', name: 'ERS', cashAmt: 5174, mfsAmt: 0 },
        // Desk-stamped: Sumon's uid, Shovon's name + app cash.
        { agentId: 'uid-sumon', agentName: 'Shovon', dateStr: '31/12/2026', name: 'ERS', cashAmt: 8451, mfsAmt: 0 },
        { agentId: 'uid-wahid', agentName: 'Wahid', dateStr: '31/12/2026', name: 'ERS', cashAmt: 4218, mfsAmt: 0 }
    ], '31/12/2026');
    const roster = handoverRoster(users, [...exp.values()]);
    const s = handoverSummary([], roster, null);
    assert.deepEqual(s.rows.map(r => r.name),
        ['Asha', 'Rafi', 'Rakiba', 'Shovon', 'Sumon', 'Wahid']);
    const sumon = s.rows.find(r => r.name === 'Sumon');
    assert.equal(sumon.uid, 'uid-sumon');
    assert.equal(sumon.expectedCash, 0);
    assert.equal(sumon.status, 'pending');
    // App cash stays attributed to the tx agentName row.
    assert.equal(s.rows.find(r => r.name === 'Shovon').expectedCash, 8451);
    assert.equal(s.detail.match(/Sumon/g).length, 1);
    // Sumon's declaration attaches to Sumon, never renames Shovon.
    const s2 = handoverSummary(
        [{ uid: 'uid-sumon', name: 'Sumon', status: 'declared', expectedCash: 0, expectedMfs: 0, declaredCash: 0, declaredMfs: 0 }],
        roster, null);
    assert.equal(s2.rows.find(r => r.name === 'Sumon').status, 'declared');
    assert.equal(s2.rows.find(r => r.name === 'Shovon').status, 'pending');
    assert.equal(s2.rows.find(r => r.name === 'Shovon').expectedCash, 8451);
});

test('handover card: closed by default, header summary, tap toggles, no prompt/diag', () => {
    const ui = fs.readFileSync(new URL('../src/features/eod/handover-ui.js', import.meta.url), 'utf8');
    assert.match(ui, /let cardOpen = embedded && !startClosed;/);
    assert.match(ui, /embedded = false/);
    assert.match(ui, /data-ho-card-toggle/);
    assert.match(ui, /aria-expanded="\$\{cardOpen\}"/);
    assert.match(ui, /cardOpen = !cardOpen/);
    assert.doesNotMatch(ui, /data-ho-always-open|localStorage.*cardOpen|sessionStorage.*cardOpen/);
    assert.match(ui, /approved<\/span>|approved`/);
    // Simple card: no stepper/tiles/table/segments/clutter, standard
    // chevron. V4 approved preview adds one closed progress bar.
    assert.doesNotMatch(ui, /ho-tiles|ho-badge|data-ho-toggle|⌄|⌃/);
    assert.match(ui, /class="ho-bar" role="progressbar"/);
    assert.match(ui, /m6 9 6 6 6-6/);
    assert.match(ui, /ho-approve/);
    assert.match(ui, />Pending</);
    assert.match(ui, /Your handover/);
    assert.match(ui, /Counted cash/);
    assert.match(ui, /Waiting: \$\{waiting\} agent/);
    assert.match(ui, /data-ho-sheet-save/);
    assert.doesNotMatch(ui, /window\.prompt/);
    assert.doesNotMatch(ui, /Diag · Roster|data-ho-diagnostic/);
    assert.doesNotMatch(ui, /<details/);
});
