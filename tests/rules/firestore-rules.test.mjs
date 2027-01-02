// Firestore rules emulator tests (audit P1-16, Round 2).
// Run: npm run test:rules  (firebase emulators:exec --only firestore)
// NOTE (Round 2): these tests could not be executed in the Muse VM —
// the emulator starts (Temurin JRE 21/25, firebase-tools 14/15, emulator
// 1.19.8/1.22.0) but every emulator REST call fails with
// "http2 exception"/UNAVAILABLE and the SDK Write stream gets
// RST_STREAM protocol errors, i.e. this sandbox breaks emulator gRPC.
// They are wired into CI (setup-java 21) where they must pass before
// deploy; treat them as unverified until that first CI run.
// Covers approval gate, ownership, forged fields (P0-2 attack list),
// XSS-qty type rejection, transfer_in gating, handover claim,
// legacy-doc updates, stockGuard session field, and the pre-upgrade
// role/permission rules restored 2026-12-16 (agent cash actions and
// main-stock moves, recycle delete Admin/Owner only, user management
// Center Admin only incl. minting/changing Owner, trash restore by
// all approved staff, historical txs not role-locked).
import test, { before, after, beforeEach } from 'node:test';
import {
    initializeTestEnvironment,
    assertSucceeds,
    assertFails
} from '@firebase/rules-unit-testing';
import {
    doc, setDoc, updateDoc, getDoc, deleteDoc, collection, getDocs
} from 'firebase/firestore';

let testEnv;

const USERS = {
    owner: { role: 'owner', approved: true, email: 'owner@shop.test', displayName: 'Owner' },
    admin: { role: 'admin', approved: true, email: 'admin@shop.test', displayName: 'Admin' },
    superAdmin: { role: 'super_admin', approved: true, email: 'root@shop.test', displayName: 'Root' },
    superAdminLabel: { role: 'Super Admin', approved: true, email: 'root2@shop.test', displayName: 'Root Two' },
    manager: { role: 'manager', approved: true, canPerformCashActions: false, email: 'mgr@shop.test', displayName: 'Manager' },
    cashManager: { role: 'manager', approved: true, canPerformCashActions: true, email: 'cashmgr@shop.test', displayName: 'Cash Manager' },
    centerManager: { role: 'center_manager', approved: true, email: 'cm@shop.test', displayName: 'Center Manager' },
    agent: { role: 'user', approved: true, canPerformCashActions: false, email: 'agent@shop.test', displayName: 'Agent' },
    cashAgent: { role: 'user', approved: true, canPerformCashActions: true, email: 'cash@shop.test', displayName: 'Cash Agent' },
    legacy: { role: 'user', email: 'legacy@shop.test', displayName: 'Legacy Staff' }, // no approved field
    pending: { role: 'user', approved: false, email: 'new@shop.test', displayName: 'New Signup' },
    disabled: { role: 'user', approved: true, disabled: true, email: 'gone@shop.test', displayName: 'Fired' }
};

function db(uid) {
    return uid
        ? testEnv.authenticatedContext(uid).firestore()
        : testEnv.unauthenticatedContext().firestore();
}

function validTx(overrides = {}) {
    return {
        id: 1765000000000,
        clientTxId: 'uuid-1',
        docId: 'tx_uuid-1',
        receiptNo: 'AB12',
        type: 'Item',
        name: 'GP SIM',
        trackAs: 'GP SIM',
        cat: 'sim',
        amount: 50,
        qty: 1,
        payment: 'Cash',
        cashAmt: 50,
        mfsAmt: 0,
        isDeleted: false,
        time: '10:00',
        dateStr: '16/12/2026',
        deskId: 'desk_1',
        sessionId: 'sess_desk_1_16_12_2026',
        agentId: 'agent',
        agentName: 'Agent',
        ...overrides
    };
}

before(async () => {
    testEnv = await initializeTestEnvironment({
        projectId: 'amolnama-rules-test',
        firestore: {
            // Rules are loaded by the emulator itself (firebase.json /
            // --rules flag). Passing rules here would PUT them again,
            // which this emulator build rejects with UNAVAILABLE.
            host: '127.0.0.1',
            port: 8080
        }
    });
});

after(async () => {
    await testEnv.cleanup();
});

beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const adminDb = ctx.firestore();
        for (const [uid, data] of Object.entries(USERS)) {
            await setDoc(doc(adminDb, 'users', uid), data);
        }
        await setDoc(doc(adminDb, 'sessions', 'sess_desk_1_16_12_2026'), {
            deskId: 'desk_1', dateStr: '16/12/2026', status: 'open',
            openedBy: 'Agent', openedByUid: 'agent',
            openingBalances: { cash: 500, inventory: { 'GP SIM': 10 } }
        });
        await setDoc(doc(adminDb, 'desks', 'desk_1'), {
            name: 'Desk 1', status: 'open', currentSessionId: 'sess_desk_1_16_12_2026'
        });
        await setDoc(doc(adminDb, 'global', 'system_status'), {
            lastRolloverDate: '15/12/2026'
        });
        await setDoc(doc(adminDb, 'transactions', 'tx_existing'), validTx({
            clientTxId: 'existing', docId: 'tx_existing'
        }));
    });
});

// ---------- Approval gate (P0-1) ----------

test('pending user cannot read shop data', async () => {
    await assertFails(getDocs(collection(db('pending'), 'transactions')));
    await assertFails(getDoc(doc(db('pending'), 'desks', 'desk_1')));
    await assertFails(getDoc(doc(db('pending'), 'sessions', 'sess_desk_1_16_12_2026')));
});

test('pending user can read own profile (pending screen)', async () => {
    await assertSucceeds(getDoc(doc(db('pending'), 'users', 'pending')));
});

test('disabled user cannot read shop data', async () => {
    await assertFails(getDocs(collection(db('disabled'), 'transactions')));
});

test('legacy user without approved field is grandfathered', async () => {
    await assertSucceeds(getDocs(collection(db('legacy'), 'transactions')));
    await assertSucceeds(setDoc(doc(db('legacy'), 'transactions', 'tx_legacy'),
        validTx({ agentId: 'legacy', clientTxId: 'legacy', docId: 'tx_legacy' })));
});

