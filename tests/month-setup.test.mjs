import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    activeMonthGuard, activeMonthKeyOf, buildMonthAudit, buildMonthRolloverPayload, buildMonthSetupDoc,
    buildMonthConnectPayload, buildMonthRepairPayload, buildMonthSharePayload, buildMonthStatusPayload,
    buildScriptVersionPayload, parseScriptVersionResult, REQUIRED_SCRIPT_VERSION, canManageMonthSetup,
    canShareMonthSetup, compareOpening, deriveMonthSetup,
    isMonthSetupEnabled, lastDayGate, monthContext, monthIdempotencyKey,
    MONTH_SHARE_RECIPIENTS, parseMonthConnectResult, parseMonthResult, parseMonthShareResult,
    planActivate, planCreate, planRollback, verifyReportOk
} from '../src/features/month-setup.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const SUBMITTED = { state: 'submitted', locked: true, sheet: { status: 'verified' } };
const VERIFY_OK = {
    status: 'Done', openingMatched: 3, openingTotal: 3, mismatches: [],
    formulaMismatches: 0, protectionOk: true, missingEditors: [], missingViewers: [], hiddenDailyTabs: 0, warnings: []
};
const actor = { uid: 'u1', name: 'Rafi', role: 'super_admin' };

test('next month calc: Dec -> Jan, leap last day, invalid input', () => {
    assert.deepEqual(monthContext('2026-12-31'), {
        currentKey: '2026-12', currentLabel: 'Dec 2026',
        nextKey: '2027-01', nextLabel: 'Jan 2027',
        previousKey: '2026-11', previousLabel: 'Nov 2026',
        previousLastDayKey: '2026-11-30', lastDayKey: '2026-12-31'
    });
    assert.equal(monthContext('2028-02-10').lastDayKey, '2028-02-29');
    assert.equal(monthContext('2027-01').nextKey, '2027-02');
    assert.equal(monthContext('garbage'), null);
    assert.equal(monthIdempotencyKey('2027-01'), 'month_2027-01');
});

test('roles: Admin/Manager/Owner incl. super_admin aliases, agents blocked', () => {
    for (const role of ['admin', 'super_admin', 'Super Admin', 'manager',
        'center_manager', 'owner', 'Center Owner']) {
        assert.equal(canManageMonthSetup(role), true, role);
    }
    for (const role of ['user', 'agent', 'Floor Agent', '', null]) {
        assert.equal(canManageMonthSetup(role), false, String(role));
    }
});

test('setting: Month Setup default ON, explicit Settings OFF hides it', () => {
    const loc = (search) => ({ search });
    assert.equal(isMonthSetupEnabled({}, loc(''), null), true);
    assert.equal(isMonthSetupEnabled({}, loc('?month=0'), null), true);
    assert.equal(isMonthSetupEnabled({ eodReconciliation: true }, loc(''), null), true);
    assert.equal(isMonthSetupEnabled({ eodReconciliation: false }, loc(''), null), false);
    assert.equal(isMonthSetupEnabled({ eodReconciliation: false }, loc('?month=1'), null), true);
});

test('last-day gate: blocked until Final Submitted + locked + verified', () => {
    assert.equal(lastDayGate(null).reason, 'Last day not Final Submitted.');
    assert.equal(lastDayGate({ state: 'locked', locked: true }).ok, false);
    assert.equal(
        lastDayGate({ state: 'submitted', locked: true, sheet: { status: 'pending' } }).reason,
        'Last day Sheet not verified.');
    assert.equal(lastDayGate(SUBMITTED).ok, true);
    assert.equal(lastDayGate({ finalSubmitted: true, locked: true, verified: true }).ok, true);
});

test('derive: Not ready -> Ready only when gate + endpoint pass', () => {
    const base = { todayISO: '2026-12-31', endpointConfigured: true };
    let d = deriveMonthSetup({ ...base, lastDayState: null });
    assert.equal(d.status, 'not-ready');
    assert.equal(d.statusLabel, 'Not ready');
    assert.equal(d.canCreate, false);
    assert.match(d.createReason, /Final Submitted/);

    d = deriveMonthSetup({ ...base, lastDayState: SUBMITTED, endpointConfigured: false });
    assert.equal(d.status, 'not-ready');
    assert.match(d.createReason, /endpoint not set up/);

    d = deriveMonthSetup({ ...base, lastDayState: SUBMITTED });
    assert.equal(d.status, 'ready');
    assert.equal(d.canCreate, true);
    assert.equal(planCreate(d).idempotencyKey, 'month_2027-01');
    assert.equal(d.steps.length, 5);
    assert.equal(d.steps[0].ok, true);
});

