import { normalizeRole } from '../../utils/roles.js';
// src/features/eod/lock-store.js
//
// Phase 3 execution: day-state read, accept variance, Lock Day, Reopen.
// Lazy-loaded only when EOD is enabled and a day is opened / lock action
// tapped. Flag OFF never loads this module.
//
// Atomicity (Eric: perfect, no half-states):
// - Lock = one Firestore transaction: final snapshot + day doc -> locked
//   + lock audit. Any failure (incl. snapshot) = nothing changes.
// - Reopen = one transaction: day doc -> reopened + reopen audit.
// - Accept variance = one transaction: day doc variances + audit.
// Rules create the day doc only as open/checking, so a first lock first
// creates the checking doc (unlocked = today exactly; a crash there is
// harmless and lock simply retries), then locks in the transaction.
//
// Spark: day state 1 read (UI caches per date); lock ~4 reads / 3 writes
// (+1 write first time); reopen 2 reads / 2 writes; accept 2 reads /
// 2 writes. No listeners, no day refetch.

import { doc, getDoc, runTransaction, setDoc } from 'firebase/firestore';
import { db } from '../../config/firebase.js';
import { AppState } from '../../core/state.js';
import { auditPath, buildSnapshot } from './modify.js';
import {
    buildDayDoc, buildDaySummary, buildLockAudit, buildVariance, dayPath,
    finalSnapshotPath, isLockedState, lockAuditKey, lockChecklist,
    normalizeDayState, planAcceptVariance, planLock, planReopen,
    reopenAuditKey, varianceAuditKey
} from './lock.js';

export class EodLockError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'EodLockError';
        this.code = code || 'eod-lock';
    }
}

const inFlight = new Set();

export function currentActor() {
    return {
        uid: AppState.currentUser?.uid || null,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: normalizeRole(AppState.currentUserRole)
    };
}

function assertActor(actor) {
    if (!actor.uid) throw new EodLockError('Not signed in.');
    if (AppState.isImpersonating) {
        throw new EodLockError('Stop impersonation first, so the audit names the real actor.');
    }
}

function wrap(error, fallback) {
    if (error instanceof EodLockError) return error;
    const code = String(error?.code || '');
    if (code.includes('permission-denied')) {
        return new EodLockError('Permission denied by Firestore rules. Nothing was changed.', code);
    }
    if (code.includes('unavailable') || code.includes('network')) {
        return new EodLockError('Connection problem. Nothing was changed. Try again.', code);
    }
    return new EodLockError(fallback || 'Could not save. Nothing was changed. Try again.', code);
}

// One doc read. Returns normalized state or null (no doc = open, today).
export async function loadDayState(dateStr) {
    try {
        const snap = await getDoc(doc(db, dayPath(dateStr)));
        return snap.exists() ? normalizeDayState(snap.data()) : null;
    } catch (error) {
        throw wrap(error, 'Day state could not be loaded.');
    }
}

async function guard(key, fn) {
    if (inFlight.has(key)) throw new EodLockError('Saving… please wait.');
    inFlight.add(key);
    try { return await fn(); } finally { inFlight.delete(key); }
}

// Accept one difference as variance (reason required). Stored on the day
// doc (bound to exact row values) + append-only audit, atomically.
export async function acceptVariance(ctx, row, reasonInput) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const plan = planAcceptVariance({ role: actor.role, row, reason: reasonInput, dayState: ctx.dayState });
    if (!plan.ok) throw new EodLockError(plan.error);
    const at = new Date().toISOString();
    const auditKey = varianceAuditKey(ctx.dateStr, row);
    return guard(auditKey, async () => {
        try {
            return await runTransaction(db, async (txn) => {
                const dayRef = doc(db, dayPath(ctx.dateStr));
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const [daySnap, auditSnap] = await Promise.all([txn.get(dayRef), txn.get(auditRef)]);
                const existing = daySnap.exists() ? daySnap.data() : null;
                if (isLockedState(existing && existing.state)) {
                    throw new EodLockError('Day is locked. Admin must reopen it first.');
                }
                const variance = buildVariance({ row, reason: plan.reason, actor, at });
                const variances = [...((existing && existing.variances) || [])
                    .filter(v => v && v.key !== variance.key), variance].slice(0, 500);
                if (!existing) {
                    txn.set(dayRef, buildDayDoc({
                        dateStr: ctx.dateStr, state: 'checking', version: 0,
                        actor, at, summary: { variances }
                    }));
                } else {
                    txn.set(dayRef, buildDayDoc({
                        dateStr: ctx.dateStr,
                        state: existing.state || 'checking',
                        version: existing.version || 0,
                        actor, at, previous: existing, summary: { variances }
                    }));
                }
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'accept-variance',
                        agent: row.agent, item: row.item, reason: plan.reason,
                        actor, at, key: auditKey,
                        before: { q: row.appQty, a: row.appAmount },
                        after: { q: row.reportQty, a: row.reportAmount }
                    }));
                }
                return { variance, variances, duplicate: auditSnap.exists() };
            });
        } catch (error) { throw wrap(error); }
    });
}