test('new signup can only provision self as pending user', async () => {
    await assertSucceeds(setDoc(doc(db('stranger'), 'users', 'stranger'), {
        role: 'user', approved: false, email: 's@x.test', displayName: 'Stranger'
    }));
    await assertFails(setDoc(doc(db('stranger2'), 'users', 'stranger2'), {
        role: 'admin', approved: true, email: 's2@x.test', displayName: 'Stranger2'
    }));
    await assertFails(setDoc(doc(db('stranger3'), 'users', 'someone-else'), {
        role: 'user', approved: false, email: 's3@x.test', displayName: 'Stranger3'
    }));
});

test('pending user cannot self-approve', async () => {
    await assertFails(updateDoc(doc(db('pending'), 'users', 'pending'), { approved: true }));
    await assertFails(updateDoc(doc(db('pending'), 'users', 'pending'), { role: 'admin' }));
});

test('admin can approve pending user; agent cannot', async () => {
    await assertFails(updateDoc(doc(db('agent'), 'users', 'pending'), { approved: true }));
    await assertSucceeds(updateDoc(doc(db('admin'), 'users', 'pending'), { approved: true }));
});

test('unauthenticated cannot read anything', async () => {
    await assertFails(getDocs(collection(db(null), 'transactions')));
    await assertFails(getDoc(doc(db(null), 'users', 'agent')));
});

// ---------- Transaction create validation (P0-2/P0-3) ----------

test('agent can create own valid sale', async () => {
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_uuid-1'), validTx()));
});

test('forged agentId is rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_forge'),
        validTx({ agentId: 'manager', clientTxId: 'forge', docId: 'tx_forge' })));
});

test('XSS payload in qty (string) is rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_xss'),
        validTx({ qty: '<img src=x onerror=alert(1)>', clientTxId: 'xss', docId: 'tx_xss' })));
});

test('string amount, negative amount, huge amount rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_a'),
        validTx({ amount: '50', clientTxId: 'a', docId: 'tx_a' })));
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_b'),
        validTx({ amount: -50, cashAmt: -50, clientTxId: 'b', docId: 'tx_b' })));
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_c'),
        validTx({ amount: 10000000, cashAmt: 10000000, clientTxId: 'c', docId: 'tx_c' })));
});

test('split that does not sum to amount is rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_split'),
        validTx({ amount: 100, cashAmt: 10, mfsAmt: 10, payment: 'Split', clientTxId: 'split', docId: 'tx_split' })));
});

test('cash adjustment: old rule - open-desk agent yes, manager needs permission, owner no', async () => {
    const drop = validTx({
        type: 'adjustment', name: 'Manager Drop', trackAs: 'Physical Cash',
        amount: 100, cashAmt: -100, payment: 'Dropped to Manager',
        clientTxId: 'drop', docId: 'tx_drop'
    });
    // Floor agent with an open desk (session matches) can do cash actions.
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_drop'), drop));
    // Floor manager without Allow Cash Actions cannot; with it, can.
    await assertFails(setDoc(doc(db('manager'), 'transactions', 'tx_drop2'),
        { ...drop, agentId: 'manager', clientTxId: 'drop2', docId: 'tx_drop2' }));
    await assertSucceeds(setDoc(doc(db('cashManager'), 'transactions', 'tx_drop2'),
        { ...drop, agentId: 'cashManager', clientTxId: 'drop2', docId: 'tx_drop2' }));
    // Owner is an observer (no desk): no cash actions. Pending: no.
    await assertFails(setDoc(doc(db('owner'), 'transactions', 'tx_drop3'),
        { ...drop, agentId: 'owner', clientTxId: 'drop3', docId: 'tx_drop3' }));
    await assertFails(setDoc(doc(db('pending'), 'transactions', 'tx_drop4'),
        { ...drop, agentId: 'pending', clientTxId: 'drop4', docId: 'tx_drop4' }));
    // Center manager and admin can.
    await assertSucceeds(setDoc(doc(db('centerManager'), 'transactions', 'tx_drop5'),
        { ...drop, agentId: 'centerManager', clientTxId: 'drop5', docId: 'tx_drop5' }));
});

test('main stock receipt/return: old rule - any open-desk staff', async () => {
    // App shape: self transfer_in, no sentByUid.
    const mainStock = validTx({
        type: 'transfer_in', amount: 0, cashAmt: 0, qty: 5,
        payment: 'Received from Main Stock',
        clientTxId: 'main', docId: 'tx_main'
    });
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_main'), mainStock));
    // Forging main stock into someone else's drawer still fails.
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_main2'),
        { ...mainStock, agentId: 'cashAgent', clientTxId: 'main2', docId: 'tx_main2' }));
    await assertFails(setDoc(doc(db('pending'), 'transactions', 'tx_main3'),
        { ...mainStock, agentId: 'pending', clientTxId: 'main3', docId: 'tx_main3' }));
    // Return to main stock by agent (self transfer_out).
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_ret'),
        validTx({
            type: 'transfer_out', amount: 0, cashAmt: 0, qty: 2,
            payment: 'Returned to Main Stock',
            clientTxId: 'ret', docId: 'tx_ret'
        })));
});

test('transfer_in must come from sender or manager', async () => {
    const incoming = validTx({
        type: 'transfer_in', amount: 0, cashAmt: 0, qty: 2,
        payment: 'Received from Desk 2', agentId: 'cashAgent',
        clientTxId: 'tin', docId: 'tx_tin'
    });
    // Agent forging stock into own drawer without sentByUid=self.
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_tin'),
        { ...incoming, agentId: 'agent' }));
    // Legit desk transfer: sender creates receiver side with sentByUid.
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_tin'),
        { ...incoming, sentByUid: 'agent' }));
});

test('session/desk/date mismatch is rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_mismatch'),
        validTx({ deskId: 'desk_2', clientTxId: 'mismatch', docId: 'tx_mismatch' })));
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_mismatch2'),
        validTx({ dateStr: '01/01/2020', clientTxId: 'mismatch2', docId: 'tx_mismatch2' })));
});