test('derive recovery: Jan 2027 from Dec endpoint when Jan sheet missing', () => {
    // 2 Jan, no Jan setup doc, probe: Jan sheet does not exist,
    // Dec 31 not Final Submitted yet. Target must be Jan (not Feb),
    // Create enabled with as-is opening warning.
    let d = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: null, nextSetup: null,
        currentSheetExists: false, previousLastDayState: null,
        lastDayState: null, endpointConfigured: true
    });
    assert.equal(d.recovery, true);
    assert.equal(d.targetKey, '2027-01');
    assert.equal(d.targetLabel, 'Jan 2027');
    assert.equal(d.sourceKey, '2026-12');
    assert.equal(d.gateDayKey, '2026-12-31');
    assert.equal(d.status, 'ready');
    assert.equal(d.canCreate, true);
    assert.match(d.recoveryWarning, /Dec 2026 last day not Final Submitted/);
    assert.equal(planCreate(d).idempotencyKey, 'month_2027-01');
    assert.equal(d.steps[1].label, 'Create Jan 2027 sheet');

    // Dec 31 submitted: no warning, same target.
    d = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: null, nextSetup: null,
        currentSheetExists: false, previousLastDayState: SUBMITTED,
        endpointConfigured: true
    });
    assert.equal(d.targetKey, '2027-01');
    assert.equal(d.recoveryWarning, '');
    assert.equal(d.canCreate, true);

    // Jan sheet exists (probe) and no setup doc: normal Feb target,
    // blocked until Jan 31 Final Submitted.
    d = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: null, nextSetup: null,
        currentSheetExists: true, lastDayState: null,
        endpointConfigured: true
    });
    assert.equal(d.recovery, false);
    assert.equal(d.targetKey, '2027-02');
    assert.equal(d.canCreate, false);

    // Jan Active: Feb target. Jan Verified not active: stay on Jan.
    const janDoc = (status) => ({
        monthKey: '2027-01', fromMonthKey: '2026-12', status,
        idempotencyKey: 'month_2027-01', verify: VERIFY_OK
    });
    d = deriveMonthSetup({
        todayISO: '2027-01-15', currentSetup: janDoc('active'),
        nextSetup: null, currentSheetExists: true,
        endpointConfigured: true
    });
    assert.equal(d.targetKey, '2027-02');
    assert.equal(d.status, 'not-ready'); // Feb create still gated
    assert.equal(d.canRollback, true); // Jan Active rollback always visible
    assert.equal(d.rollbackMonthKey, '2027-01');
    assert.equal(d.rollbackSourceKey, '2026-12');
    assert.equal(d.rollbackSourceLabel, 'Dec 2026');
    assert.equal(planRollback(d).monthKey, '2027-01');
    assert.equal(planRollback(d).activeMonthKey, '2026-12');
    d = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: janDoc('verified'),
        nextSetup: null, currentSheetExists: true,
        endpointConfigured: true, newEndpointConfirmed: true
    });
    assert.equal(d.targetKey, '2027-01');
    assert.equal(d.canActivate, true);
    assert.equal(planActivate(d).activeMonthKey, '2027-01');
    assert.equal(planRollback(d).activeMonthKey, '2026-12');
});

