// tests/user-management.test.mjs
// 2026-12-19 "User management perfect banao": delete guards, nickname
// validation (drives Floor/transfer drawer names), pending-first sorting,
// filter counts, honest activity line. Pure helpers in
// src/utils/user-management.js; render contract checked against admin.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const {
    validateUserDelete, validateNickname, sortUsersForManagement,
    countUsersByFilter, userStatus, userActivityLine, roleLabel, findDuplicateGroups, duplicateUids, normalizeIdentity
} = await import('../src/utils/user-management.js');

const staff = [
    { id: 'admin1', role: 'admin', approved: true, nickname: 'Boss' },
    { id: 'admin2', role: 'admin', approved: true, nickname: 'Second' },
    { id: 'owner1', role: 'owner', approved: true, nickname: 'Owner' },
    { id: 'agent1', role: 'user', approved: true, nickname: 'Rahim' },
    { id: 'pending1', role: 'user', approved: false, displayName: 'New Guy' },
    { id: 'disabled1', role: 'user', approved: true, disabled: true, nickname: 'Gone' }
];

test('Suite: user delete guards', async (t) => {
    await t.test('center admin can delete agent, pending, disabled and owner', () => {
        for (const targetUid of ['agent1', 'pending1', 'disabled1', 'owner1']) {
            assert.equal(validateUserDelete({
                actorUid: 'admin1', actorRole: 'admin', targetUid, users: staff
            }).ok, true, targetUid);
        }
    });

    await t.test('cannot delete self', () => {
        const v = validateUserDelete({ actorUid: 'admin1', actorRole: 'admin', targetUid: 'admin1', users: staff });
        assert.equal(v.ok, false);
        assert.match(v.reason, /cannot delete yourself/i);
    });

    await t.test('cannot delete last approved Center Admin', () => {
        const only = staff.filter(u => u.id !== 'admin2');
        const v = validateUserDelete({ actorUid: 'admin2', actorRole: 'admin', targetUid: 'admin1', users: only });
        assert.equal(v.ok, false);
        assert.match(v.reason, /last Center Admin/);
        // With a second approved admin it is allowed.
        assert.equal(validateUserDelete({
            actorUid: 'admin2', actorRole: 'admin', targetUid: 'admin1', users: staff
        }).ok, true);
        // A disabled second admin does not count as cover.
        const disabledSecond = staff.map(u => u.id === 'admin2' ? { ...u, disabled: true } : u);
        assert.equal(validateUserDelete({
            actorUid: 'admin2', actorRole: 'admin', targetUid: 'admin1', users: disabledSecond
        }).ok, false);
    });

    await t.test('only Center Admin deletes (owner is observer, old rule)', () => {
        for (const actorRole of ['owner', 'manager', 'center_manager', 'user']) {
            assert.equal(validateUserDelete({
                actorUid: 'x', actorRole, targetUid: 'agent1', users: staff
            }).ok, false, actorRole);
        }
    });

    await t.test('unknown target is refused', () => {
        assert.equal(validateUserDelete({
            actorUid: 'admin1', actorRole: 'admin', targetUid: 'ghost', users: staff
        }).ok, false);
    });
});

test('Suite: nickname validation', async (t) => {
    await t.test('trims and collapses spaces', () => {
        const v = validateNickname('  Rahim   Uddin ', { uid: 'agent1', users: staff, currentNickname: 'Rahim' });
        assert.equal(v.ok, true);
        assert.equal(v.nickname, 'Rahim Uddin');
    });

    await t.test('whitespace-only is rejected, empty clears', () => {
        assert.equal(validateNickname('   ', { uid: 'agent1', users: staff }).ok, false);
        const cleared = validateNickname('', { uid: 'agent1', users: staff });
        assert.equal(cleared.ok, true);
        assert.equal(cleared.nickname, '');
    });

    await t.test('duplicate nickname of another staff is rejected (drawer confusion)', () => {
        const v = validateNickname('rahim', { uid: 'pending1', users: staff, currentNickname: '' });
        assert.equal(v.ok, false);
        assert.match(v.reason, /already used/);
        // Keeping your own nickname is fine.
        assert.equal(validateNickname('Rahim', { uid: 'agent1', users: staff, currentNickname: 'Rahim' }).ok, true);
    });

    await t.test('caps at 60 chars', () => {
        assert.equal(validateNickname('x'.repeat(90), { uid: 'a', users: [] }).nickname.length, 60);
    });
});

test('Suite: sorting, status, counts', async (t) => {
    await t.test('pending first, approved next, disabled last, A-Z inside', () => {
        const sorted = sortUsersForManagement([
            { id: '1', nickname: 'Zara', approved: true },
            { id: '2', nickname: 'Abul', approved: false },
            { id: '3', nickname: 'Mina', approved: true, disabled: true },
            { id: '4', nickname: 'Babul', approved: true },
            { id: '5', displayName: 'Yusuf', approved: false }
        ]);
        assert.deepEqual(sorted.map(u => u.id), ['2', '5', '4', '1', '3']);
    });

    await t.test('status: missing approved is grandfathered approved', () => {
        assert.equal(userStatus({ role: 'user' }), 'approved');
        assert.equal(userStatus({ approved: false }), 'pending');
        assert.equal(userStatus({ approved: true, disabled: true }), 'disabled');
    });

    await t.test('filter counts incl. pending', () => {
        const counts = countUsersByFilter(staff);
        assert.deepEqual(counts, { all: 6, user: 3, managers: 0, admin: 3, pending: 1 });
    });

    await t.test('role labels cover all roles', () => {
        assert.equal(roleLabel('user'), 'Floor Agent');
        assert.equal(roleLabel('admin'), 'Center Admin');
        assert.equal(roleLabel('owner'), 'System Owner (Observer)');
    });
});