test('bad dateStr format rejected', async () => {
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_date'),
        validTx({ dateStr: '2026-12-16', clientTxId: 'date', docId: 'tx_date' })));
});

// ---------- Transaction update/delete ----------

test('owner agent can trash own tx; other agent cannot edit it', async () => {
    await assertFails(updateDoc(doc(db('cashAgent'), 'transactions', 'tx_existing'), { amount: 999, cashAmt: 999 }));
    await assertSucceeds(updateDoc(doc(db('agent'), 'transactions', 'tx_existing'),
        { isDeleted: true, deletedByUid: 'agent' }));
});

test('identity fields are immutable on update', async () => {
    await assertFails(updateDoc(doc(db('agent'), 'transactions', 'tx_existing'), { dateStr: '01/01/2020' }));
    await assertFails(updateDoc(doc(db('agent'), 'transactions', 'tx_existing'), { agentId: 'manager' }));
    await assertFails(updateDoc(doc(db('admin'), 'transactions', 'tx_existing'), { receiptNo: 'ZZ99' }));
});

test('only admin/owner can hard-delete transactions', async () => {
    await assertFails(deleteDoc(doc(db('agent'), 'transactions', 'tx_existing')));
    await assertFails(deleteDoc(doc(db('manager'), 'transactions', 'tx_existing')));
    await assertSucceeds(deleteDoc(doc(db('admin'), 'transactions', 'tx_existing')));
});

test('legacy tx shape remains trashable by owner', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'transactions', 'legacy_tx'), {
            id: 123, name: 'Old Sale', amount: 20, qty: 1.0, agentId: 'agent',
            dateStr: '01/12/2026', deskId: 'desk_1', isDeleted: false
        });
    });
    await assertSucceeds(updateDoc(doc(db('agent'), 'transactions', 'legacy_tx'),
        { isDeleted: true, deletedByUid: 'agent' }));
});

// ---------- Users / hierarchy (P2-4) ----------

test('user management admin-only; admin may mint/change owner (old rule)', async () => {
    await assertSucceeds(updateDoc(doc(db('admin'), 'users', 'agent'), { role: 'owner' }));
    await assertSucceeds(updateDoc(doc(db('admin'), 'users', 'owner'), { role: 'user' }));
    await assertSucceeds(setDoc(doc(db('admin'), 'users', 'newowner'), {
        role: 'owner', approved: true, email: 'n@x.test', displayName: 'New Owner'
    }));
    // Owner is an observer: cannot manage users or approve.
    await assertFails(updateDoc(doc(db('owner'), 'users', 'cashAgent'), { role: 'manager' }));
    await assertFails(updateDoc(doc(db('owner'), 'users', 'pending'), { approved: true }));
    await assertFails(updateDoc(doc(db('manager'), 'users', 'pending'), { approved: true }));
});

test('self-update limited to profile fields', async () => {
    // Nickname is Admin-managed identity (perfect user management): self
    // cannot change it; other profile fields still work.
    await assertFails(updateDoc(doc(db('agent'), 'users', 'agent'), { nickname: 'Rafi' }));
    await assertSucceeds(updateDoc(doc(db('agent'), 'users', 'agent'), { displayName: 'Agent Name' }));
    await assertFails(updateDoc(doc(db('agent'), 'users', 'agent'), { canPerformCashActions: true }));
    await assertFails(updateDoc(doc(db('agent'), 'users', 'cashAgent'), { nickname: 'Hacked' }));
});

// ---------- Desks / sessions / guard ----------

test('personal desk bound to owner uid', async () => {
    await assertSucceeds(setDoc(doc(db('agent'), 'desks', 'personal_agent'),
        { name: 'Agent Drawer', status: 'closed', currentSessionId: null }));
    await assertFails(setDoc(doc(db('agent'), 'desks', 'personal_manager'),
        { name: 'Squat', status: 'open', currentSessionId: null }));
});

test('session stockGuard update allowed for approved staff', async () => {
    await assertSucceeds(updateDoc(doc(db('agent'), 'sessions', 'sess_desk_1_16_12_2026'), {
        stockGuard: { version: 2, entries: { tx_uuid: { t: 'GP SIM', s: -1, c: 50, m: 0 } } }
    }));
    await assertFails(updateDoc(doc(db('pending'), 'sessions', 'sess_desk_1_16_12_2026'), {
        stockGuard: { version: 2, entries: {} }
    }));
});

test('opening balances cannot be rewritten by agent', async () => {
    await assertFails(updateDoc(doc(db('agent'), 'sessions', 'sess_desk_1_16_12_2026'), {
        openingBalances: { cash: 99999, inventory: { 'GP SIM': 999 } }
    }));
});

test('blank opening stock repair keeps legacy stored cash unchanged', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'sessions', 'sess_blank_stock'), {
            deskId: 'desk_1', dateStr: '16/12/2026', status: 'open',
            openingBalances: { cash: 500, inventory: {} }
        });
    });
    // Inventory-only repair succeeds; legacy cash value is untouched.
    await assertSucceeds(updateDoc(doc(db('agent'), 'sessions', 'sess_blank_stock'), {
        'openingBalances.inventory': { 'GP SIM': 7 }
    }));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'sessions', 'sess_blank_stock2'), {
            deskId: 'desk_1', dateStr: '16/12/2026', status: 'open',
            openingBalances: { cash: 500, inventory: {} }
        });
    });
    // Changing the stored cash value in the same repair is denied.
    await assertFails(updateDoc(doc(db('agent'), 'sessions', 'sess_blank_stock2'), {
        openingBalances: { cash: 0, inventory: { 'GP SIM': 7 } }
    }));
});

// ---------- Handover / system_status ----------