test('derive: Creating/Created/Verified/Active/Rolled back + guards', () => {
    const base = { todayISO: '2026-12-31', lastDayState: SUBMITTED, endpointConfigured: true };
    const doc = (status, extra = {}) => ({
        monthKey: '2027-01', fromMonthKey: '2026-12', status,
        idempotencyKey: 'month_2027-01', verify: VERIFY_OK, ...extra
    });

    let d = deriveMonthSetup({ ...base, setup: doc('creating') });
    assert.equal(d.statusLabel, 'Creating');
    assert.equal(d.canCreate, false);
    assert.equal(d.canCheckStatus, true);

    d = deriveMonthSetup({ ...base, setup: doc('created', { verify: { ...VERIFY_OK, openingMatched: 2 } }) });
    assert.equal(d.status, 'created');
    assert.equal(d.canActivate, false);
    assert.match(planActivate(d).error, /only after Verified/);

    // Stored Verified with a failing report downgrades to Created.
    d = deriveMonthSetup({ ...base, setup: doc('verified', { verify: { ...VERIFY_OK, formulaMismatches: 1 } }) });
    assert.equal(d.status, 'created');

    d = deriveMonthSetup({ ...base, setup: doc('verified') });
    assert.equal(d.status, 'verified');
    assert.equal(d.canActivate, true); // central endpoint, no new setup
    d = deriveMonthSetup({ ...base, setup: doc('verified'), newEndpointConfirmed: true });
    assert.equal(d.canActivate, true);
    assert.equal(planActivate(d).nextStatus, 'active');
    assert.equal(d.canRollback, true);

    d = deriveMonthSetup({ ...base, setup: doc('active'), newEndpointConfirmed: true });
    assert.equal(d.statusLabel, 'Active');
    assert.equal(d.canCreate, false);
    assert.equal(planRollback(d).activeMonthKey, '2026-12');
    assert.equal(planRollback(d).status, 'rolled-back');

    d = deriveMonthSetup({ ...base, setup: doc('rolled-back'), newEndpointConfirmed: true });
    assert.equal(d.statusLabel, 'Rolled back');
    assert.equal(d.canActivate, true); // verified sheet can re-activate

    d = deriveMonthSetup({ ...base, setup: doc('failed', { error: 'boom' }) });
    assert.equal(d.status, 'failed');
    assert.equal(d.canCreate, true); // retry is idempotent
});

test('opening compare + verify report rules', () => {
    assert.equal(compareOpening(
        [{ item: 'SIM', qty: 5 }, { item: 'SIM', qty: 1 }, { item: 'Card', qty: 0 }],
        [{ item: 'sim', qty: 6 }]
    ).ok, true);
    const bad = compareOpening([{ item: 'SIM', qty: 5 }], [{ item: 'SIM', qty: 4 }, { item: 'X', qty: 1 }]);
    assert.equal(bad.ok, false);
    assert.equal(bad.mismatches.length, 2);
    assert.equal(compareOpening([], []).ok, false);

    assert.equal(verifyReportOk(VERIFY_OK), true);
    assert.equal(verifyReportOk({ ...VERIFY_OK, status: 'Warnings', warnings: ['Negative opening stock: X'] }), true);
    assert.equal(verifyReportOk({ ...VERIFY_OK, status: 'Failed' }), false);
    assert.equal(verifyReportOk({ ...VERIFY_OK, openingTotal: 0, openingMatched: 0 }), false);
    assert.equal(verifyReportOk({ ...VERIFY_OK, missingViewers: ['manager@example.com'] }), true); // sharing optional, not verify gate
    assert.equal(verifyReportOk({ ...VERIFY_OK, hiddenDailyTabs: 31 }), false);
    assert.equal(verifyReportOk(null), false);
});

test('payloads carry action + idempotency key, never a secret', () => {
    const p = buildMonthRolloverPayload({ nextKey: '2027-01', currentKey: '2026-12', actor });
    assert.equal(p.action, 'monthRollover');
    assert.equal(p.idempotencyKey, 'month_2027-01');
    assert.equal(p.year, 2027);
    assert.equal(p.month, 1);
    assert.ok(!('secret' in p));
    assert.equal(buildMonthStatusPayload({ nextKey: '2027-01', actor }).action, 'monthStatus');
    assert.equal(buildMonthRolloverPayload({ nextKey: 'bad', actor }), null);
});

test('parse result: Verified only on passing report, fields whitelisted', () => {
    const ok = parseMonthResult({
        ok: true, exists: true, duplicate: true, monthKey: '2027-01',
        targetName: 'Jan 2027', url: 'https://docs.google.com/spreadsheets/d/x',
        verify: VERIFY_OK, report: 'Done: Jan 2027', secret: 'leak-me-not'
    }, '2027-01');
    assert.equal(ok.status, 'verified');
    assert.equal(ok.duplicate, true);
    assert.ok(!JSON.stringify(ok).includes('leak-me-not'));

    assert.equal(parseMonthResult({ ok: true, exists: false }, '2027-01').status, 'failed');
    assert.equal(parseMonthResult(
        { ok: true, exists: true, verify: { ...VERIFY_OK, openingMatched: 1 } }, '2027-01'
    ).status, 'created');
    assert.equal(parseMonthResult({ ok: true, monthKey: '2027-02' }, '2027-01').ok, false);
    assert.equal(parseMonthResult(null, '2027-01').ok, false);
});

