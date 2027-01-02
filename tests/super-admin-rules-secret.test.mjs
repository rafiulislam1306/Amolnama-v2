// Super Admin / role-variant cluster + Sheet secret move +
// snapshot caps (Eric approved complete update, 2027-01-02).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    normalizeRole, isAdminRole, isAdminOrOwnerRole, isManagerRole, roleIn
} from '../src/utils/roles.js';
import {
    canStartImpersonation, requireRealRole, formatRoleDisplayName,
    buildImpersonatedUserProfile
} from '../src/utils/impersonation.js';
import {
    roleLabel, matchesUserRoleFilter, countUsersByFilter, validateUserDelete
} from '../src/utils/user-management.js';
import {
    resolveSheetEndpoint, sheetEndpointSavePlan, SHEET_PRIVATE_PATH
} from '../src/utils/sheet-endpoint.js';
import { buildSnapshot, canModifyTx, SNAPSHOT_AGG_MAX } from '../src/features/eod/modify.js';
import { canSubmitDay } from '../src/features/eod/submit.js';
import { canApproveHandover } from '../src/features/eod/handover.js';
import { canManageMonthSetup } from '../src/features/month-setup.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const VARIANTS = ['super_admin', 'Super Admin', 'super-admin', ' SUPER_ADMIN ', 'superadmin'];

test('roles: super_admin variants normalize; admin gates admit, owner/manager-only do not leak', () => {
    for (const role of VARIANTS) {
        assert.equal(normalizeRole(role), 'super_admin', role);
        assert.equal(isAdminRole(role), true, role);
        assert.equal(isAdminOrOwnerRole(role), true, role);
        assert.equal(isManagerRole(role), true, role);
        assert.equal(roleIn(role, ['admin']), true, role);
        assert.equal(roleIn(role, ['manager', 'owner']), false, role);
        assert.equal(canStartImpersonation({ realUserRole: role, realUid: 'a', targetUid: 'b' }), true, role);
        assert.equal(canSubmitDay(role), true, role);
        assert.equal(canApproveHandover(role), true, role);
        assert.equal(canManageMonthSetup(role), true, role);
        assert.equal(formatRoleDisplayName(role), 'Super Admin', role);
        assert.equal(roleLabel(role), 'Super Admin', role);
    }
    assert.equal(normalizeRole('Center Admin'), 'admin');
    assert.equal(normalizeRole('Floor Manager'), 'manager');
    assert.equal(normalizeRole('Centre Manager'), 'center_manager');
    assert.equal(normalizeRole('System Owner'), 'owner');
    assert.equal(normalizeRole('Floor Agent'), 'user');
    assert.equal(normalizeRole(''), 'user');
    // Owner stays observer for admin-only gates (old rule).
    assert.equal(isAdminRole('owner'), false);
    assert.equal(canStartImpersonation({ realUserRole: 'owner', realUid: 'a', targetUid: 'b' }), false);
    assert.equal(requireRealRole(
        { realUser: { uid: 'a' }, realUserRole: 'Super Admin' }, ['admin']), true);
    assert.equal(buildImpersonatedUserProfile('u1', { role: 'Super Admin' }).role, 'super_admin');
    // EOD modify: super_admin may modify another agent's entry.
    const tx = { type: 'Item', agentId: 'other', qty: 1, amount: 10 };
    assert.equal(canModifyTx(tx, { role: 'Super Admin', uid: 'me' }).ok, true);
    assert.equal(canModifyTx(tx, { role: 'user', uid: 'me' }).ok, false);
});

test('user management: super_admin filter/count/label, last-admin and delete guards', () => {
    const users = [
        { id: 'root', role: 'Super Admin', approved: true },
        { id: 'adm', role: 'admin', approved: true },
        { id: 'own', role: 'owner', approved: true },
        { id: 'agt', role: 'Floor Agent', approved: true }
    ];
    assert.equal(matchesUserRoleFilter('Super Admin', 'admin'), true);
    assert.equal(matchesUserRoleFilter('Floor Agent', 'user'), true);
    assert.deepEqual(countUsersByFilter(users),
        { all: 4, user: 1, managers: 0, admin: 3, pending: 0 });
    // Regular admin cannot delete the Super Admin; Super Admin can
    // delete a regular admin while another admin remains.
    assert.equal(validateUserDelete({
        actorUid: 'adm', actorRole: 'admin', targetUid: 'root', users
    }).ok, false);
    assert.equal(validateUserDelete({
        actorUid: 'root', actorRole: 'Super Admin', targetUid: 'adm', users
    }).ok, true);
    // Last admin counts super_admin: sole super_admin cannot be deleted
    // by... themselves is already blocked; sole admin + super present
    // means deleting the admin is fine (covered above), and with only
    // one admin total it is blocked.
    const solo = [
        { id: 'root', role: 'super_admin', approved: true },
        { id: 'agt', role: 'user', approved: true }
    ];
    assert.equal(validateUserDelete({
        actorUid: 'root', actorRole: 'super_admin', targetUid: 'root', users: solo
    }).ok, false);
});