test('handover requires rollover claim or manager', async () => {
    const handover = validTx({
        type: 'adjustment', name: 'System Auto-Handover', trackAs: 'Physical Cash',
        amount: 500, cashAmt: -500, payment: 'Auto-Dropped to Manager',
        agentId: 'system', agentName: 'System Auto-Close',
        clientTxId: 'handover_desk_1', docId: 'handover_desk_1',
        createdByUid: 'agent'
    });
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'handover_desk_1'), handover));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await updateDoc(doc(ctx.firestore(), 'global', 'system_status'), {
            rolloverClaimBy: 'agent', rolloverClaimDate: '16/12/2026'
        });
    });
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'handover_desk_1'), handover));
});

test('system_status claim can only be claimed for self', async () => {
    await assertFails(updateDoc(doc(db('agent'), 'global', 'system_status'), {
        rolloverClaimBy: 'manager'
    }));
    await assertSucceeds(updateDoc(doc(db('agent'), 'global', 'system_status'), {
        rolloverClaimBy: 'agent', rolloverClaimDate: '16/12/2026'
    }));
});

// ---------- Global settings / rates / audit ----------

test('settings admin-only, rates center-manager+', async () => {
    await assertFails(setDoc(doc(db('agent'), 'global', 'settings'), { catalog: {} }));
    await assertSucceeds(setDoc(doc(db('admin'), 'global', 'settings'), { catalog: {} }));
    await assertFails(setDoc(doc(db('manager'), 'global', 'rates'), { packages: [] }));
    await assertSucceeds(setDoc(doc(db('admin'), 'global', 'rates'), { packages: [] }));
});

test('audit logs append-only with actor binding', async () => {
    await assertSucceeds(setDoc(doc(db('agent'), 'audit_logs', 'log1'),
        { action: 'test_action', byUid: 'agent' }));
    await assertFails(setDoc(doc(db('agent'), 'audit_logs', 'log2'),
        { action: 'forged', byUid: 'admin' }));
    await assertFails(updateDoc(doc(db('admin'), 'audit_logs', 'log1'), { action: 'edited' }));
    await assertFails(deleteDoc(doc(db('owner'), 'audit_logs', 'log1')));
    await assertFails(getDoc(doc(db('agent'), 'audit_logs', 'log1')));
    await assertFails(getDoc(doc(db('owner'), 'audit_logs', 'log1')));
    await assertSucceeds(getDoc(doc(db('admin'), 'audit_logs', 'log1')));
});

test('unknown collections default-deny', async () => {
    await assertFails(setDoc(doc(db('admin'), 'secret_stuff', 'x'), { a: 1 }));
    await assertFails(getDoc(doc(db('owner'), 'secret_stuff', 'x')));
});

// ---------- Recycle ----------

test('recycle create validates number, update cannot change it', async () => {
    await assertSucceeds(setDoc(doc(db('agent'), 'recycle_sims', 'sim1'), {
        recycledNumber: '01712345678', status: 'arrived', appliedById: 'agent'
    }));
    await assertFails(setDoc(doc(db('agent'), 'recycle_sims', 'sim2'), {
        recycledNumber: '12345', status: 'arrived', appliedById: 'agent'
    }));
    await assertFails(updateDoc(doc(db('agent'), 'recycle_sims', 'sim1'), {
        recycledNumber: '01812345678'
    }));
});

test('impersonation audit: admin start/stop append-only, actor bound', async () => {
    await assertSucceeds(setDoc(doc(db('admin'), 'audit_logs', 'imp1'), {
        action: 'impersonation_start', byUid: 'admin', byName: 'Admin',
        byRole: 'admin', targetUid: 'agent', dateStr: '16/12/2026',
        details: { targetUid: 'agent' }
    }));
    await assertFails(setDoc(doc(db('agent'), 'audit_logs', 'imp2'), {
        action: 'impersonation_start', byUid: 'admin', targetUid: 'agent'
    }));
    await assertFails(setDoc(doc(db('admin'), 'audit_logs', 'imp3'), {
        action: 'impersonation_start', byUid: 'admin', details: 'not-a-map'
    }));
});

test('trash_audit tombstone actor bound to deleter', async () => {
    await assertSucceeds(setDoc(doc(db('admin'), 'trash_audit', 'tx_gone'), {
        docId: 'tx_gone', name: 'GP SIM', amount: 50,
        permanentlyDeletedByUid: 'admin', permanentlyDeletedBy: 'Admin'
    }));
    await assertFails(setDoc(doc(db('admin'), 'trash_audit', 'tx_gone2'), {
        docId: 'tx_gone2', name: 'GP SIM', amount: 50,
        permanentlyDeletedByUid: 'owner'
    }));
    await assertFails(setDoc(doc(db('agent'), 'trash_audit', 'tx_gone3'), {
        docId: 'tx_gone3', permanentlyDeletedByUid: 'agent'
    }));
});

test('recycle delete Admin/Owner only (old rule)', async () => {
    const seed = async (id) => testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'recycle_sims', id), {
            recycledNumber: '01712345678', status: 'arrived', appliedById: 'agent'
        });
    });
    await seed('sim_del');
    await assertFails(deleteDoc(doc(db('agent'), 'recycle_sims', 'sim_del')));
    await assertFails(deleteDoc(doc(db('manager'), 'recycle_sims', 'sim_del')));
    await assertFails(deleteDoc(doc(db('centerManager'), 'recycle_sims', 'sim_del')));
    await assertSucceeds(deleteDoc(doc(db('owner'), 'recycle_sims', 'sim_del')));
    await seed('sim_del2');
    await assertSucceeds(deleteDoc(doc(db('admin'), 'recycle_sims', 'sim_del2')));
});

test('trash restore by any approved staff, restore keys only (old rule)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'transactions', 'tx_trashed'), validTx({
            clientTxId: 'trashed', docId: 'tx_trashed', isDeleted: true,
            transferGroupId: 'tr_1'
        }));
    });
    const restore = {
        isDeleted: false, isRestored: true, restoredBy: 'Cash Agent',
        restoredByUid: 'cashAgent', restoredAt: 'Wed Dec 16 2026'
    };
    // Pending staff cannot; money cannot change under cover of restore.
    await assertFails(updateDoc(doc(db('pending'), 'transactions', 'tx_trashed'), restore));
    await assertFails(updateDoc(doc(db('cashAgent'), 'transactions', 'tx_trashed'),
        { ...restore, amount: 999, cashAmt: 999 }));
    // Another agent restores someone else's trashed transfer tx.
    await assertSucceeds(updateDoc(doc(db('cashAgent'), 'transactions', 'tx_trashed'), restore));
});

