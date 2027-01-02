import { normalizeRole } from '../../utils/roles.js';
// src/features/eod/submit-store.js
//
// Phase 4 execution: Final Submit + submitted-day Reopen.
// Lazy-loaded only when Final Submit / Reopen is tapped on a submitted
// day. Flag OFF never loads this module.
//
// Order of operations (no half-states, Eric: perfect / no error):
// 1. Checklist + payload validated locally (hard blocks).
// 2. ONE Firestore transaction locks the day (final snapshot +
//    submission record 'pending' + day doc -> locked with submitId +
//    audit). From here entries cannot change, so the payload cannot
//    drift while the Sheet write is in flight.
// 3. POST to the Apps Script endpoint (text/plain: no CORS preflight).
//    The script validates, backs up the workbook once, records prior
//    cells, writes only input cells, logs, returns read-back proof.
//    Same submitId retry is idempotent on the script side.
// 4. Read-back proof verified against the payload. Match: ONE
//    transaction marks submission 'verified', appends sheet_log, day
//    doc -> submitted, audit. Mismatch/failure: submission 'failed',
//    sheet_log/audit record the attempt, day STAYS LOCKED, visible
//    error, retry or Admin Reopen (reversal) are the only paths.
// 5. Reopen (Admin only): endpoint reversal restores prior Sheet cells
//    first; only then does Firestore unlock. Endpoint failure = day
//    stays locked/submitted, nothing silently unlocks.
//
// Spark: submit ~6 reads / 7 writes total (+1 write first day doc),
// reopen ~4 reads / 4 writes, no listeners, no day refetch. The
// endpoint URL + secret come from global_private/eod via AppState and are
// never logged or shown in any message.

import { doc, getDoc, runTransaction, setDoc } from 'firebase/firestore';
import { db } from '../../config/firebase.js';
import { AppState } from '../../core/state.js';
import { auditPath, buildSnapshot } from './modify.js';
import {
    buildDayDoc, buildDaySummary, buildLockAudit, canReopenDay, dayPath,
    finalSnapshotPath, isLockedState, normalizeDayState, reopenAuditKey,
    validateReason
} from './lock.js';
import {
    buildReversalPayload, buildSheetLogDoc, buildSubmissionDoc,
    buildSubmitPayload, canSubmitDay, endpointConfig, sheetLogPath,
    submissionPath, submitChecklist, submitVersion, validatePayload,
    verifyProof
} from './submit.js';

export class EodSubmitError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'EodSubmitError';
        this.code = code || 'eod-submit';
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
    if (!actor.uid) throw new EodSubmitError('Not signed in.');
    if (AppState.isImpersonating) {
        throw new EodSubmitError('Return to your Admin account first.');
    }
}

function wrap(error, fallback) {
    if (error instanceof EodSubmitError) return error;
    const code = String(error?.code || '');
    if (code.includes('permission-denied')) {
        return new EodSubmitError('Blocked by rules. Nothing changed.', code);
    }
    if (code.includes('unavailable') || code.includes('network')) {
        return new EodSubmitError('Connection problem. Nothing changed.', code);
    }
    return new EodSubmitError(fallback || 'Could not save. Nothing changed.', code);
}

async function guard(key, fn) {
    if (inFlight.has(key)) throw new EodSubmitError('Saving…');
    inFlight.add(key);
    try { return await fn(); } finally { inFlight.delete(key); }
}