test('admin source: role select preserves super_admin, validate guards demotion', () => {
    const admin = read('src/features/admin.js');
    assert.match(admin, /<option value="super_admin" \$\{currentRole === 'super_admin' \? 'selected' : ''\}>Super Admin<\/option>/);
    assert.match(admin, /const currentRole = normalizeRole\(u\.role\);/);
    assert.match(admin, /validRoles = \['user', 'manager', 'center_manager', 'admin', 'super_admin', 'owner'\]/);
    assert.match(admin, /countsAsAdmin = \(role, approved, disabled\) => isAdminRole\(role\)/);
    assert.match(admin, /targetRole === 'super_admin' && actor !== 'super_admin'/);
    // Trash tombstones carry the real uid (impersonation-safe).
    const tx = read('src/features/transactions.js');
    assert.match(tx, /permanentlyDeletedByUid: AppState\.realUser\?\.uid/);
    assert.match(admin, /permanentlyDeletedByUid: actor\.uid/);
    // Rollover claim binds the real uid too.
    assert.match(read('src/features/desk.js'),
        /const claimUid = AppState\.realUser\?\.uid \|\| AppState\.currentUser\?\.uid/);
});

test('sheet secret: manager-only resolve, private wins, legacy fallback, save plan', () => {
    assert.deepEqual(SHEET_PRIVATE_PATH, ['global_private', 'eod']);
    const legacy = { eodSheetEndpointUrl: 'https://script.google.com/a', eodSheetSecret: 'legacy-secret-123456' };
    const priv = { eodSheetEndpointUrl: 'https://script.google.com/b', eodSheetSecret: 'private-secret-12345' };
    // Agent never loads either copy.
    assert.deepEqual(resolveSheetEndpoint({ role: 'user', privateData: priv, legacyData: legacy }),
        { url: '', secret: '' });
    assert.deepEqual(resolveSheetEndpoint({ role: 'Floor Agent', privateData: priv }),
        { url: '', secret: '' });
    // Manager+: private wins; cleared private doc wins over legacy.
    assert.equal(resolveSheetEndpoint({ role: 'manager', privateData: priv, legacyData: legacy }).secret,
        'private-secret-12345');
    assert.deepEqual(resolveSheetEndpoint({
        role: 'Super Admin',
        privateData: { eodSheetEndpointUrl: '', eodSheetSecret: '' },
        legacyData: legacy
    }), { url: '', secret: '' });
    // Private absent/unreadable (pre-rules rollout): legacy fallback.
    assert.equal(resolveSheetEndpoint({ role: 'owner', privateData: null, legacyData: legacy }).secret,
        'legacy-secret-123456');

    // Save plan: blank keeps loaded pair, migrates + deletes legacy.
    const migrate = sheetEndpointSavePlan({
        currentUrl: legacy.eodSheetEndpointUrl, currentSecret: legacy.eodSheetSecret
    });
    assert.equal(migrate.deleteLegacy, true);
    assert.equal(migrate.privateWrite.eodSheetSecret, 'legacy-secret-123456');
    // Unknown current (impersonating / load failed): never wipe.
    assert.equal(sheetEndpointSavePlan({}).privateWrite, null);
    const partial = sheetEndpointSavePlan({ urlValue: 'https://script.google.com/c' });
    assert.deepEqual(partial.privateWrite, { eodSheetEndpointUrl: 'https://script.google.com/c' });
    assert.equal(partial.deleteLegacy, false);
    const clear = sheetEndpointSavePlan({ clear: true, currentSecret: 'x'.repeat(20) });
    assert.deepEqual(clear.privateWrite, { eodSheetEndpointUrl: '', eodSheetSecret: '' });
    assert.equal(clear.deleteLegacy, true);

    // Wiring contracts.
    const appInit = read('src/core/app-init.js');
    assert.match(appInit, /isManagerRole\(AppState\.currentUserRole\)/);
    assert.match(appInit, /doc\(db, \.\.\.SHEET_PRIVATE_PATH\)/);
    assert.doesNotMatch(appInit, /AppState\.eodSheetSecret = typeof gData/);
    const admin = read('src/features/admin.js');
    assert.match(admin, /doc\(db, \.\.\.SHEET_PRIVATE_PATH\)/);
    assert.match(admin, /settingsWrite\.eodSheetSecret = deleteField\(\)/);
});