test('historical tx edit not role-locked for its owner agent (old rule)', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'transactions', 'tx_hist'), validTx({
            clientTxId: 'hist', docId: 'tx_hist', dateStr: '01/12/2026',
            sessionId: 'sess_old', deskId: 'desk_1'
        }));
    });
    await assertSucceeds(updateDoc(doc(db('agent'), 'transactions', 'tx_hist'),
        { amount: 60, cashAmt: 60 }));
    // Ownership still applies: another agent cannot edit it.
    await assertFails(updateDoc(doc(db('cashAgent'), 'transactions', 'tx_hist'),
        { amount: 70, cashAmt: 70 }));
});

test('force transfer by agent: sender-stamped pair allowed (old rule)', async () => {
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_force_in'), validTx({
        type: 'transfer_in', amount: 0, cashAmt: 0, qty: 1,
        payment: 'Received from Desk 1', agentId: 'cashAgent',
        sentByUid: 'agent', forceTransfer: true, isRemoteTransfer: true,
        transferGroupId: 'tr_force', clientTxId: 'force', docId: 'tx_force_in'
    })));
});


// ---------- User delete (2026-12-19 user management) ----------

test('center admin can delete another user profile, incl. admin/owner targets', async () => {
    await assertSucceeds(deleteDoc(doc(db('admin'), 'users', 'pending')));
    await assertSucceeds(deleteDoc(doc(db('admin'), 'users', 'owner')));
});

test('user delete denied for self, owner, manager and agent', async () => {
    await assertFails(deleteDoc(doc(db('admin'), 'users', 'admin')));
    await assertFails(deleteDoc(doc(db('owner'), 'users', 'agent')));
    await assertFails(deleteDoc(doc(db('manager'), 'users', 'agent')));
    await assertFails(deleteDoc(doc(db('agent'), 'users', 'pending')));
});

// ---------- EOD reconciliation (2026-12-31) ----------

const eodBy = (uid, role, name) => ({ uid, role, name });
const eodSnapshot = (uid, role, name, overrides = {}) => ({
    v: 1, date: '30/12/2026', at: '2026-12-31T04:00:00.000Z',
    by: eodBy(uid, role, name),
    agg: [{ agent: 'Shovon', item: 'Normal Kit', st: 'matched', rq: 53, ra: 15900, aq: 53, aa: 15900 }],
    touched: {},
    ...overrides
});
const eodAudit = (uid, role, name, key, overrides = {}) => ({
    v: 1, date: '30/12/2026', act: 'modify', agent: 'Shovon',
    item: 'Normal Kit', tx: 'tx_existing',
    before: { q: 1, a: 300 }, after: { q: 2, a: 600 },
    reason: 'Report qty', by: eodBy(uid, role, name),
    at: '2026-12-31T04:00:00.000Z', key,
    ...overrides
});

test('EOD snapshot: admin/manager/owner/center_manager create, agent/pending denied', async () => {
    const path = ['reconciliations', '2026-12-30', 'snapshots', 'pre'];
    await assertFails(setDoc(doc(db('agent'), ...path),
        eodSnapshot('agent', 'user', 'Agent')));
    await assertFails(setDoc(doc(db('pending'), ...path),
        eodSnapshot('pending', 'user', 'New')));
    // Actor stamp must be the real uid + real role.
    await assertFails(setDoc(doc(db('manager'), ...path),
        eodSnapshot('admin', 'admin', 'Admin')));
    await assertSucceeds(setDoc(doc(db('manager'), ...path),
        eodSnapshot('manager', 'manager', 'Manager')));
    await assertSucceeds(getDoc(doc(db('owner'), ...path)));
    await assertFails(getDoc(doc(db('agent'), ...path)));
});

test('EOD snapshot update: touched map only, never delete', async () => {
    const path = ['reconciliations', '2026-12-30', 'snapshots', 'pre'];
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), ...path),
            eodSnapshot('admin', 'admin', 'Admin'));
    });
    await assertSucceeds(updateDoc(doc(db('owner'), ...path), {
        touched: { tx_existing: { q: 1, a: 50, del: false } }
    }));
    await assertFails(updateDoc(doc(db('admin'), ...path), { agg: [] }));
    await assertFails(updateDoc(doc(db('agent'), ...path), {
        touched: { tx_x: { q: 1, a: 1 } }
    }));
    await assertFails(deleteDoc(doc(db('admin'), ...path)));
});

test('EOD audit: append-only for EOD roles, actor-bound, key = doc id', async () => {
    const base = ['reconciliations', '2026-12-30', 'audit'];
    await assertSucceeds(setDoc(doc(db('owner'), ...base, 'eod_a1'),
        eodAudit('owner', 'owner', 'Owner', 'eod_a1')));
    await assertSucceeds(setDoc(doc(db('centerManager'), ...base, 'eod_a2'),
        eodAudit('centerManager', 'center_manager', 'CM', 'eod_a2', { act: 'undo', undoOf: 'eod_a1' })));
    await assertFails(setDoc(doc(db('agent'), ...base, 'eod_a3'),
        eodAudit('agent', 'user', 'Agent', 'eod_a3')));
    await assertFails(setDoc(doc(db('admin'), ...base, 'eod_a4'),
        eodAudit('admin', 'admin', 'Admin', 'different_key')));
    await assertFails(setDoc(doc(db('admin'), ...base, 'eod_a5'),
        eodAudit('admin', 'admin', 'Admin', 'eod_a5', { reason: 'x' })));
    await assertFails(updateDoc(doc(db('admin'), ...base, 'eod_a1'), { reason: 'changed reason' }));
    await assertFails(deleteDoc(doc(db('admin'), ...base, 'eod_a1')));
    await assertSucceeds(getDocs(collection(db('manager'), ...base)));
    await assertFails(getDocs(collection(db('agent'), ...base)));
});

