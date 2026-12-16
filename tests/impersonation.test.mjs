// tests/impersonation.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function createMockClassList(initial = []) {
    const set = new Set(initial);
    return {
        add: (...cls) => cls.forEach(c => set.add(c)),
        remove: (...cls) => cls.forEach(c => set.delete(c)),
        toggle: (c, force) => {
            if (force === true) { set.add(c); return true; }
            if (force === false) { set.delete(c); return false; }
            if (set.has(c)) { set.delete(c); return false; }
            set.add(c);
            return true;
        },
        contains: (c) => set.has(c)
    };
}

function createMockElement(id = '', initialClasses = []) {
    const listeners = {};
    return {
        id,
        classList: createMockClassList(initialClasses),
        style: {},
        innerText: '',
        innerHTML: '',
        value: '',
        src: '',
        type: 'text',
        dataset: {},
        scrollTop: 0,
        isConnected: true,
        tagName: 'DIV',
        attributes: {},
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
        addEventListener(evt, fn) {
            listeners[evt] = listeners[evt] || [];
            listeners[evt].push(fn);
        },
        removeEventListener() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        closest: () => null,
        contains: () => false,
        appendChild: () => {},
        remove: () => {}
    };
}

const elementRegistry = new Map();

function setupDomGlobals() {
    elementRegistry.clear();
    Object.defineProperty(globalThis, 'navigator', {
        value: { vibrate: () => false, onLine: true },
        configurable: true
    });
    const lStore = new Map();
    globalThis.localStorage = {
        getItem: (k) => lStore.has(k) ? lStore.get(k) : null,
        setItem: (k, v) => lStore.set(k, String(v)),
        removeItem: (k) => lStore.delete(k)
    };
    const sStore = new Map();
    globalThis.sessionStorage = {
        getItem: (k) => sStore.has(k) ? sStore.get(k) : null,
        setItem: (k, v) => sStore.set(k, String(v)),
        removeItem: (k) => sStore.delete(k)
    };
    globalThis.requestAnimationFrame = (cb) => cb();
    globalThis.window = {
        Amolnama: {},
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    };
    globalThis.document = {
        documentElement: createMockElement('html'),
        body: createMockElement('body'),
        activeElement: null,
        getElementById: (id) => {
            if (!elementRegistry.has(id)) {
                elementRegistry.set(id, createMockElement(id));
            }
            return elementRegistry.get(id);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => {
            const el = createMockElement('');
            el.tagName = tag.toUpperCase();
            return el;
        },
        addEventListener: () => {}
    };
}

setupDomGlobals();

const {
    IMPERSONATION_STORAGE_KEY,
    DEFAULT_AVATAR_SVG,
    canStartImpersonation,
    formatRoleDisplayName,
    buildImpersonatedUserProfile,
    getImpersonationAuditMeta,
    readStoredImpersonationUid,
    writeStoredImpersonationUid,
    clearStoredImpersonationUid,
    renderImpersonationBanner
} = await import('../src/utils/impersonation.js');

const { AppState, resetAppState } = await import('../src/core/state.js');
const { openProfileHub, openLinkPhoneModal, impersonateUser } = await import('../src/features/auth.js');
const { renderUsersList } = await import('../src/features/admin.js');
const { showAuditTrail } = await import('../src/features/transactions.js');

test('canStartImpersonation allows only verified Center Admin targeting another UID', () => {
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: 'adm_1', targetUid: 'usr_2' }), true);
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: 'adm_1', targetUid: 'adm_2' }), true);

    // Self-impersonation blocked
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: 'adm_1', targetUid: 'adm_1' }), false);

    // Non-admin roles strictly rejected
    assert.equal(canStartImpersonation({ realUserRole: 'owner', realUid: 'own_1', targetUid: 'usr_2' }), false); // pre-upgrade rule restored: owner cannot impersonate
    assert.equal(canStartImpersonation({ realUserRole: 'center_manager', realUid: 'cm_1', targetUid: 'usr_2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'manager', realUid: 'mgr_1', targetUid: 'usr_2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'user', realUid: 'usr_1', targetUid: 'usr_2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: '', realUid: 'usr_1', targetUid: 'usr_2' }), false);

    // Missing IDs rejected
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: '', targetUid: 'usr_2' }), false);
    assert.equal(canStartImpersonation({ realUserRole: 'admin', realUid: 'adm_1', targetUid: '  ' }), false);
});

