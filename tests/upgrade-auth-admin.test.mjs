// tests/upgrade-auth-admin.test.mjs
// Chunk C pure-logic tests: approval gate, impersonation expiry, PIN
// strength/lockout, hierarchy protection, offline-queue partition.
import test from 'node:test';
import assert from 'node:assert/strict';

// Minimal DOM/storage globals so auth.js/admin.js module top-levels load.
function mockClassList() {
    const set = new Set();
    return {
        add: (...c) => c.forEach(x => set.add(x)),
        remove: (...c) => c.forEach(x => set.delete(x)),
        toggle: (c, force) => { if (force) set.add(c); else set.delete(c); return Boolean(force); },
        contains: (c) => set.has(c)
    };
}
function mockElement(id = '') {
    return {
        id, classList: mockClassList(), style: {}, innerText: '', innerHTML: '',
        value: '', src: '', type: 'text', dataset: {}, scrollTop: 0, attributes: {},
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        addEventListener() {}, removeEventListener() {},
        querySelector: () => null, querySelectorAll: () => [],
        closest: () => null, contains: () => false,
        appendChild() {}, remove() {}
    };
}
const registry = new Map();
Object.defineProperty(globalThis, 'navigator', {
    value: { vibrate: () => false, onLine: true }, configurable: true
});
const lStore = new Map();
globalThis.localStorage = {
    getItem: k => lStore.has(k) ? lStore.get(k) : null,
    setItem: (k, v) => lStore.set(k, String(v)),
    removeItem: k => lStore.delete(k),
    key: i => [...lStore.keys()][i] ?? null,
    get length() { return lStore.size; }
};
const sStore = new Map();
globalThis.sessionStorage = {
    getItem: k => sStore.has(k) ? sStore.get(k) : null,
    setItem: (k, v) => sStore.set(k, String(v)),
    removeItem: k => sStore.delete(k),
    key: i => [...sStore.keys()][i] ?? null,
    get length() { return sStore.size; }
};
globalThis.requestAnimationFrame = cb => cb();
globalThis.window = {
    Amolnama: {}, addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    location: { reload() {} }
};
globalThis.document = {
    documentElement: mockElement('html'),
    body: mockElement('body'),
    activeElement: null,
    hidden: false,
    getElementById: id => {
        if (!registry.has(id)) registry.set(id, mockElement(id));
        return registry.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: tag => { const el = mockElement(''); el.tagName = tag.toUpperCase(); return el; },
    addEventListener() {}
};

const {
    IMPERSONATION_STORAGE_KEY, IMPERSONATION_TTL_MS,
    canStartImpersonation, parseStoredImpersonation, isImpersonationExpired,
    readStoredImpersonation, writeStoredImpersonationUid, clearStoredImpersonationUid,
    requireRealRole, getImpersonationAuditMeta
} = await import('../src/utils/impersonation.js');
const { isApprovedUser } = await import('../src/utils/helpers.js');
const { isWeakPin, registerPinFailure, isPinLockedOut, partitionOfflineQueue, normalizePhoneNumber, PIN_MAX_FAILED_ATTEMPTS, PIN_LOCKOUT_MS } = await import('../src/features/auth.js');
const { validateUserConfigChange } = await import('../src/features/admin.js');

test('approval gate grandfathers missing approved field, blocks false/disabled', () => {
    assert.equal(isApprovedUser({ role: 'user' }), true);            // existing staff
    assert.equal(isApprovedUser({ approved: true }), true);
    assert.equal(isApprovedUser({ approved: false }), false);        // new signup
    assert.equal(isApprovedUser({ approved: true, disabled: true }), false);
    assert.equal(isApprovedUser({ disabled: true }), false);
});

test('impersonation allowed for Center Admin only, never self (old rule)', () => {
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: 'a1', targetUid: 'u2' }), true);
    assert.equal(canStartImpersonation({ realUserRole: 'owner', realUid: 'o1', targetUid: 'u2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'owner', realUid: 'o1', targetUid: 'o1' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'center_manager', realUid: 'c1', targetUid: 'u2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'user', realUid: 'u1', targetUid: 'u2' }), false);
});

test('impersonation expiry: 30 minute window, future timestamps rejected', () => {
    const now = 1_700_000_000_000;
    assert.equal(isImpersonationExpired(now - IMPERSONATION_TTL_MS + 1000, now), false);
    assert.equal(isImpersonationExpired(now - IMPERSONATION_TTL_MS, now), true);
    assert.equal(isImpersonationExpired(now + 60 * 60 * 1000, now), true);
    assert.equal(isImpersonationExpired(null, now), true);
    assert.equal(isImpersonationExpired('junk', now), true);
});