test('doc + audit builders: audit who/when/result, idempotent keys', () => {
    const at = '2026-12-31T18:00:00.000Z';
    const doc = buildMonthSetupDoc({
        nextKey: '2027-01', currentKey: '2026-12', status: 'creating', actor, at
    });
    assert.equal(doc.idempotencyKey, 'month_2027-01');
    assert.equal(doc.attempts, 1);
    assert.equal(doc.createdBy.uid, 'u1');
    const active = buildMonthSetupDoc({
        nextKey: '2027-01', currentKey: '2026-12', status: 'active', actor, at,
        previous: { ...doc, status: 'verified', verify: VERIFY_OK, url: 'https://x' }
    });
    assert.equal(active.activeMonthKey, '2027-01');
    assert.equal(active.url, 'https://x'); // preserved across transitions
    assert.equal(active.attempts, 1);

    const a1 = buildMonthAudit({ act: 'verified', nextKey: '2027-01', status: 'verified', actor, at, result: 'Jan 2027' });
    assert.equal(a1.key, 'verified_2027-01');
    assert.equal(a1.doc.by.name, 'Rafi');
    assert.equal(a1.doc.at, at);
    const a2 = buildMonthAudit({ act: 'rollback', nextKey: '2027-01', status: 'rolled-back', actor, at });
    assert.match(a2.key, /^rollback_2027-01_\d{14}$/);
});

test('optional sharing: Admin only, fixed recipients, active Jan target', () => {
    assert.equal(canShareMonthSetup('admin'), true);
    assert.equal(canShareMonthSetup('super_admin'), true);
    for (const role of ['manager', 'center_manager', 'owner', 'user']) {
        assert.equal(canShareMonthSetup(role), false, role);
    }
    assert.deepEqual(MONTH_SHARE_RECIPIENTS.map(r => [r.key, r.email, r.permission]), [
        ['owner', 'Grambanglarsp477@gmail.com', 'editor'],
        ['manager', 'rajumdnurunnobi@gmail.com', 'viewer']
    ]);
    const janDoc = {
        monthKey: '2027-01', fromMonthKey: '2026-12', status: 'active',
        idempotencyKey: 'month_2027-01', verify: VERIFY_OK,
        sharing: { owner: { status: 'shared', at: '2027-01-02T11:00:00Z' } }
    };
    const d = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: janDoc, nextSetup: null,
        currentSheetExists: true, endpointConfigured: true,
        actorRole: 'super_admin'
    });
    assert.equal(d.targetKey, '2027-02');
    assert.equal(d.shareTargets.length, 1);
    assert.equal(d.shareTargets[0].monthKey, '2027-01');
    assert.equal(d.shareTargets[0].canShare, true);
    assert.equal(d.shareTargets[0].recipients[0].statusLabel, 'Shared');
    assert.equal(d.shareTargets[0].recipients[1].statusLabel, 'Not shared');
    const manager = deriveMonthSetup({
        todayISO: '2027-01-02', currentSetup: janDoc, nextSetup: null,
        currentSheetExists: true, endpointConfigured: true,
        actorRole: 'manager'
    });
    assert.equal(manager.shareTargets[0].canShare, false);

    const payload = buildMonthSharePayload({
        monthKey: '2027-01', recipient: 'manager', actor
    });
    assert.equal(payload.action, 'monthShare');
    assert.equal(payload.recipient, 'manager');
    assert.ok(!('email' in payload));
    assert.equal(buildMonthSharePayload({
        monthKey: '2027-01', recipient: 'anyone@example.com', actor
    }), null);
    assert.equal(parseMonthShareResult({
        ok: true, shared: true, monthKey: '2027-01',
        recipient: 'manager', permission: 'viewer'
    }, '2027-01', 'manager').email, 'rajumdnurunnobi@gmail.com');
    assert.equal(parseMonthShareResult({
        ok: true, shared: true, recipient: 'manager', permission: 'editor'
    }, '2027-01', 'manager').ok, false);

    const sharedDoc = buildMonthSetupDoc({
        nextKey: '2027-01', currentKey: '2026-12', status: 'active',
        actor, at: '2027-01-02T12:00:00.000Z', previous: janDoc,
        shareResult: { recipient: 'manager' }
    });
    assert.equal(sharedDoc.sharing.owner.status, 'shared');
    assert.equal(sharedDoc.sharing.manager.permission, 'viewer');
    const audit = buildMonthAudit({
        act: 'share-manager', nextKey: '2027-01', status: 'active',
        actor, at: '2027-01-02T12:00:00.000Z'
    });
    assert.match(audit.key, /^share-manager_2027-01_\d{14}$/);
});