test('snapshot: agg slices to 500 with honest total; touched cap wired', () => {
    const rows = Array.from({ length: 620 }, (_, i) => ({
        agent: 'A', item: `Item ${i}`, status: 'matched',
        reportQty: 1, reportAmount: 10, appQty: 1, appAmount: 10
    }));
    const snap = buildSnapshot({
        dateStr: '30/12/2026', match: { rows },
        actor: { uid: 'u', name: 'Rafi', role: 'Super Admin' },
        at: '2026-12-31T10:00:00.000Z'
    });
    assert.equal(snap.agg.length, SNAPSHOT_AGG_MAX);
    assert.equal(snap.aggTotal, 620);
    assert.equal(snap.by.role, 'super_admin');
    const store = read('src/features/eod/modify-store.js');
    assert.match(store, /touched\.size >= SNAPSHOT_TOUCHED_MAX/);
    const rules = read('firestore.rules');
    assert.match(rules, /request\.resource\.data\.touched\.size\(\) <= 1000/);
});

test('rules + workflow contracts: private doc, system_status create, handover, month actor', () => {
    const rules = read('firestore.rules');
    assert.match(rules, /match \/global_private\/\{docId\}/);
    assert.match(rules, /allow read: if docId == 'eod' && isManagerOrHigher\(\)/);
    assert.match(rules, /allow create, update: if docId == 'eod' && isAdmin\(\)/);
    assert.match(rules, /function normRole\(r\)/);
    assert.match(rules, /allow create: if isApproved\(\) && \(/);
    assert.match(rules, /docId == 'system_status'\s*\n\s*&& request\.resource\.data\.keys\(\)\.hasOnly/);
    assert.match(rules, /oldStatus in \['', 'declared'\]/);
    assert.match(rules, /d\.get\('approvedByUid', ''\) == uid\(\)/);
    assert.match(rules, /normRole\(d\.get\(field, \{\}\)\.get\('role', ''\)\) == myRole\(\)/);
});

// TODO(workflow-scope): the firestore-rules.yml hunk from fe75d75 is
// held on local branch fix/super-admin-rules-secret because the push
// token lacks the `workflow` scope. Land that hunk, then remove skip.
test('rules deploy workflow contract (held pending workflow scope)', {
    skip: 'workflow hunk held pending GitHub workflow scope; do not run manual rules workflow'
}, () => {
    const wf = read('.github/workflows/firestore-rules.yml');
    assert.match(wf, /setup-java@v4/);
    assert.match(wf, /npm run test:rules/);
    assert.match(wf, /\.\/node_modules\/\.bin\/firebase deploy/);
    assert.match(wf, /--only firestore:rules/);
    assert.doesNotMatch(wf, /firebase-tools@latest/);
    assert.doesNotMatch(wf, /firestore:rules,storage/);
});

test('EodSubmit.gs: stock + month roles accept super_admin variants, reject agents', () => {
    const context = vm.createContext({ console });
    vm.runInContext(read('apps-script/EodSubmit.gs'), context);
    for (const role of VARIANTS) {
        assert.equal(context.eodStockRole_({ actor: { role } }), 'super_admin', role);
        assert.equal(context.eodMonthRoleOk_(role), true, role);
    }
    assert.equal(context.eodStockRole_({ role: 'Floor Manager' }), 'manager');
    assert.equal(context.EOD_STOCK_ROLES[context.eodStockRole_({ role: 'Super Admin' })], 1);
    assert.equal(context.EOD_STOCK_ROLES[context.eodStockRole_({ role: 'user' })], undefined);
    assert.equal(context.eodMonthRoleOk_('user'), false);
});