test('stored impersonation: JSON round-trip, legacy grace rewrite, expired cleared', () => {
    sStore.clear();
    const now = Date.now();
    writeStoredImpersonationUid('usr_9', now - 5 * 60 * 1000);
    const parsed = JSON.parse(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY));
    assert.equal(parsed.uid, 'usr_9');
    assert.equal(parsed.startedAt, now - 5 * 60 * 1000);
    assert.deepEqual(readStoredImpersonation(now), { uid: 'usr_9', startedAt: now - 5 * 60 * 1000 });

    // Legacy plain-uid record: treated as starting now once, rewritten as JSON.
    sessionStorage.setItem(IMPERSONATION_STORAGE_KEY, 'legacy_uid');
    const legacy = readStoredImpersonation(now);
    assert.equal(legacy.uid, 'legacy_uid');
    assert.equal(legacy.startedAt, now);
    assert.equal(JSON.parse(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY)).uid, 'legacy_uid');

    // Expired record is cleared and not resumed.
    writeStoredImpersonationUid('old_uid', now - IMPERSONATION_TTL_MS - 1000);
    assert.equal(readStoredImpersonation(now), null);
    assert.equal(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY), null);

    assert.equal(parseStoredImpersonation('{bad json', now), null);
    assert.equal(parseStoredImpersonation('', now), null);
    clearStoredImpersonationUid();
});

test('requireRealRole uses the real role, not the impersonated role', () => {
    const adminActingAsAgent = {
        realUser: { uid: 'a1' }, realUserRole: 'admin',
        currentUser: { uid: 'u2' }, currentUserRole: 'user', isImpersonating: true
    };
    assert.equal(requireRealRole(adminActingAsAgent, ['admin', 'owner']), true);

    const agentActingAsAdmin = {
        realUser: { uid: 'u2' }, realUserRole: 'user',
        currentUser: { uid: 'a1' }, currentUserRole: 'admin', isImpersonating: true
    };
    assert.equal(requireRealRole(agentActingAsAdmin, ['admin', 'owner']), false);

    const unapprovedAdmin = { ...adminActingAsAgent, realUserApproved: false };
    assert.equal(requireRealRole(unapprovedAdmin, ['admin', 'owner']), false);
    assert.equal(requireRealRole(null, ['admin']), false);
});

test('impersonation audit meta carries real uid/name and start time', () => {
    const meta = getImpersonationAuditMeta({
        isImpersonating: true,
        realUser: { uid: 'a1', displayName: 'Boss' },
        realUserNickname: 'Chief',
        impersonationStartedAt: 123456
    });
    assert.equal(meta.actedByAdminUid, 'a1');
    assert.equal(meta.realUid, 'a1');
    assert.equal(meta.realName, 'Chief');
    assert.equal(meta.impersonationStartedAt, 123456);
    assert.equal(getImpersonationAuditMeta({ isImpersonating: false, realUser: { uid: 'a1' } }), null);
});

test('weak PINs are rejected, reasonable PINs pass', () => {
    for (const weak of ['123456', '654321', '000000', '111111', '123123', '121212', '012345', '987654', '12345678', '112233']) {
        assert.equal(isWeakPin(weak), true, weak);
    }
    assert.equal(isWeakPin('482916'), false);
    assert.equal(isWeakPin('73920184'), false);
    assert.equal(isWeakPin('12345'), true);        // too short
    assert.equal(isWeakPin('abcdef'), true);       // not digits
    // Phone suffix
    assert.equal(isWeakPin('112233', '01711112233'), true);
    assert.equal(isWeakPin('482916', '01748291600'), false);
    assert.equal(isWeakPin('291600', '01748291600'), true); // ends with PIN
});

test('phone normalization handles +880 / 880 / bare forms', () => {
    assert.equal(normalizePhoneNumber('+8801712345678'), '01712345678');
    assert.equal(normalizePhoneNumber('8801712345678'), '01712345678');
    assert.equal(normalizePhoneNumber('01712-345 678'), '01712345678');
    assert.equal(normalizePhoneNumber('1712345678'), '01712345678');
});