// POST JSON as text/plain (simple request: no CORS preflight, which
// Apps Script web apps cannot answer). Timeout is visible, never a
// silent hang. The secret travels only in this request body.
export async function postEndpoint(config, payload, {
    fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
    timeoutMs = 120000
} = {}) {
    if (!fetchImpl) throw new EodSubmitError('Network unavailable.');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let response;
    try {
        response = await fetchImpl(config.url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ ...payload, secret: config.secret }),
            ...(controller ? { signal: controller.signal } : {})
        });
    } catch (error) {
        if (error && error.name === 'AbortError') {
            throw new EodSubmitError(
                'Sheet timed out. Retry Final Submit — safe to repeat.');
        }
        throw new EodSubmitError(
            'Sheet unreachable. Check connection, retry — safe to repeat.');
    } finally {
        if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') {
        throw new EodSubmitError(
            'Sheet reply unreadable. Retry — safe to repeat.');
    }
    if (data.ok !== true) {
        // Surface the endpoint's specific reason, never the secret.
        let reason = String(data.error || 'unknown error');
        if (config.secret) reason = reason.split(config.secret).join('[hidden]');
        throw new EodSubmitError(
            `Sheet endpoint rejected the submit: ${reason.slice(0, 200)}`);
    }
    return data;
}

function submitSummary(payload, match, aggregate, variances, sheetStatus) {
    const base = buildDaySummary({ match, aggregate, variances });
    return {
        ...base,
        submitId: payload.submitId,
        quantitiesHash: payload.quantitiesHash,
        quantities: [
            ...payload.products.map(p => ({ section: 'products', name: p.name, qty: p.qty })),
            ...payload.services.map(s => ({ section: 'services', name: s.name, qty: s.qty })),
            ...payload.devices.map(d => ({
                section: 'devices', name: d.item, qty: d.qty, price: d.price
            }))
        ].slice(0, 500),
        handovers: payload.handovers.map(h => ({ name: h.name, amount: h.amount })),
        mysimQty: payload.mysimQty,
        totals: { ...base.totals, ...payload.totals },
        sheet: { tab: payload.tab, status: sheetStatus },
        result: { ...base.result, ersAmount: payload.ersAmount }
    };
}