// Lock the day. ctx: { dateStr, match, aggregate, proof, unmappedItems,
// variances, dayState, actor }. Checklist re-validated here — UI state
// is never trusted alone.
export async function lockDay(ctx) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const checklist = lockChecklist({
        match: ctx.match, proof: ctx.proof,
        unmappedItems: ctx.unmappedItems || [],
        variances: ctx.variances || [], dayState: ctx.dayState
    });
    const plan = planLock({ role: actor.role, checklist, dayState: ctx.dayState });
    if (!plan.ok) {
        if (plan.alreadyLocked) return { alreadyLocked: true, dayState: ctx.dayState };
        throw new EodLockError(plan.error);
    }
    const at = new Date().toISOString();
    const summary = buildDaySummary({
        match: ctx.match, aggregate: ctx.aggregate, variances: ctx.variances || []
    });
    return guard(`lock_${ctx.dateStr}`, async () => {
        try {
            // Rules: day doc creates only as open/checking. First lock
            // creates the checking doc (today's behavior), then the
            // transaction below locks atomically.
            const dayRef = doc(db, dayPath(ctx.dateStr));
            const pre = await getDoc(dayRef);
            if (!pre.exists()) {
                await setDoc(dayRef, buildDayDoc({
                    dateStr: ctx.dateStr, state: 'checking', version: 0,
                    actor, at, summary: { variances: summary.variances }
                }));
            } else if (isLockedState(pre.data().state)) {
                return { alreadyLocked: true, dayState: normalizeDayState(pre.data()) };
            }
            return await runTransaction(db, async (txn) => {
                const daySnap = await txn.get(dayRef);
                const existing = daySnap.exists() ? daySnap.data() : null;
                if (isLockedState(existing && existing.state)) {
                    return { alreadyLocked: true, dayState: normalizeDayState(existing) };
                }
                const version = (Number(existing && existing.version) || 0) + 1;
                const auditKey = lockAuditKey(ctx.dateStr, version);
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const snapRef = doc(db, finalSnapshotPath(ctx.dateStr, version));
                const [auditSnap, finalSnap] = await Promise.all([txn.get(auditRef), txn.get(snapRef)]);
                if (!finalSnap.exists()) {
                    txn.set(snapRef, {
                        ...buildSnapshot({ dateStr: ctx.dateStr, match: ctx.match, actor, at }),
                        totals: summary.totals, variances: summary.variances,
                        version
                    });
                }
                const dayDoc = buildDayDoc({
                    dateStr: ctx.dateStr, state: 'locked', version,
                    actor, at, previous: existing, summary
                });
                txn.set(dayRef, dayDoc);
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'lock', reason: 'Day locked',
                        actor, at, key: auditKey,
                        before: { state: (existing && existing.state) || 'checking', version: version - 1 },
                        after: { state: 'locked', version }
                    }));
                }
                return { locked: true, version, dayState: normalizeDayState(dayDoc) };
            });
        } catch (error) { throw wrap(error, 'Day could not be locked. Nothing was changed. Try again.'); }
    });
}

// Reopen a locked day. Admin only (plan + rules), reason required.
export async function reopenDay(ctx, reasonInput) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const plan = planReopen({ role: actor.role, dayState: ctx.dayState, reason: reasonInput });
    if (!plan.ok) throw new EodLockError(plan.error);
    const at = new Date().toISOString();
    return guard(`reopen_${ctx.dateStr}`, async () => {
        try {
            return await runTransaction(db, async (txn) => {
                const dayRef = doc(db, dayPath(ctx.dateStr));
                const daySnap = await txn.get(dayRef);
                const existing = daySnap.exists() ? daySnap.data() : null;
                if (!isLockedState(existing && existing.state)) {
                    throw new EodLockError('Day is not locked.');
                }
                const version = (Number(existing.version) || 0) + 1;
                const auditKey = reopenAuditKey(ctx.dateStr, version);
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const auditSnap = await txn.get(auditRef);
                const dayDoc = buildDayDoc({
                    dateStr: ctx.dateStr, state: 'reopened', version,
                    actor, at, previous: existing
                });
                txn.set(dayRef, dayDoc);
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'reopen', reason: plan.reason,
                        actor, at, key: auditKey,
                        before: { state: existing.state, version: version - 1 },
                        after: { state: 'reopened', version }
                    }));
                }
                return { reopened: true, version, dayState: normalizeDayState(dayDoc) };
            });
        } catch (error) { throw wrap(error, 'Day could not be reopened. Nothing was changed. Try again.'); }
    });
}