// ---- Script contract: both .gs files in one project scope, as deployed ----
function loadScripts() {
    const context = vm.createContext({ console });
    vm.runInContext(read('apps-script/MonthlyTemplateAndCalc.gs'), context);
    vm.runInContext(read('apps-script/EodSubmit.gs'), context);
    return context;
}
const SECRET = 's'.repeat(20);
const monthPayload = (extra = {}) => ({
    v: 1, action: 'monthRollover', monthKey: '2027-01', year: 2027, month: 1,
    fromMonthKey: '2026-12', idempotencyKey: 'month_2027-01', by: 'Rafi',
    actor, secret: SECRET, ...extra
});

test('script: secret + role + month validation before any rollover', () => {
    const ctx = loadScripts();
    let calls = 0;
    const env = {
        secret: SECRET,
        monthRollover: () => { calls++; return { ok: true }; },
        monthStatus: () => { calls++; return { ok: true, exists: false }; }
    };
    assert.equal(ctx.eodExecute_(monthPayload({ secret: 'wrong' }), env).error, 'Unauthorized.');
    assert.match(ctx.eodExecute_(
        monthPayload({ actor: { uid: 'u2', name: 'Agent', role: 'user' } }), env).error,
        /Admin, Manager or Owner only/);
    assert.match(ctx.eodExecute_(
        monthPayload({ idempotencyKey: 'month_2027-02' }), env).error, /idempotency/);
    assert.match(ctx.eodExecute_(
        monthPayload({ fromMonthKey: '2026-11' }), env).error, /previous month/);
    assert.equal(calls, 0);

    const ok = ctx.eodExecute_(monthPayload(), env);
    assert.equal(ok.ok, true);
    assert.equal(ok.monthKey, '2027-01');
    assert.equal(ok.action, 'monthRollover');
    assert.ok(!JSON.stringify(ok).includes(SECRET));
    const status = ctx.eodExecute_(monthPayload({ action: 'monthStatus' }), env);
    assert.equal(status.exists, false);
    assert.equal(calls, 2);
});

test('script: dispatch reaches mtExecuteRollover_ path, duplicate returns existing', () => {
    const ctx = loadScripts();
    // Mock env for the pure rollover core (existing prechecks/lock/
    // copy-only/verify/rollback stay in MonthlyTemplateAndCalc).
    const copy = {
        url: 'https://docs.google.com/spreadsheets/d/new',
        rebuildDailyTabs() {}, writeOpeningBalances() {},
        preserveEditors() {}, protectDailyTabs() {},
        readOpeningBalances: () => [{ item: 'SIM', qty: 5 }],
        countFormulaMismatches: () => 0,
        checkProtection: () => true,
        getEditors: () => ['a@example.com'],
        log() {}, trash: () => true, renameDoNotUse() {}
    };
    const state = {
        sheetNames: ['Master Database', 'Stock In', 'Master_Template', 'Commission Master'],
        registryRows: null,
        opening: [{ item: 'SIM', qty: 5, price: 10 }],
        editors: ['a@example.com'],
        existingFileNames: []
    };
    const env = {
        secret: SECRET,
        monthRollover: (year, month) => ctx.mtExecuteRollover_(year, month, {
            acquireLock: () => true, releaseLock() {},
            getState: () => state, copyWorkbook: () => copy,
            actor: 'Rafi', nowIso: () => '2026-12-31T18:00:00.000Z'
        })
    };
    const created = ctx.eodExecute_(monthPayload(), env);
    assert.equal(created.ok, true);
    assert.equal(created.targetName, 'Jan 2027');
    assert.equal(created.verify.openingMatched, 1);
    assert.match(created.report, /Opening matched: 1 \/ 1/);

    // Precheck duplicate still blocks a raw second create in the core;
    // the app path returns existing via mtExistingMonthResult_ instead.
    state.existingFileNames = ['Jan 2027'];
    const dup = ctx.eodExecute_(monthPayload(), env);
    assert.equal(dup.ok, false);
    assert.match(dup.error, /already exists/);
    const src = read('apps-script/MonthlyTemplateAndCalc.gs');
    assert.match(src, /function mtMonthRolloverFromApp_/);
    assert.match(src, /mtExistingMonthResult_\(year, month, sourceSs\)/);
    assert.match(src, /duplicate: true/);
    assert.match(src, /skipLock: true/); // doPost already holds the lock
});