test('Suite: honest activity line', async (t) => {
    await t.test('assigned desk today', () => {
        assert.equal(
            userActivityLine({ assignedDeskId: 'personal_agent1', assignedDate: '19/12/2026' }, '19/12/2026'),
            'Desk: Personal Drawer · today');
        assert.equal(
            userActivityLine({ assignedDeskId: 'desk_2', assignedDate: '18/12/2026' }, '19/12/2026'),
            'Desk: DESK 2 · 18/12/2026');
    });

    await t.test('falls back to profile updatedAt, else empty (never invented)', () => {
        const line = userActivityLine({ updatedAt: { seconds: 1766000000 } }, '19/12/2026');
        assert.match(line, /^Profile updated: \d{2}\/\d{2}\/\d{4}$/);
        assert.equal(userActivityLine({}, '19/12/2026'), '');
        assert.equal(userActivityLine(null), '');
    });
});

test('Suite: user management render contract', async (t) => {
    const admin = fs.readFileSync(new URL('../src/features/admin.js', import.meta.url), 'utf8');
    const css = fs.readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
    const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

    await t.test('delete button, confirm warnings and audit log exist', () => {
        assert.match(admin, /user-delete-btn/);
        assert.match(admin, /export async function deleteUser/);
        assert.match(admin, /Pending Approval/);
        assert.match(admin, /Close Desk First/);
        assert.match(admin, /writeAuditLog\('user_deleted'/);
        assert.match(admin, /deleteDoc\(doc\(db, 'users', targetUid\)\)/);
    });

    await t.test('card shows role/status badges and nickname-missing hint', () => {
        assert.match(admin, /user-role-badge/);
        assert.match(admin, /No nickname/);
        assert.match(admin, /sortUsersForManagement\(cachedUsersForManagement\.filter/);
        assert.match(html, /data-role-filter="pending"/);
    });

    await t.test('44px targets and 16px inputs on user cards', () => {
        assert.match(css, /\.user-delete-btn \{\n    min-height: 44px;/);
        assert.match(css, /\.user-save-btn \{\n    min-height: 44px;/);
        assert.match(admin, /id="nick_\$\{safeUidAttr\}"[^>]*font-size: 16px; min-height: 44px;/);
    });
});

test('duplicate Sumon detection + unique nickname vs displayName', () => {
    const dup = [
        { id: 's1', role: 'user', approved: true, nickname: 'Sumon' },
        { id: 's2', role: 'user', approved: true, displayName: ' sumon ' },
        { id: 'a1', role: 'user', approved: true, nickname: 'Asha' }
    ];
    const groups = findDuplicateGroups(dup);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].label, 'Sumon');
    assert.deepEqual([...duplicateUids(dup)].sort(), ['s1', 's2']);
    assert.equal(normalizeIdentity(' Sumon  Vai '), 'sumon vai');
    assert.equal(validateNickname('SUMON', { uid: 'a1', users: dup }).ok, false);
    assert.equal(validateNickname('Sumon 2', { uid: 's2', users: dup }).ok, true);
});

test('complete audit: cross-name duplicate, phone normalize, approval guard', async () => {
    const { validateApprovalIdentity, normalizePhone } = await import('../src/utils/user-management.js');
    const users = [
        { id: 's1', role: 'user', approved: true, nickname: 'Sumon', linkedPhone: '+8801712345678' },
        { id: 's2', role: 'user', approved: false, displayName: 'Sumon', linkedPhone: '01712345678' },
        { id: 's3', role: 'user', approved: false, displayName: 'New Person' }
    ];
    // nickname vs displayName cross-duplicate + BD phone formats = one group set
    assert.deepEqual([...duplicateUids(users)].sort(), ['s1', 's2']);
    assert.equal(normalizePhone('+8801712345678'), '01712345678');
    assert.equal(normalizePhone('8801712345678'), '01712345678');
    // approving duplicate blocked; unique nickname first unblocks; new person ok
    assert.equal(validateApprovalIdentity(users[1], users).ok, false);
    assert.equal(validateApprovalIdentity({ ...users[1], nickname: 'Sumon 2', displayName: 'Sumon' }, users).ok, true);
    assert.equal(validateApprovalIdentity(users[2], users).ok, true);
    // disabled duplicate does not block re-approval of the kept account
    const disabledDup = users.map(u => u.id === 's1' ? { ...u, disabled: true } : u);
    assert.equal(validateApprovalIdentity(users[1], disabledDup).ok, true);
    const admin = fs.readFileSync(new URL('../src/features/admin.js', import.meta.url), 'utf8');
    assert.match(admin, /dupSet\.has\(uid\)/);
    assert.match(admin, /validateApprovalIdentity\(targetUser/);
    const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
    assert.match(rules, /get\('nickname', ''\) == ''/);
});