// Final Submit. ctx: { dateStr, match, aggregate, proof, unmappedItems,
// variances, transactions, dayState, actor?, config?, fetchImpl? }
export async function finalSubmit(ctx) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    if (!canSubmitDay(actor.role)) {
        throw new EodSubmitError('Admin, Manager or Owner only.');
    }
    const config = ctx.config || endpointConfig(AppState);
    const version = submitVersion(ctx.dayState);
    const { payload, errors: payloadBuildErrors, sheetUnmapped } = buildSubmitPayload({
        dateStr: ctx.dateStr, match: ctx.match,
        transactions: ctx.transactions || [], version,
        handoverSummary: ctx.handoverSummary || null
    });
    // Active workbook governs destination. Rolled back to Dec,
    // a Jan submit must block here — never silently write Jan.
    let activeMonthKey = ctx.activeMonthKey;
    if (activeMonthKey === undefined) {
        try {
            const { loadActiveMonthKey } = await import('../month-setup-store.js');
            activeMonthKey = await loadActiveMonthKey();
        } catch (_) {
            throw new EodSubmitError(
                'Could not check the Active sheet. Nothing was written.');
        }
    }
    if (activeMonthKey) {
        const { activeMonthGuard } = await import('../month-setup.js');
        const guardError = activeMonthGuard(payload.dateKey, activeMonthKey);
        if (guardError) throw new EodSubmitError(guardError);
        payload.targetMonthKey = activeMonthKey;
    }
    const payloadErrors = [...payloadBuildErrors, ...validatePayload(payload)];
    const checklist = submitChecklist({
        match: ctx.match, proof: ctx.proof,
        unmappedItems: ctx.unmappedItems || [], variances: ctx.variances || [],
        dayState: ctx.dayState, config, payload, payloadErrors, sheetUnmapped,
        handoverSummary: ctx.handoverSummary || null
    });
    if (checklist.alreadySubmitted) {
        return { alreadySubmitted: true, dayState: ctx.dayState, payload };
    }
    if (!checklist.ok) {
        const failed = checklist.items.find(i => !i.ok);
        throw new EodSubmitError(
            (failed && failed.detail) || 'Checklist incomplete. Cannot submit yet.');
    }

    return guard(`submit_${payload.submitId}`, async () => {
        const at = new Date().toISOString();
        const summary = submitSummary(
            payload, ctx.match, ctx.aggregate, ctx.variances || [], 'pending');
        const dayRef = doc(db, dayPath(ctx.dateStr));
        const submissionRef = doc(db, submissionPath(ctx.dateStr, payload.submitId));

        // Rules: day doc creates only as open/checking (same as lock).
        try {
            const pre = await getDoc(dayRef);
            if (!pre.exists()) {
                await setDoc(dayRef, buildDayDoc({
                    dateStr: ctx.dateStr, state: 'checking', version: 0,
                    actor, at, summary: { variances: summary.variances }
                }));
            }
        } catch (error) { throw wrap(error); }

        // Step 2: lock + pending submission, atomically.
        let prepared;
        try {
            prepared = await runTransaction(db, async (txn) => {
                const snapRef = doc(db, finalSnapshotPath(ctx.dateStr, version));
                const auditKey = `submit_${payload.submitId}`;
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const [daySnap, subSnap, snapSnap, auditSnap] = await Promise.all([
                    txn.get(dayRef), txn.get(submissionRef),
                    txn.get(snapRef), txn.get(auditRef)
                ]);
                const existing = daySnap.exists() ? daySnap.data() : null;
                if (existing && existing.state === 'submitted') {
                    if (existing.submitId === payload.submitId) {
                        return { alreadySubmitted: true, dayState: normalizeDayState(existing) };
                    }
                    throw new EodSubmitError('Already submitted. Admin can reopen.');
                }
                if (isLockedState(existing && existing.state)
                    && existing.submitId && existing.submitId !== payload.submitId) {
                    throw new EodSubmitError(
                        'Locked · Pending Submit. Retry, or Admin reopen.');
                }
                const existingVersion = Number(existing && existing.version) || 0;
                const expected = isLockedState(existing && existing.state)
                    ? Math.max(1, existingVersion) : existingVersion + 1;
                if (expected !== version) {
                    throw new EodSubmitError('Day state changed. Re-upload report.');
                }
                if (subSnap.exists()) {
                    const sub = subSnap.data();
                    if (sub.quantitiesHash !== payload.quantitiesHash) {
                        throw new EodSubmitError('Submit record differs. Admin check needed.');
                    }
                    if (sub.status === 'reversed') {
                        throw new EodSubmitError('Submit reversed. Re-upload report, submit again.');
                    }
                    if (sub.status === 'verified') {
                        return { alreadySubmitted: true, dayState: normalizeDayState(existing) };
                    }
                } else {
                    txn.set(submissionRef, buildSubmissionDoc({
                        payload, actor, at, variances: ctx.variances || []
                    }));
                }
                if (!snapSnap.exists()) {
                    txn.set(snapRef, {
                        ...buildSnapshot({ dateStr: ctx.dateStr, match: ctx.match, actor, at }),
                        totals: summary.totals, variances: summary.variances, version
                    });
                }
                const dayDoc = buildDayDoc({
                    dateStr: ctx.dateStr, state: 'locked', version,
                    actor, at, previous: existing, summary
                });
                txn.set(dayRef, dayDoc);
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'submit', reason: 'Final Submit started',
                        actor, at, key: auditKey,
                        before: { state: (existing && existing.state) || 'checking', version: existingVersion },
                        after: { state: 'locked', version, submitId: payload.submitId }
                    }));
                }
                return { dayState: normalizeDayState(dayDoc) };
            });
        } catch (error) { throw wrap(error); }
        if (prepared.alreadySubmitted) {
            return { alreadySubmitted: true, dayState: prepared.dayState, payload };
        }

        // Steps 3-4: endpoint write + read-back verification.
        let proof;
        try {
            proof = await postEndpoint(config, { ...payload, by: actor.name },
                { fetchImpl: ctx.fetchImpl });
            const verification = verifyProof(payload, proof);
            if (!verification.ok) {
                throw new EodSubmitError(
                    `Sheet read-back does not match: ${verification.mismatches[0]} `
                    + 'Day locked. Retry, or Admin reopen.');
            }
        } catch (error) {
            // Record the failed attempt; day stays locked. Recording
            // failure is appended to the message, never hidden.
            let recordNote = '';
            try {
                await recordSubmitFailure(ctx, payload, actor, error, proof || null);
            } catch (_) {
                recordNote = ' (Failure record could not be saved; day is still locked.)';
            }
            const message = error instanceof EodSubmitError
                ? error.message : 'Final Submit failed. Day stays locked.';
            throw new EodSubmitError(
                message.includes('locked') ? message + recordNote
                    : `${message} Day stays locked; retry is safe.${recordNote}`);
        }

        // Verified: submission + sheet_log + submitted day + audit, atomically.
        const verifiedAt = new Date().toISOString();
        try {
            const dayState = await runTransaction(db, async (txn) => {
                const logRef = doc(db, sheetLogPath(ctx.dateStr, `${payload.submitId}_write`));
                const auditKey = `sheet-write_${payload.submitId}`;
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const [daySnap, logSnap, auditSnap] = await Promise.all([
                    txn.get(dayRef), txn.get(logRef), txn.get(auditRef)
                ]);
                const existing = daySnap.exists() ? daySnap.data() : null;
                txn.update(submissionRef, {
                    status: 'verified',
                    sheetProof: {
                        quantitiesHash: proof.quantitiesHash, tab: payload.tab,
                        duplicate: Boolean(proof.duplicate),
                        backup: String(proof.backup || '').slice(0, 120)
                    },
                    verifiedAt, updatedAt: verifiedAt, error: ''
                });
                if (!logSnap.exists()) {
                    txn.set(logRef, buildSheetLogDoc({
                        dateStr: ctx.dateStr, act: 'sheet-write',
                        payload, proof, actor, at: verifiedAt
                    }));
                }
                const dayDoc = buildDayDoc({
                    dateStr: ctx.dateStr, state: 'submitted', version,
                    actor, at: verifiedAt, previous: existing,
                    summary: submitSummary(
                        payload, ctx.match, ctx.aggregate,
                        ctx.variances || [], 'verified')
                });
                txn.set(dayRef, dayDoc);
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'sheet-write',
                        reason: 'Sheet write verified', actor, at: verifiedAt,
                        key: auditKey,
                        before: { state: 'locked', version },
                        after: { state: 'submitted', version, submitId: payload.submitId }
                    }));
                }
                return normalizeDayState(dayDoc);
            });
            return { submitted: true, duplicate: Boolean(proof.duplicate), dayState, payload, proof };
        } catch (error) {
            throw wrap(error,
                'Sheet verified, state not saved. '
                + 'Day locked; retry — safe to repeat.');
        }
    });
}