test('buildImpersonatedUserProfile builds clean target user object with fallbacks', () => {
    const p1 = buildImpersonatedUserProfile('uid_rahim', {
        email: 'rahim@example.com',
        displayName: 'Rahim Mia',
        nickname: 'Rahim',
        role: 'center_manager',
        canPerformCashActions: true,
        photoURL: 'https://example.com/rahim.png'
    });
    assert.equal(p1.user.uid, 'uid_rahim');
    assert.equal(p1.user.email, 'rahim@example.com');
    assert.equal(p1.user.displayName, 'Rahim Mia');
    assert.equal(p1.user.photoURL, 'https://example.com/rahim.png');
    assert.deepEqual(p1.user.providerData, []);
    assert.equal(p1.role, 'center_manager');
    assert.equal(p1.nickname, 'Rahim');
    assert.equal(p1.canPerformCashActions, true);

    // Minimal user doc fallback
    const p2 = buildImpersonatedUserProfile('uid_new', {
        email: 'phone_01711112222@amolnama.internal'
    });
    assert.equal(p2.user.uid, 'uid_new');
    assert.equal(p2.user.photoURL, null);
    assert.equal(p2.role, 'user');
    assert.equal(p2.displayName, 'phone_01711112222');
    assert.equal(p2.canPerformCashActions, false);
});

test('formatRoleDisplayName maps all supported role slugs', () => {
    assert.equal(formatRoleDisplayName('admin'), 'Center Admin');
    assert.equal(formatRoleDisplayName('owner'), 'System Owner');
    assert.equal(formatRoleDisplayName('center_manager'), 'Center Manager');
    assert.equal(formatRoleDisplayName('manager'), 'Floor Manager');
    assert.equal(formatRoleDisplayName('user'), 'Floor Agent');
    assert.equal(formatRoleDisplayName('unknown'), 'Floor Agent');
});

test('getImpersonationAuditMeta returns admin metadata only while impersonating', () => {
    assert.equal(getImpersonationAuditMeta({ isImpersonating: false, realUser: { uid: 'adm_1' } }), null);
    assert.equal(getImpersonationAuditMeta({ isImpersonating: true, realUser: null }), null);

    const meta = getImpersonationAuditMeta({
        isImpersonating: true,
        realUser: { uid: 'adm_1', displayName: 'Boss Admin' },
        realUserNickname: 'Chief',
        realUserDisplayName: 'Boss Admin'
    });
    assert.deepEqual(meta, {
        actedByAdminUid: 'adm_1',
        actedByAdminName: 'Chief',
        realUid: 'adm_1',
        realName: 'Chief',
        impersonationStartedAt: null
    });
});

test('sessionStorage impersonation helpers store, read, and clear cleanly', () => {
    setupDomGlobals();
    assert.equal(readStoredImpersonationUid(), null);
    writeStoredImpersonationUid('uid_agent_9');
    assert.equal(JSON.parse(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY)).uid, 'uid_agent_9'); // expiry-stamped storage (audit P1-1)
    assert.equal(readStoredImpersonationUid(), 'uid_agent_9');
    clearStoredImpersonationUid();
    assert.equal(readStoredImpersonationUid(), null);
});

test('renderImpersonationBanner shows target name & role while impersonating and hides when exited', () => {
    setupDomGlobals();
    const banner = document.getElementById('impersonation-banner');
    const text = document.getElementById('impersonation-banner-text');

    const active = renderImpersonationBanner({
        isImpersonating: true,
        currentUser: { uid: 'u2', displayName: 'Karim' },
        userNickname: 'Karim',
        userDisplayName: 'Karim Uddin',
        currentUserRole: 'user'
    });
    assert.equal(active, true);
    assert.equal(banner.style.display, 'flex');
    assert.equal(text.innerText, 'Acting as Karim (Floor Agent)');
    assert.equal(document.body.classList.contains('is-impersonating'), true);

    const inactive = renderImpersonationBanner({
        isImpersonating: false,
        currentUser: { uid: 'adm1', displayName: 'Admin' }
    });
    assert.equal(inactive, false);
    assert.equal(banner.style.display, 'none');
    assert.equal(document.body.classList.contains('is-impersonating'), false);
});

test('openProfileHub shows Return to Admin controls and hides Phone & PIN while impersonating', () => {
    setupDomGlobals();
    resetAppState();

    AppState.realUser = { uid: 'adm_1', displayName: 'Boss' };
    AppState.realUserRole = 'admin';
    AppState.realUserNickname = 'Boss';
    AppState.isImpersonating = true;
    AppState.impersonatingUid = 'usr_7';
    AppState.currentUser = { uid: 'usr_7', email: 'agent@example.com', displayName: 'Sadia', photoURL: null, providerData: [] };
    AppState.userDisplayName = 'Sadia';
    AppState.userNickname = 'Sadia';
    AppState.currentUserRole = 'user';

    openProfileHub();

    const impSection = document.getElementById('hub-impersonation-section');
    const impLabel = document.getElementById('hub-impersonation-label');
    const linkPhoneBtn = document.getElementById('hub-link-phone-btn');
    const adminSection = document.getElementById('hub-admin-section');
    const photo = document.getElementById('hub-user-photo');

    assert.equal(impSection.style.display, 'flex');
    assert.match(impLabel.innerText, /Acting as Sadia/);
    assert.match(impLabel.innerText, /Boss/);
    assert.equal(linkPhoneBtn.style.display, 'none');
    assert.equal(adminSection.style.display, 'none');
    assert.equal(photo.src, DEFAULT_AVATAR_SVG);

    // Calling openLinkPhoneModal directly must be blocked while impersonating
    openLinkPhoneModal();
    assert.equal(document.getElementById('modal-link-phone').classList.contains('active'), false);
    assert.match(document.getElementById('app-alert-title').innerText, /Unavailable While Acting as User/);
});