test('script: monthShare Admin only, fixed permission, verified', () => {
    const ctx = loadScripts();
    const calls = [];
    const env = {
        secret: SECRET,
        monthShare: (monthKey, recipientKey, recipient) => {
            calls.push([monthKey, recipientKey, recipient.email, recipient.permission]);
            return {
                targetName: 'Jan 2027',
                url: 'https://docs.google.com/spreadsheets/d/jan',
                editors: recipientKey === 'owner' ? [recipient.email] : [],
                viewers: recipientKey === 'manager' ? [recipient.email] : []
            };
        }
    };
    const sharePayload = (extra = {}) => monthPayload({
        action: 'monthShare', recipient: 'owner', ...extra
    });
    assert.match(ctx.eodExecute_(sharePayload({
        actor: { uid: 'u2', name: 'Manager', role: 'manager' }
    }), env).error, /Admin only/);
    assert.match(ctx.eodExecute_(sharePayload({
        actor: { uid: 'u3', name: 'Owner', role: 'owner' }
    }), env).error, /Admin only/);
    assert.match(ctx.eodExecute_(sharePayload({
        recipient: 'anyone@example.com'
    }), env).error, /Invalid share recipient/);
    assert.equal(calls.length, 0);
    const owner = ctx.eodExecute_(sharePayload(), env);
    assert.equal(owner.shared, true);
    assert.equal(owner.permission, 'editor');
    const manager = ctx.eodExecute_(sharePayload({ recipient: 'manager' }), env);
    assert.equal(manager.permission, 'viewer');
    assert.deepEqual(calls, [
        ['2027-01', 'owner', 'Grambanglarsp477@gmail.com', 'editor'],
        ['2027-01', 'manager', 'rajumdnurunnobi@gmail.com', 'viewer']
    ]);
    const monthly = read('apps-script/MonthlyTemplateAndCalc.gs');
    assert.doesNotMatch(monthly, /preserveSharing|preserveEditors/);
    const eod = read('apps-script/EodSubmit.gs');
    assert.match(eod, /action === 'monthShare'/);
    assert.match(eod, /file\.addEditor\(recipient\.email\)/);
    assert.match(eod, /file\.removeEditor\(recipient\.email\)/);
    assert.match(eod, /file\.addViewer\(recipient\.email\)/);
});

test('script: source guard + lightweight probe', () => {
    const ctx = loadScripts();
    let calls = 0;
    const env = {
        secret: SECRET,
        getWorkbookMonthKey: () => '2026-12',
        monthRollover: () => { calls++; return { ok: true, exists: true }; },
        monthStatus: () => { calls++; return { ok: true, exists: false }; },
        monthStatusProbe: () => ({
            ok: true, exists: false, duplicate: false,
            targetName: 'Jan 2027', verify: null
        })
    };
    // Jan from Dec endpoint: allowed, source echoed.
    const ok = ctx.eodExecute_(monthPayload(), env);
    assert.equal(ok.ok, true);
    assert.equal(ok.sourceMonthKey, '2026-12');
    // Probe uses lightweight path, not full status verify.
    const probe = ctx.eodExecute_(
        monthPayload({ action: 'monthStatus', probe: true }), env);
    assert.equal(probe.exists, false);
    assert.equal(probe.sourceMonthKey, '2026-12');
    assert.equal(calls, 1);
    // Feb from Dec endpoint (skipping Jan): hard reject, no call.
    const skip = ctx.eodExecute_(monthPayload({
        monthKey: '2027-02', year: 2027, month: 2,
        fromMonthKey: '2027-01', idempotencyKey: 'month_2027-02'
    }), env);
    assert.equal(skip.ok, false);
    assert.match(skip.error, /Wrong source month/);
    assert.equal(calls, 1);
    // Endpoint already Jan: existing, never a second copy.
    env.getWorkbookMonthKey = () => '2027-01';
    const dup = ctx.eodExecute_(monthPayload(), env);
    assert.equal(dup.ok, true);
    assert.equal(dup.exists, true);
    assert.equal(dup.duplicate, true);
    assert.equal(calls, 1);
    const src = read('apps-script/MonthlyTemplateAndCalc.gs');
    assert.match(src, /function mtMonthProbe_/);
    assert.match(src, /function mtWorkbookMonthKey_/);
});