async function recordSubmitFailure(ctx, payload, actor, error, proof) {
    const at = new Date().toISOString();
    const submissionRef = doc(db, submissionPath(ctx.dateStr, payload.submitId));
    const logId = `${payload.submitId}_verify_${at.replace(/[^0-9]/g, '').slice(0, 14)}`;
    const logRef = doc(db, sheetLogPath(ctx.dateStr, logId));
    const auditKey = `sheet-verify_${logId}`;
    const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
    await runTransaction(db, async (txn) => {
        const auditSnap = await txn.get(auditRef);
        txn.update(submissionRef, {
            status: 'failed',
            error: String(error?.message || 'Submit failed').slice(0, 300),
            updatedAt: at
        });
        txn.set(logRef, buildSheetLogDoc({
            dateStr: ctx.dateStr, act: 'sheet-verify', payload,
            proof: proof || { ok: false, cells: [] }, actor, at
        }));
        if (!auditSnap.exists()) {
            txn.set(auditRef, buildLockAudit({
                dateStr: ctx.dateStr, act: 'sheet-verify',
                reason: 'Sheet verification failed', actor, at, key: auditKey,
                before: { state: 'locked', version: payload.version },
                after: { state: 'locked', version: payload.version, submitId: payload.submitId }
            }));
        }
    });
}

