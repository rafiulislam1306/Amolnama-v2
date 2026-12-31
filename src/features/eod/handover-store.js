import { normalizeRole } from '../../utils/roles.js';
// Cash handover Firestore store. Spark: 1 doc/agent/day + 1 final
// doc/day, no listeners. Reads: manager = agents collection + final
// (<= ~10), agent = own doc only. Each action = 1 write, audit
// history embedded (capped).
import {
    collection, doc, getDoc, getDocs, runTransaction
} from 'firebase/firestore';
import { db } from '../../config/firebase.js';
import { AppState } from '../../core/state.js';
import { dateKeyOf } from './lock.js';
import {
    canApproveHandover, validateApprove, validateDeclare, validateFinalCount, round2
} from './handover.js';
import { offlineBlock } from '../../utils/online-guard.js';

const clean = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
export const agentRef = (dateStr, uid) =>
    doc(db, 'cash_handovers', dateKeyOf(dateStr), 'agents', uid);
export const finalRef = (dateStr) => doc(db, 'cash_handovers', dateKeyOf(dateStr));

function actor() {
    if (AppState.isImpersonating || !AppState.currentUser) {
        throw new Error('Sign in as yourself first.');
    }
    return {
        uid: AppState.realUser?.uid || AppState.currentUser.uid,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: normalizeRole(AppState.currentUserRole)
    };
}
// Eric decision 2026-12-31: offline cash is blocked, never queued.
// Self-approve is allowed for Admin/Manager/Owner (Rafi is Admin+agent).
function requireOnline() {
    const msg = offlineBlock('Cash Handover');
    if (msg) throw new Error(msg);
}
const stamp = (a, act, before, after, reason = '') => ({
    act, by: a.name, byUid: a.uid, role: a.role,
    at: new Date().toISOString(), before, after, reason: clean(reason).slice(0, 120)
});
const hist = (old, entry) => [...(Array.isArray(old) ? old : []), entry].slice(-50);

let rosterCache = null;
let rosterCacheAt = 0;
async function loadRosterUsers() {
    // Never cache an empty/failed roster: a silent empty list hid
    // zero-activity agents (Sumon) with no error shown. Refresh
    // after 5 minutes so approval/role fixes appear same session.
    if (rosterCache?.length && Date.now() - rosterCacheAt < 5 * 60 * 1000) {
        return rosterCache;
    }
    const snap = await getDocs(collection(db, 'users'));
    rosterCache = snap.docs.map(d => ({ ...(d.data() || {}), uid: d.id }));
    rosterCacheAt = Date.now();
    return rosterCache;
}

export async function loadHandovers(dateStr) {
    const a = actor();
    let rosterError = '';
    let rosterErrorCode = '';
    const [finalSnap, agentsSnap, rosterUsers] = canApproveHandover(a.role)
        ? await Promise.all([
            getDoc(finalRef(dateStr)),
            getDocs(collection(db, 'cash_handovers', dateKeyOf(dateStr), 'agents')),
            loadRosterUsers().catch((err) => {
                rosterErrorCode = String(err?.code || err?.name || 'unknown');
                rosterError = 'Staff list could not load, so an agent '
                    + 'with no sale today may be missing. Reopen Center to retry.'
                    + (err?.code ? ` (${err.code})` : '');
                return [];
            })
        ])
        : [null, null, []];
    if (!canApproveHandover(a.role)) {
        const own = await getDoc(agentRef(dateStr, a.uid));
        return {
            records: own.exists() ? [{ ...own.data(), uid: a.uid }] : [],
            finalCount: null,
            rosterUsers: [],
            rosterError: '',
            diagnostic: {
                actorRole: a.role,
                rosterLoadedCount: 0,
                rosterErrorCode: ''
            }
        };
    }
    return {
        records: agentsSnap.docs.map(d => ({ ...d.data(), uid: d.id })),
        finalCount: finalSnap.exists() ? finalSnap.data() : null,
        rosterUsers,
        rosterError,
        diagnostic: {
            actorRole: a.role,
            rosterLoadedCount: rosterUsers.length,
            rosterErrorCode
        }
    };
}