test('store + UI + wiring contract', () => {
    const store = read('src/features/month-setup-store.js');
    assert.match(store, /month_setups|monthSetupPath/);
    assert.match(store, /buildMonthRolloverPayload/);
    assert.match(store, /endpointConfig\(AppState\)/);
    assert.match(store, /canManageMonthSetup/);
    assert.match(store, /probe: true/); // current-sheet existence probe
    assert.match(store, /loaded\.targetKey/); // recovery target, not always next
    assert.ok(!/console\.(log|warn|error)/.test(store), 'no secret logging');
    assert.ok(!store.includes('eodSheetSecret'), 'secret only via endpoint config');

    const ui = read('src/features/month-setup-ui.js');
    assert.match(ui, /let cardOpen = embedded/); // standalone closed by default
    assert.match(ui, /data-ms-toggle/); // standalone header summary toggle
    assert.match(ui, /openMonthSetupPanel/); // embedded: reads on row open
    assert.match(ui, /amolnama:month-setup-status/); // row status, no extra reads
    assert.match(ui, /canManageMonthSetup\(AppState\.currentUserRole\)/);
    assert.match(ui, /import\('\.\/month-setup-store\.js'\)/); // lazy store
    assert.match(ui, /Create .* Sheet/);
    assert.match(ui, /disabled/);
    assert.doesNotMatch(ui, /New endpoint \+ secret saved in Settings/); // central endpoint
    assert.match(ui, /Rollback to/);
    assert.match(ui, /d\.canRollback \? `<div class="ms-guide">/);
    assert.match(ui, /rollbackSourceLabel/);
    assert.match(store, /targetKey: plan\.monthKey/); // rollback saves Jan doc, not Feb
    assert.match(store, /shareMonthSheet/);
    assert.match(store, /assertShareActor/);
    assert.match(ui, /Share .* sheet · Optional/);
    assert.match(ui, /Admin only\. Nothing is shared automatically\./);
    assert.match(ui, /data-ms-share/);
    assert.ok(!ui.includes('prompt('), 'no prompt dialogs');
    for (const banned of ['setDoc', 'updateDoc', 'runTransaction']) {
        assert.ok(!ui.includes(banned), `ui must not use ${banned}`);
    }

    const html = read('index.html');
    assert.match(html, /id="month-setup-root" style="display: none;"/);
    const main = read('src/main.js');
    assert.match(main, /initMonthSetupCard/);
    const rules = read('firestore.rules');
    assert.match(rules, /match \/month_setups\/\{monthKey\}/);
    assert.match(rules, /match \/month_setups\/\{monthKey\}\/audit\/\{auditId\}/);
    assert.match(rules, /'month_' \+ monthKey/);
    assert.match(rules, /share-owner/);
    assert.match(rules, /unchanged\(\['sharing'\]\) \|\| isAdmin\(\)/);
});


test('active month: rollback Dec governs writes on 2 Jan', () => {
    assert.equal(activeMonthKeyOf({
        currentKey: '2027-01',
        currentSetup: { status: 'rolled-back', activeMonthKey: '2026-12' },
        nextSetup: null
    }), '2026-12');
    assert.equal(activeMonthKeyOf({
        currentKey: '2027-01',
        currentSetup: { status: 'active' }, nextSetup: null
    }), '2027-01');
    assert.match(activeMonthGuard('2027-01-02', '2026-12'), /Active sheet is Dec 2026/);
    assert.equal(activeMonthGuard('2026-12-31', '2026-12'), '');
});


test('monthConnect: Admin only, exact source, registry self-register guard', () => {
    const payload = buildMonthConnectPayload({
        nextKey: '2027-01', currentKey: '2026-12', actor
    });
    assert.equal(payload.action, 'monthConnect');
    assert.equal(payload.mode, 'monthConnect');
    assert.match(parseMonthConnectResult(
        { ok: false, error: 'Unknown mode.' }, '2026-12').error,
        /still running old script/);
    assert.equal(payload.fromMonthKey, '2026-12');
    assert.equal(parseMonthConnectResult({
        ok: true, connected: true, sourceMonthKey: '2026-12',
        targetName: 'Dec 2026', url: 'https://docs.google.com/x'
    }, '2026-12').ok, true);
    const ctx = loadScripts();
    const calls = [];
    const env = {
        secret: monthPayload().secret,
        monthConnect: (sourceKey) => {
            calls.push(sourceKey);
            return { connected: true, targetName: 'Dec 2026', url: 'https://docs.google.com/dec' };
        }
    };
    assert.match(ctx.eodExecute_(monthPayload({
        action: 'monthConnect',
        actor: { uid: 'u2', name: 'Manager', role: 'manager' }
    }), env).error, /Admin only/);
    const ok = ctx.eodExecute_(monthPayload({
        action: 'monthConnect', mode: 'monthConnect' }), env);
    assert.equal(ok.connected, true);
    assert.deepEqual(calls, ['2026-12']);
    const eod = read('apps-script/EodSubmit.gs');
    assert.match(eod, /if \(activeKey\) eodRegisterMonth_/);
    assert.match(eod, /candidate\.getName\(\) !== targetName/);
    assert.match(eod, /getSheetByName\('Items'\)/);
});


test('script version handshake: old endpoint named, current proves deployment', () => {
    assert.deepEqual(buildScriptVersionPayload(),
        { v: 1, action: 'scriptVersion', mode: 'scriptVersion' });
    const url = 'https://script.google.com/macros/s/AKfycXYZ123456/exec';
    const old = parseScriptVersionResult({ ok: false, error: 'Unknown mode.' }, url);
    assert.equal(old.ok, false);
    assert.match(old.label, /Old script at saved endpoint · deployment …123456/);
    assert.match(old.error, /Dec 2026 > Extensions > Apps Script > EodSubmit file/);
    assert.match(old.error, /deployment ending …123456/);
    const current = parseScriptVersionResult({
        ok: true, scriptVersion: REQUIRED_SCRIPT_VERSION,
        capabilities: ['monthConnect', 'monthRepair'], boundWorkbookName: 'Dec 2026',
        deploymentId: 'AKfycXYZ123456'
    }, url);
    assert.equal(current.ok, true);
    assert.match(current.label, /Dec 2026 · deployment …123456/);
    const wrongHost = parseScriptVersionResult({
        ok: true, scriptVersion: REQUIRED_SCRIPT_VERSION,
        capabilities: ['monthConnect', 'monthRepair'], boundWorkbookName: 'Dec 2026 TEST',
        deploymentId: 'AKfycXYZ123456'
    }, url);
    assert.equal(wrongHost.ok, false);
    assert.match(wrongHost.error, /must live in Dec 2026, not TEST/);
    const ctx = loadScripts();
    const reply = ctx.eodExecute_({ ...buildScriptVersionPayload(), secret: 'x' }, {
        secret: 'x',
        scriptInfo: { boundWorkbookName: 'Dec 2026', deploymentId: 'AKfycXYZ123456' }
    });
    assert.equal(reply.scriptVersion, REQUIRED_SCRIPT_VERSION);
    assert.ok(reply.capabilities.includes('monthConnect'));
    assert.ok(reply.capabilities.includes('monthRepair'));
    const ui = read('src/features/month-setup-ui.js');
    assert.match(ui, /Check script/);
    assert.match(ui, /scriptCheck\.ok/);
    const store = read('src/features/month-setup-store.js');
    assert.match(store, /buildScriptVersionPayload/);
    assert.match(store, /loaded\.scriptCheck\.ok/);
});

test('monthRepair: Admin only, rolled-back only, payload + script guard', () => {
    const payload = buildMonthRepairPayload({ nextKey: '2027-01', currentKey: '2026-12', actor });
    assert.equal(payload.action, 'monthRepair');
    assert.equal(payload.mode, 'monthRepair');
    const d = deriveMonthSetup({
        currentKey: '2027-01', endpointConfigured: true, actorRole: 'admin',
        currentSetup: { status: 'rolled-back', activeMonthKey: '2026-12', verify: VERIFY_OK },
        nextSetup: null, currentSheetExists: true
    });
    assert.equal(d.canRepair, true);
    assert.match(d.nextStep, /Repair Jan 2027/);
    const mgr = deriveMonthSetup({
        currentKey: '2027-01', endpointConfigured: true, actorRole: 'manager',
        currentSetup: { status: 'rolled-back', activeMonthKey: '2026-12', verify: VERIFY_OK },
        nextSetup: null, currentSheetExists: true
    });
    assert.equal(mgr.canRepair, false);
    const monthly = read('apps-script/MonthlyTemplateAndCalc.gs');
    assert.match(monthly, /mtWorkbookHasSubmittedData_/);
    assert.match(monthly, /old TEST/);
    const ui = read('src/features/month-setup-ui.js');
    assert.match(ui, /Repair .* from/);
    assert.doesNotMatch(ui, /data-ms-connect/);
});