test('renderUsersList renders Log In As only for verified Center Admins and shows Active Now / Return to Admin during impersonation', () => {
    setupDomGlobals();
    resetAppState();

    const sampleUsers = [
        { id: 'adm_1', email: 'boss@example.com', nickname: 'Boss', role: 'admin' },
        { id: 'usr_2', email: 'raju@example.com', nickname: 'Raju', role: 'user' },
        { id: 'mgr_3', email: 'nina@example.com', nickname: 'Nina', role: 'manager' }
    ];

    // 1. Normal Admin view: sees Log In As on usr_2 & mgr_3, NOT on adm_1
    AppState.realUser = { uid: 'adm_1' };
    AppState.realUserRole = 'admin';
    AppState.currentUser = { uid: 'adm_1' };
    AppState.currentUserRole = 'admin';
    AppState.isImpersonating = false;

    renderUsersList(sampleUsers);
    const htmlAdmin = document.getElementById('nickname-list-container').innerHTML;
    assert.ok(htmlAdmin.includes("Amolnama.impersonateUser('usr_2')"));
    assert.ok(htmlAdmin.includes("Amolnama.impersonateUser('mgr_3')"));
    assert.ok(!htmlAdmin.includes("Amolnama.impersonateUser('adm_1')"));

    // 2. While impersonating usr_2: usr_2 shows Active Now, adm_1 shows Return to Admin, mgr_3 shows Log In As
    AppState.isImpersonating = true;
    AppState.impersonatingUid = 'usr_2';
    AppState.currentUser = { uid: 'usr_2' };
    AppState.currentUserRole = 'user';

    renderUsersList(sampleUsers);
    const htmlImp = document.getElementById('nickname-list-container').innerHTML;
    assert.ok(htmlImp.includes('Active Now'));
    assert.ok(htmlImp.includes('Amolnama.exitImpersonation()'));
    assert.ok(htmlImp.includes("Amolnama.impersonateUser('mgr_3')"));

    // 3. Non-admin role never sees Log In As buttons
    AppState.realUser = { uid: 'usr_2' };
    AppState.realUserRole = 'user';
    AppState.currentUser = { uid: 'usr_2' };
    AppState.currentUserRole = 'user';
    AppState.isImpersonating = false;

    renderUsersList(sampleUsers);
    const htmlUser = document.getElementById('nickname-list-container').innerHTML;
    assert.ok(!htmlUser.includes('impersonateUser'));
});

test('impersonateUser rejects non-admin callers with Access Denied alert', async () => {
    setupDomGlobals();
    resetAppState();

    AppState.realUser = { uid: 'usr_1' };
    AppState.realUserRole = 'user';
    AppState.currentUser = { uid: 'usr_1' };
    AppState.currentUserRole = 'user';

    const ok = await impersonateUser('usr_2');
    assert.equal(ok, false);
    assert.equal(AppState.isImpersonating, false);
    assert.equal(readStoredImpersonationUid(), null);
    assert.match(document.getElementById('app-alert-title').innerText, /Access Denied/);
});

test('showAuditTrail displays Logged by Admin when actedByAdminName is recorded', () => {
    setupDomGlobals();
    resetAppState();

    AppState.transactions = [{
        id: 777123,
        receiptNo: 'RCP-777',
        agentName: 'Raju',
        time: '14:25',
        actedByAdminUid: 'adm_1',
        actedByAdminName: 'Boss Admin'
    }];

    showAuditTrail(777123);
    const alertMsg = document.getElementById('app-alert-message').innerText;
    assert.match(alertMsg, /Created by: Raju at 14:25/);
    assert.match(alertMsg, /Logged by Admin: Boss Admin/);
});

test('index.html contains impersonation banner, Profile Hub switch/return card, and Phone & PIN button ID', () => {
    const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
    assert.ok(html.includes('id="impersonation-banner"'));
    assert.ok(html.includes('id="impersonation-banner-text"'));
    assert.ok(html.includes('Amolnama.exitImpersonation()'));
    assert.ok(html.includes('id="hub-impersonation-section"'));
    assert.ok(html.includes('id="hub-impersonation-label"'));
    assert.ok(html.includes('id="hub-link-phone-btn"'));
});