test('EOD correction Add: manager/owner stamped correction allowed, plain forge denied', async () => {
    const correction = (uid, overrides = {}) => validTx({
        clientTxId: `eod_${uid}`, docId: `tx_eod_${uid}`,
        agentId: 'agent', agentName: 'Agent', deskId: null, sessionId: null,
        actedByAdminUid: uid, eodCorrection: true,
        eodKey: `eod_${uid}`, eodReason: 'Missing in app',
        ...overrides
    });
    await assertSucceeds(setDoc(doc(db('manager'), 'transactions', 'tx_eod_manager'),
        correction('manager')));
    await assertSucceeds(setDoc(doc(db('owner'), 'transactions', 'tx_eod_owner'),
        correction('owner')));
    // Without the EOD stamp/reason, manager/owner still cannot forge.
    await assertFails(setDoc(doc(db('manager'), 'transactions', 'tx_forge1'),
        correction('manager', { eodCorrection: false })));
    await assertFails(setDoc(doc(db('owner'), 'transactions', 'tx_forge2'),
        correction('owner', { eodReason: '' })));
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_forge3'),
        correction('agent', { agentId: 'cashAgent' })));
});

// ---------- EOD future phases: lock/submit/reopen (2026-12-31) ----------

const eodDay = (uid, role, name, overrides = {}) => ({
    v: 1, date: '30/12/2026', state: 'checking', version: 1,
    by: eodBy(uid, role, name), at: '2026-12-31T04:00:00.000Z',
    quantities: [{ item: 'Normal Kit', qty: 53 }, { item: 'My SIM', qty: 2 }],
    expenses: [{ name: 'Tea', amount: 100 }], mysimQty: 2,
    totals: { gross: 19807.23, ers: 2029 }, variances: [],
    ...overrides
});

test('day lock: submitted/locked blocks agent+admin tx writes; checking = today', async () => {
    // No reconciliation doc: daily flow unchanged.
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_unlocked'),
        validTx({ clientTxId: 'u1', docId: 'tx_unlocked', dateStr: '30/12/2026', deskId: null, sessionId: null })));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'reconciliations', '2026-12-30'),
            eodDay('admin', 'admin', 'Admin', { state: 'checking' }));
    });
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_checking'),
        validTx({ clientTxId: 'u2', docId: 'tx_checking', dateStr: '30/12/2026', deskId: null, sessionId: null })));
    await assertSucceeds(updateDoc(doc(db('manager'), 'reconciliations', '2026-12-30'),
        { ...eodDay('manager', 'manager', 'Manager'), state: 'locked', submitId: 'submit_2026-12-30_1' }));
    await assertFails(setDoc(doc(db('agent'), 'transactions', 'tx_locked'),
        validTx({ clientTxId: 'u3', docId: 'tx_locked', dateStr: '30/12/2026', deskId: null, sessionId: null })));
    await assertFails(updateDoc(doc(db('admin'), 'transactions', 'tx_unlocked'),
        { amount: 60, cashAmt: 60 }));
    // Other days unaffected.
    await assertSucceeds(setDoc(doc(db('agent'), 'transactions', 'tx_otherday'),
        validTx({ clientTxId: 'u4', docId: 'tx_otherday', dateStr: '31/12/2026', deskId: null, sessionId: null })));
});

test('reopen: only Admin leaves locked state; agent cannot create day doc', async () => {
    await assertFails(setDoc(doc(db('agent'), 'reconciliations', '2026-12-29'),
        eodDay('agent', 'user', 'Agent', { date: '29/12/2026' })));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'reconciliations', '2026-12-30'),
            eodDay('admin', 'admin', 'Admin', { state: 'locked', version: 1 }));
    });
    await assertFails(updateDoc(doc(db('manager'), 'reconciliations', '2026-12-30'),
        { ...eodDay('manager', 'manager', 'Manager'), state: 'reopened', version: 2 }));
    await assertFails(updateDoc(doc(db('owner'), 'reconciliations', '2026-12-30'),
        { ...eodDay('owner', 'owner', 'Owner'), state: 'reopened', version: 2 }));
    await assertSucceeds(updateDoc(doc(db('admin'), 'reconciliations', '2026-12-30'),
        { ...eodDay('admin', 'admin', 'Admin'), state: 'reopened', version: 2 }));
    await assertFails(deleteDoc(doc(db('admin'), 'reconciliations', '2026-12-30')));
});

test('submission: immutable quantities, status progress, reversal Admin only', async () => {
    const path = ['reconciliations', '2026-12-30', 'submissions', 'submit_2026-12-30_1'];
    const sub = {
        ...eodDay('manager', 'manager', 'Manager'),
        submitId: 'submit_2026-12-30_1', status: 'pending',
        quantitiesHash: 'abc123', sheet: { tab: '30' }
    };
    await assertFails(setDoc(doc(db('agent'), ...path),
        { ...sub, by: eodBy('agent', 'user', 'Agent') }));
    await assertSucceeds(setDoc(doc(db('manager'), ...path), sub));
    await assertSucceeds(updateDoc(doc(db('owner'), ...path),
        { status: 'verified', sheetProof: { readBack: true }, verifiedAt: '2026-12-31T05:00:00.000Z' }));
    await assertFails(updateDoc(doc(db('admin'), ...path),
        { quantities: [{ item: 'Normal Kit', qty: 999 }] }));
    await assertFails(updateDoc(doc(db('manager'), ...path), { status: 'reversed' }));
    await assertSucceeds(updateDoc(doc(db('admin'), ...path),
        { status: 'reversed', reversedBy: 'admin' }));
    await assertFails(deleteDoc(doc(db('admin'), ...path)));
});