export async function declareHandover(dateStr, { uid, name, expectedCash, expectedMfs }, input) {
    const a = actor();
    requireOnline();
    const check = validateDeclare(input);
    if (!check.ok) throw new Error(check.errors[0]);
    const targetUid = clean(uid) || a.uid;
    const managerEntry = targetUid !== a.uid;
    if (managerEntry && !canApproveHandover(a.role)) {
        throw new Error('Only Admin, Manager or Owner can enter for another agent.');
    }
    const ref = agentRef(dateStr, targetUid);
    return runTransaction(db, async (txn) => {
        const snap = await txn.get(ref);
        const old = snap.exists() ? snap.data() : null;
        if (old && ['approved', 'corrected'].includes(old.status) && !canApproveHandover(a.role)) {
            throw new Error('Already approved. Ask the manager to correct it.');
        }
        const before = old ? { cash: old.declaredCash, mfs: old.declaredMfs, status: old.status } : null;
        const record = {
            v: 1, date: dateStr, uid: targetUid,
            name: clean(name) || old?.name || targetUid,
            expectedCash: round2(expectedCash), expectedMfs: round2(expectedMfs),
            ...check.value, status: 'declared',
            receivedCash: null, receivedMfs: null,
            declaredBy: a.name, declaredByUid: a.uid,
            managerEntered: managerEntry,
            history: hist(old?.history, stamp(a,
                managerEntry ? 'manager-enter' : 'declare', before, check.value)),
            updatedAt: new Date().toISOString()
        };
        txn.set(ref, record);
        return record;
    });
}

export async function approveHandover(dateStr, uid, input = {}) {
    const a = actor();
    requireOnline();
    if (!canApproveHandover(a.role)) {
        throw new Error('Only Admin, Manager or Owner can approve.');
    }
    const ref = agentRef(dateStr, clean(uid));
    return runTransaction(db, async (txn) => {
        const snap = await txn.get(ref);
        if (!snap.exists()) throw new Error('No declaration for this agent yet.');
        const old = snap.data();
        // Idempotent re-approve with same received amounts.
        if (['approved', 'corrected'].includes(old.status)
            && (input.receivedCash == null || round2(input.receivedCash) === round2(old.receivedCash))
            && (input.receivedMfs == null || round2(input.receivedMfs) === round2(old.receivedMfs))) {
            return old;
        }
        const check = validateApprove(
            { ...old, status: 'declared' }, input);
        if (!check.ok) throw new Error(check.errors[0]);
        const record = {
            ...old, status: check.value.corrected ? 'corrected' : 'approved',
            receivedCash: check.value.receivedCash,
            receivedMfs: check.value.receivedMfs,
            reason: check.value.reason,
            approvedBy: a.name, approvedByUid: a.uid,
            history: hist(old.history, stamp(a,
                check.value.corrected ? 'correct' : 'approve',
                { cash: old.declaredCash, mfs: old.declaredMfs },
                { cash: check.value.receivedCash, mfs: check.value.receivedMfs },
                check.value.reason)),
            updatedAt: new Date().toISOString()
        };
        txn.set(ref, record);
        return record;
    });
}

export async function saveFinalCount(dateStr, summary, input) {
    const a = actor();
    requireOnline();
    if (!canApproveHandover(a.role)) {
        throw new Error('Only Admin, Manager or Owner can enter the final count.');
    }
    const check = validateFinalCount(summary, input);
    if (!check.ok) throw new Error(check.errors[0]);
    const ref = finalRef(dateStr);
    return runTransaction(db, async (txn) => {
        const snap = await txn.get(ref);
        const old = snap.exists() ? snap.data() : null;
        const record = {
            v: 1, date: dateStr, ...check.value,
            approvedCash: round2(summary?.approvedCash),
            approvedMfs: round2(summary?.approvedMfs),
            by: a.name, byUid: a.uid, role: a.role,
            history: hist(old?.history, stamp(a, 'final-count',
                old ? { cash: old.finalCashCount, mfs: old.finalMfsCount } : null,
                { cash: check.value.finalCashCount, mfs: check.value.finalMfsCount },
                check.value.reason)),
            updatedAt: new Date().toISOString()
        };
        txn.set(ref, record);
        return record;
    });
}