test('PIN lockout after 5 failures for 5 minutes, stale failures decay', () => {
    const now = 1_700_000_000_000;
    let state = { count: 0, lockedUntil: 0, lastFailAt: 0 };
    for (let i = 0; i < PIN_MAX_FAILED_ATTEMPTS - 1; i++) {
        state = registerPinFailure(state, now + i * 1000);
        assert.equal(isPinLockedOut(state, now + i * 1000), false);
    }
    state = registerPinFailure(state, now + 5000);
    assert.equal(isPinLockedOut(state, now + 5000), true);
    assert.equal(state.lockedUntil, now + 5000 + PIN_LOCKOUT_MS);
    assert.equal(isPinLockedOut(state, now + 5000 + PIN_LOCKOUT_MS + 1), false);
    // A failure long after the window restarts the count.
    const decayed = registerPinFailure({ count: 4, lockedUntil: 0, lastFailAt: now }, now + PIN_LOCKOUT_MS + 1000);
    assert.equal(decayed.count, 1);
});

test('offline queue partition separates own entries from other users', () => {
    const queue = [
        { id: 1, agentId: 'me' },
        { id: 2, agentId: 'other' },
        { id: 3, agentId: 'target', actedByAdminUid: 'me' },
        { id: 'sess1', data: { openedByUid: 'me' } },
        { id: 'sess2', data: { openedByUid: 'other' } },
        null
    ];
    const { own, others } = partitionOfflineQueue(queue, 'me');
    assert.deepEqual(own.map(e => e.id), [1, 3, 'sess1']);
    assert.equal(others.length, 3);
    assert.deepEqual(partitionOfflineQueue(null, 'me'), { own: [], others: [] });
});

test('hierarchy (old rule): Center Admin manages all roles incl. owner; owner cannot; self/last-admin safety kept', () => {
    const users = [
        { id: 'adm1', role: 'admin' },
        { id: 'own1', role: 'owner' },
        { id: 'usr1', role: 'user' }
    ];
    const base = { users, newApproved: true, newDisabled: false, targetCurrentlyApproved: true };

    // Admin can create an owner (pre-upgrade rule)
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'usr1', targetCurrentRole: 'user', newRole: 'owner' }).ok, true);
    // Owner cannot manage users at all (observer)
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'own1', actorRole: 'owner', targetUid: 'usr1', targetCurrentRole: 'user', newRole: 'owner' }).ok, false);
    // Admin can demote/disable the owner (pre-upgrade rule)
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'own1', targetCurrentRole: 'owner', newRole: 'user' }).ok, true);
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'own1', targetCurrentRole: 'owner', newRole: 'owner', newDisabled: true }).ok, true);
    // Self-demotion below admin blocked; self-disable blocked
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'adm1', targetCurrentRole: 'admin', newRole: 'manager' }).ok, false);
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'adm1', targetCurrentRole: 'admin', newRole: 'admin', newDisabled: true }).ok, false);
    // Normal promotion by admin fine
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'adm1', actorRole: 'admin', targetUid: 'usr1', targetCurrentRole: 'user', newRole: 'manager' }).ok, true);
    // Non-admin actor rejected
    assert.equal(validateUserConfigChange({ ...base, actorUid: 'usr1', actorRole: 'user', targetUid: 'usr1', targetCurrentRole: 'user', newRole: 'admin' }).ok, false);

    // Last approved admin/owner cannot be demoted (kept safety)
    const solo = [{ id: 'adm1', role: 'admin' }, { id: 'usr1', role: 'user' }];
    assert.equal(validateUserConfigChange({ ...base, users: solo, actorUid: 'adm1', actorRole: 'admin', targetUid: 'adm1', targetCurrentRole: 'admin', newRole: 'owner' }).ok, false); // sole admin -> owner locks user management (owner observer)
    const solo2 = [{ id: 'adm1', role: 'admin' }, { id: 'adm2', role: 'admin' }];
    assert.equal(validateUserConfigChange({ ...base, users: solo2, actorUid: 'adm1', actorRole: 'admin', targetUid: 'adm2', targetCurrentRole: 'admin', newRole: 'user' }).ok, true); // adm1 remains
    const soloAdmin = [{ id: 'adm1', role: 'admin' }, { id: 'adm2', role: 'admin', approved: false }];
    assert.equal(validateUserConfigChange({ ...base, users: soloAdmin, actorUid: 'adm1', actorRole: 'admin', targetUid: 'adm2', targetCurrentRole: 'admin', newRole: 'user', targetCurrentlyApproved: false }).ok, true);
});