test('sheet log + final snapshot + mappings: append/immutable/Admin-write', async () => {
    const log = ['reconciliations', '2026-12-30', 'sheet_log', 'log1'];
    const entry = {
        v: 1, date: '30/12/2026', act: 'sheet-write',
        by: eodBy('admin', 'admin', 'Admin'), at: '2026-12-31T05:00:00.000Z',
        submitId: 'submit_2026-12-30_1', quantitiesHash: 'abc123', tab: '30',
        cells: [{ cell: 'B8', value: 53 }], proof: { ok: true }
    };
    await assertSucceeds(setDoc(doc(db('admin'), ...log), entry));
    await assertFails(updateDoc(doc(db('admin'), ...log), { tab: '31' }));
    await assertFails(deleteDoc(doc(db('admin'), ...log)));
    const fin = ['reconciliations', '2026-12-30', 'snapshots', 'final'];
    await assertSucceeds(setDoc(doc(db('owner'), ...fin),
        eodSnapshot('owner', 'owner', 'Owner')));
    await assertFails(updateDoc(doc(db('admin'), ...fin),
        { touched: { tx_x: { q: 1, a: 1 } } }));
    await assertSucceeds(setDoc(doc(db('admin'), 'eod_mappings', 'agents'),
        { aliases: { anjam: 'Shovon' }, updatedByUid: 'admin' }));
    await assertFails(setDoc(doc(db('manager'), 'eod_mappings', 'products'),
        { products: {}, updatedByUid: 'manager' }));
    await assertSucceeds(getDoc(doc(db('manager'), 'eod_mappings', 'agents')));
    await assertFails(getDoc(doc(db('agent'), 'eod_mappings', 'agents')));
});

// ---------- Super Admin / role variants / secret / handover ----------

test('super_admin and label variant: admin gates, user mgmt, EOD reopen', async () => {
    for (const uid of ['superAdmin', 'superAdminLabel']) {
        await assertSucceeds(setDoc(doc(db(uid), 'global', 'settings'), { catalog: {} }));
        await assertSucceeds(updateDoc(doc(db(uid), 'users', 'agent'), { nickname: 'Agent' }));
        await assertSucceeds(getDoc(doc(db(uid), 'audit_logs', 'none')));
        await assertSucceeds(setDoc(doc(db(uid), 'trash_audit', `tx_${uid}`), {
            docId: `tx_${uid}`, name: 'GP SIM', amount: 50,
            permanentlyDeletedByUid: uid, permanentlyDeletedBy: 'Root'
        }));
        // Forged tombstone uid (impersonated target) is rejected.
        await assertFails(setDoc(doc(db(uid), 'trash_audit', `tx_forge_${uid}`), {
            docId: `tx_forge_${uid}`, permanentlyDeletedByUid: 'agent'
        }));
    }
    await assertSucceeds(deleteDoc(doc(db('superAdminLabel'), 'users', 'pending')));
    // EOD snapshot actor role may be the label; rules normalize it.
    const path = ['reconciliations', '2026-12-28', 'snapshots', 'pre'];
    await assertSucceeds(setDoc(doc(db('superAdminLabel'), ...path),
        eodSnapshot('superAdminLabel', 'Super Admin', 'Root Two', { date: '28/12/2026' })));
    // Reopen locked day: super_admin yes, manager/owner no (above).
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await setDoc(doc(ctx.firestore(), 'reconciliations', '2026-12-28'),
            eodDay('admin', 'admin', 'Admin', { date: '28/12/2026', state: 'locked', version: 1 }));
    });
    await assertSucceeds(updateDoc(doc(db('superAdmin'), 'reconciliations', '2026-12-28'),
        { ...eodDay('superAdmin', 'super_admin', 'Root'), date: '28/12/2026', state: 'reopened', version: 2 }));
});

test('global_private/eod: manager+ read, Admin write, agent no access', async () => {
    const secretDoc = {
        eodSheetEndpointUrl: 'https://script.google.com/macros/s/x/exec',
        eodSheetSecret: 'test-secret-value-123456',
        updatedByUid: 'superAdmin'
    };
    await assertFails(setDoc(doc(db('manager'), 'global_private', 'eod'),
        { ...secretDoc, updatedByUid: 'manager' }));
    await assertFails(setDoc(doc(db('owner'), 'global_private', 'eod'),
        { ...secretDoc, updatedByUid: 'owner' }));
    await assertSucceeds(setDoc(doc(db('superAdmin'), 'global_private', 'eod'), secretDoc));
    for (const uid of ['manager', 'centerManager', 'owner', 'admin', 'superAdminLabel']) {
        await assertSucceeds(getDoc(doc(db(uid), 'global_private', 'eod')));
    }
    await assertFails(getDoc(doc(db('agent'), 'global_private', 'eod')));
    await assertFails(getDoc(doc(db('pending'), 'global_private', 'eod')));
    await assertFails(setDoc(doc(db('agent'), 'global_private', 'eod'),
        { ...secretDoc, updatedByUid: 'agent' }));
    // Unknown private docs stay default-denied.
    await assertFails(getDoc(doc(db('admin'), 'global_private', 'other')));
    await assertFails(setDoc(doc(db('admin'), 'global_private', 'other'), { a: 1 }));
});

test('system_status: create from absent, claim bound to self', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
        await deleteDoc(doc(ctx.firestore(), 'global', 'system_status'));
    });
    // Claiming for someone else on create is rejected.
    await assertFails(setDoc(doc(db('agent'), 'global', 'system_status'), {
        rolloverClaimDate: '16/12/2026', rolloverClaimBy: 'manager',
        rolloverClaimAt: 1765000000000
    }));
    // Extra keys are rejected on create.
    await assertFails(setDoc(doc(db('agent'), 'global', 'system_status'), {
        rolloverClaimBy: 'agent', evil: true
    }));
    // First-login claim creates the doc.
    await assertSucceeds(setDoc(doc(db('agent'), 'global', 'system_status'), {
        rolloverClaimDate: '16/12/2026', rolloverClaimBy: 'agent',
        rolloverClaimAt: 1765000000000
    }));
    await assertSucceeds(updateDoc(doc(db('agent'), 'global', 'system_status'), {
        lastRolloverDate: '16/12/2026'
    }));
});