// Reopen a submitted (or locked-with-pending-submit) day. Admin only.
// Endpoint reversal restores prior Sheet cells BEFORE Firestore unlock;
// any endpoint failure leaves the day locked/submitted.
export async function reopenSubmittedDay(ctx, reasonInput) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    if (!canReopenDay(actor.role)) {
        throw new EodSubmitError('Admin only.');
    }
    const reasonCheck = validateReason(reasonInput);
    if (!reasonCheck.ok) throw new EodSubmitError(reasonCheck.error);
    const config = ctx.config || endpointConfig(AppState);
    if (!config.configured) throw new EodSubmitError(config.error);

    return guard(`reopen-submit_${ctx.dateStr}`, async () => {
        const dayRef = doc(db, dayPath(ctx.dateStr));
        let existing;
        try {
            const snap = await getDoc(dayRef);
            existing = snap.exists() ? snap.data() : null;
        } catch (error) { throw wrap(error, 'Could not load day state.'); }
        if (!isLockedState(existing && existing.state) || !existing.submitId) {
            throw new EodSubmitError('No Sheet submit to reverse.');
        }
        const submitId = existing.submitId;
        const reversal = buildReversalPayload({
            dateStr: ctx.dateStr, submitId, reason: reasonCheck.reason,
            expectWritten: existing.state === 'submitted'
        });
        const proof = await postEndpoint(config, { ...reversal, by: actor.name },
            { fetchImpl: ctx.fetchImpl });
        if (proof.submitId !== submitId) {
            throw new EodSubmitError(
                'Reversal proof mismatch. Day locked.');
        }

        const at = new Date().toISOString();
        const version = (Number(existing.version) || 0) + 1;
        const submissionRef = doc(db, submissionPath(ctx.dateStr, submitId));
        try {
            const dayState = await runTransaction(db, async (txn) => {
                const logRef = doc(db, sheetLogPath(ctx.dateStr, `${submitId}_reversal`));
                const auditKey = reopenAuditKey(ctx.dateStr, version);
                const auditRef = doc(db, auditPath(ctx.dateStr, auditKey));
                const [daySnap, subSnap, logSnap, auditSnap] = await Promise.all([
                    txn.get(dayRef), txn.get(submissionRef),
                    txn.get(logRef), txn.get(auditRef)
                ]);
                const current = daySnap.exists() ? daySnap.data() : null;
                if (!isLockedState(current && current.state)
                    || current.submitId !== submitId) {
                    throw new EodSubmitError('Day state changed. Reload.');
                }
                if (subSnap.exists() && subSnap.data().status !== 'reversed') {
                    txn.update(submissionRef, {
                        status: 'reversed',
                        reversedBy: { uid: actor.uid, name: actor.name, role: actor.role },
                        reversedAt: at, updatedAt: at
                    });
                }
                if (!logSnap.exists()) {
                    txn.set(logRef, buildSheetLogDoc({
                        dateStr: ctx.dateStr, act: 'sheet-reversal',
                        payload: {
                            submitId, quantitiesHash: current.quantitiesHash || '',
                            tab: (current.sheet && current.sheet.tab) || reversal.tab
                        },
                        proof, actor, at
                    }));
                }
                const dayDoc = buildDayDoc({
                    dateStr: ctx.dateStr, state: 'reopened', version,
                    actor, at, previous: current,
                    summary: {
                        submitId: '', quantitiesHash: '',
                        sheet: { tab: reversal.tab, status: 'reversed' }
                    }
                });
                txn.set(dayRef, dayDoc);
                if (!auditSnap.exists()) {
                    txn.set(auditRef, buildLockAudit({
                        dateStr: ctx.dateStr, act: 'reopen', reason: reasonCheck.reason,
                        actor, at, key: auditKey,
                        before: { state: current.state, version: version - 1, submitId },
                        after: { state: 'reopened', version }
                    }));
                }
                return normalizeDayState(dayDoc);
            });
            return { reopened: true, version, dayState, proof };
        } catch (error) {
            throw wrap(error,
                'Sheet restored, day still locked. '
                + 'Retry Reopen — safe to repeat.');
        }
    });
}