test('cash handover: agent cannot redeclare approved; manager fields bound', async () => {
    const path = ['cash_handovers', '2026-12-30', 'agents', 'agent'];
    const declared = {
        v: 1, date: '30/12/2026', uid: 'agent', name: 'Agent',
        expectedCash: 1000, expectedMfs: 200,
        declaredCash: 1000, declaredMfs: 200, status: 'declared',
        receivedCash: null, receivedMfs: null,
        declaredBy: 'Agent', declaredByUid: 'agent', managerEntered: false,
        history: [], updatedAt: '2026-12-30T12:00:00.000Z'
    };
    await assertSucceeds(setDoc(doc(db('agent'), ...path), declared));
    // Redeclare while still declared: allowed.
    await assertSucceeds(setDoc(doc(db('agent'), ...path),
        { ...declared, declaredCash: 990 }));
    // Agent cannot approve own, nor forge the approver stamp.
    await assertFails(setDoc(doc(db('agent'), ...path), {
        ...declared, status: 'approved', receivedCash: 990, receivedMfs: 200,
        approvedBy: 'Agent', approvedByUid: 'agent'
    }));
    await assertFails(setDoc(doc(db('manager'), ...path), {
        ...declared, declaredCash: 990, status: 'approved',
        receivedCash: 990, receivedMfs: 200,
        approvedBy: 'Manager', approvedByUid: 'owner'
    }));
    // Manager approves with own stamp.
    const approved = {
        ...declared, declaredCash: 990, status: 'approved',
        receivedCash: 990, receivedMfs: 200,
        approvedBy: 'Manager', approvedByUid: 'manager'
    };
    await assertSucceeds(setDoc(doc(db('manager'), ...path), approved));
    // Agent cannot redeclare over the approval.
    await assertFails(setDoc(doc(db('agent'), ...path), declared));
    // Another manager can correct, stamping themselves.
    await assertSucceeds(setDoc(doc(db('centerManager'), ...path), {
        ...approved, status: 'corrected', receivedCash: 980,
        approvedBy: 'Center Manager', approvedByUid: 'centerManager',
        reason: 'Counted again'
    }));
    // Declared records cannot carry received amounts.
    const path2 = ['cash_handovers', '2026-12-30', 'agents', 'cashAgent'];
    await assertFails(setDoc(doc(db('manager'), ...path2), {
        ...declared, uid: 'cashAgent', name: 'Cash Agent',
        receivedCash: 100, declaredBy: 'Manager', declaredByUid: 'manager',
        managerEntered: true
    }));
    // Manager-entered declaration for an agent works.
    await assertSucceeds(setDoc(doc(db('manager'), ...path2), {
        ...declared, uid: 'cashAgent', name: 'Cash Agent',
        declaredBy: 'Manager', declaredByUid: 'manager', managerEntered: true
    }));
    // Final count: byUid + role bound to the stored role.
    const finalDoc = {
        v: 1, date: '30/12/2026', finalCashCount: 1970, finalMfsCount: 400,
        approvedCash: 1970, approvedMfs: 400, cashDiff: 0, mfsDiff: 0,
        reason: '', by: 'Manager', byUid: 'manager', role: 'manager',
        history: [], updatedAt: '2026-12-30T13:00:00.000Z'
    };
    await assertFails(setDoc(doc(db('manager'), 'cash_handovers', '2026-12-30'),
        { ...finalDoc, role: 'admin' }));
    await assertFails(setDoc(doc(db('manager'), 'cash_handovers', '2026-12-30'),
        { ...finalDoc, byUid: 'owner' }));
    await assertSucceeds(setDoc(doc(db('manager'), 'cash_handovers', '2026-12-30'), finalDoc));
    await assertFails(setDoc(doc(db('agent'), 'cash_handovers', '2026-12-30'),
        { ...finalDoc, by: 'Agent', byUid: 'agent', role: 'user' }));
});

test('month setup: actor role must equal stored role', async () => {
    const actor = (uid, role, name) => ({ uid, role, name });
    const monthDoc = (uid, role, name, overrides = {}) => ({
        v: 1, monthKey: '2027-01', fromMonthKey: '2026-12',
        status: 'ready', idempotencyKey: 'month_2027-01',
        targetName: 'Jan 2027', url: '', duplicate: false, verify: null,
        report: '', error: '', activeMonthKey: '', attempts: 0,
        createdBy: actor(uid, role, name), createdAt: '2026-12-31T10:00:00.000Z',
        updatedBy: actor(uid, role, name), updatedAt: '2026-12-31T10:00:00.000Z',
        activatedAt: '', rolledBackAt: '',
        ...overrides
    });
    // Manager claiming admin role: rejected.
    await assertFails(setDoc(doc(db('manager'), 'month_setups', '2027-01'),
        monthDoc('manager', 'admin', 'Manager')));
    // Honest manager stamp: allowed.
    await assertSucceeds(setDoc(doc(db('manager'), 'month_setups', '2027-01'),
        monthDoc('manager', 'manager', 'Manager')));
    // Update by super_admin (label stored) with canonical stamp.
    await assertSucceeds(updateDoc(doc(db('superAdminLabel'), 'month_setups', '2027-01'),
        monthDoc('superAdminLabel', 'super_admin', 'Root Two', {
            createdBy: actor('manager', 'manager', 'Manager')
        })));
    // Audit actor role mismatch rejected, honest stamp allowed.
    const audit = (uid, role, name) => ({
        v: 1, monthKey: '2027-01', act: 'create', status: 'creating',
        result: '', error: '', by: actor(uid, role, name),
        at: '2026-12-31T10:00:00.000Z'
    });
    await assertFails(setDoc(
        doc(db('manager'), 'month_setups', '2027-01', 'audit', 'a1'),
        audit('manager', 'owner', 'Manager')));
    await assertSucceeds(setDoc(
        doc(db('manager'), 'month_setups', '2027-01', 'audit', 'a1'),
        audit('manager', 'manager', 'Manager')));
    await assertFails(getDoc(doc(db('agent'), 'month_setups', '2027-01')));
});
