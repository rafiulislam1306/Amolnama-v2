import { normalizeRole } from '../../utils/roles.js';
// src/features/eod/modify-store.js
//
// Phase 2 execution layer. Lazy-loaded by eod-ui.js only when a modify
// action is tapped, so flag OFF (and read-only review) never loads it.
//
// Order of operations for every change (Eric: perfect, reversible):
//   validate -> idempotency check (audit doc) -> fresh single-doc stale
//   check -> snapshot gate (must succeed before the first modify of the
//   day; permission-denied hard-blocks, nothing is touched) -> one
//   guarded Firestore transaction writing tx + audit (+ lazy touched
//   entry in the snapshot, + desk closing-snapshot invalidation for
//   historical days) atomically.
//
// Spark discipline: no listeners, no day refetch. Per action: ~2 single
// doc reads (audit + target tx), 1 snapshot read once per session, and
// 2-4 doc writes in one transaction. Re-check after a change is local
// (applyPlanToLocal + matchDay). History loads once, on tap, limit 50.
// Users are fetched once, only if an Add target agent has no entry that
// day to resolve identity from.
//
// Rules reality (undeployed firestore.rules): reconciliations/* is
// default-denied, so the snapshot gate blocks Modify until rules are
// extended + deployed (Eric's separate approval). Under those rules
// create-for-another-agent is Admin-only (actedByAdminUid); Manager /
// Owner Add would be denied and is surfaced, never silently retried.
// Modify/delete payloads mirror the existing edit/trash shapes
// (editHistory arrayUnion, no new top-level keys) so the manager branch
// of txUpdateAllowed applies. Live (old) rules may allow more; the
// client gates here never rely on that.

import {
    arrayUnion, collection, doc, getDoc, getDocs, limit, orderBy, query,
    serverTimestamp, setDoc
} from 'firebase/firestore';
import { db } from '../../config/firebase.js';
import { AppState } from '../../core/state.js';
import { generateReceiptNo, generateTxId, getStrictDate } from '../../utils/helpers.js';
import {
    guardEntryForTx, guardGroupForTx, isStockGuardError, runGuardedMutation
} from '../stock-guard-write.js';
import { isTransactionModifiable } from '../transactions.js';
import {
    auditCollectionPath, auditPath, buildAuditRecord, buildSnapshot, canModifyTx, catalogItemForCanonical,
    idempotencyKey, nextIdempotencyKey, permissionErrorMessage, planUndo,
    resolveAgent, snapshotGate, snapshotPath, splitForModify, staleCheck,
    SNAPSHOT_TOUCHED_MAX, touchedEntryState, undoKey, undoStaleCheck, validateReason
} from './modify.js';
import { canUseEod } from './eod-ui.js';

export class EodModifyError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'EodModifyError';
        this.code = code || 'eod-modify';
    }
}

const inFlight = new Set();
let usersCache = null;

export function currentActor() {
    return {
        uid: AppState.currentUser?.uid || null,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: normalizeRole(AppState.currentUserRole)
    };
}

function assertDayUnlocked(ctx) {
    if (ctx && ctx.locked) {
        throw new EodModifyError('Day locked. Admin must reopen first.');
    }
}

function assertCanModify(actor) {
    if (!actor.uid) throw new EodModifyError('Not signed in.');
    if (!canUseEod(actor.role)) {
        throw new EodModifyError('Admin, Manager or Owner only.');
    }
    if (AppState.isImpersonating) {
        throw new EodModifyError('Return to your Admin account first.');
    }
}

function wrapError(error, action) {
    if (error instanceof EodModifyError) return error;
    if (isStockGuardError(error)) {
        return new EodModifyError(
            `Blocked: ${error.message} Nothing changed.`,
            'stock-guard-insufficient');
    }
    return new EodModifyError(permissionErrorMessage(error, action), error?.code);
}

// Snapshot state is held by the UI per loaded day:
// { checked, exists, touched: Set<docId> }.
export async function ensureSnapshot(ctx) {
    const state = ctx.snapshotState;
    if (state.checked && state.exists) return { ok: true, created: false };
    const ref = doc(db, snapshotPath(ctx.dateStr));
    let snap;
    try {
        snap = await getDoc(ref);
    } catch (error) {
        const gate = snapshotGate({ exists: false, writeOk: false, error });
        throw new EodModifyError(gate.error, error?.code);
    }
    if (snap.exists()) {
        state.checked = true;
        state.exists = true;
        state.touched = new Set(Object.keys(snap.data()?.touched || {}));
        return { ok: true, created: false };
    }
    // First modify of the day: snapshot write must succeed BEFORE the
    // entry is touched. No parent reconciliations doc is written
    // (subcollection docs do not need one; saves a Spark write).
    try {
        await setDoc(ref, buildSnapshot({
            dateStr: ctx.dateStr, match: ctx.match,
            actor: ctx.actor, at: new Date().toISOString()
        }));
    } catch (error) {
        const gate = snapshotGate({ exists: false, writeOk: false, error });
        throw new EodModifyError(gate.error, error?.code);
    }
    state.checked = true;
    state.exists = true;
    state.touched = new Set();
    return { ok: true, created: true };
}

async function fetchUsersOnce() {
    if (usersCache) return usersCache;
    const snap = await getDocs(collection(db, 'users'));
    usersCache = snap.docs.map(d => ({ uid: d.id, ...(d.data() || {}) }));
    return usersCache;
}

// Resolve the Add target; users fetch only when the day has no entry
// for this agent (Spark: ~8 reads, once, cached).
export async function resolveAddAgent(ctx) {
    let resolved = resolveAgent(ctx.row, ctx.transactions, [], ctx.dateStr);
    if (!resolved.agentId) {
        const users = await fetchUsersOnce().catch(() => []);
        resolved = resolveAgent(ctx.row, ctx.transactions, users, ctx.dateStr);
    }
    return resolved;
}

// Returns { key, duplicateAudit } — duplicateAudit set when this exact
// change already landed and was not undone (double-tap / retry).
async function resolveKey(ctx, plan) {
    const base = idempotencyKey({ dateStr: ctx.dateStr, row: ctx.row, plan });
    const existing = await getDoc(doc(db, auditPath(ctx.dateStr, base)));
    if (!existing.exists()) return { key: base, duplicateAudit: null };
    const undo = await getDoc(doc(db, auditPath(ctx.dateStr, undoKey(base))));
    if (!undo.exists()) return { key: base, duplicateAudit: existing.data() };
    // Deliberate redo after undo: first free _rN suffix.
    const taken = [base];
    for (let n = 1; n < 100; n++) {
        const candidate = nextIdempotencyKey(base, taken);
        const snap = await getDoc(doc(db, auditPath(ctx.dateStr, candidate)));
        if (!snap.exists()) return { key: candidate, duplicateAudit: null };
        const candidateUndo = await getDoc(doc(db, auditPath(ctx.dateStr, undoKey(candidate))));
        if (!candidateUndo.exists()) return { key: candidate, duplicateAudit: snap.data() };
        taken.push(candidate);
    }
    throw new EodModifyError('Too many changes. Re-check.');
}

function editHistoryEntry({ plan, tx, reason, actor, key, newValues }) {
    return {
        editId: key,
        qty: plan.before.q, amount: plan.before.a,
        payment: tx?.payment || plan.payment || 'Cash',
        cashAmt: plan.before.c ?? tx?.cashAmt ?? 0,
        mfsAmt: plan.before.m ?? tx?.mfsAmt ?? 0,
        newValues,
        eod: { act: plan.action, reason, key, byUid: actor.uid },
        editedAt: new Date().toISOString(),
        editedBy: actor.name, editedByUid: actor.uid
    };
}

function guardGroup(shape, entry, historical) {
    return guardGroupForTx(shape, entry, {
        // Spark: reconcile re-queries the whole desk-day (30-60 reads).
        // Historical corrections already allow negative floors (same as
        // existing edit/delete), so reconciliation cannot change the
        // outcome there; keep it only for same-day EOD where floors bite.
        reconcile: !historical,
        allowNegativeStock: historical,
        allowNegativeCash: historical,
        allowNegativeMfs: historical
    });
}

function deskInvalidation(txn, deskId, historical, actor) {
    if (!historical || !deskId || deskId === 'Admin' || deskId === 'null') return;
    txn.set(doc(db, 'desks', deskId), {
        closingSnapshotValid: false,
        closingSnapshotInvalidatedAt: serverTimestamp(),
        closingSnapshotInvalidatedByUid: actor.uid
    }, { merge: true });
}

// Lazy touched-entry record, merged into the snapshot in the same
// transaction as the change itself (atomic; skipped on repeat touches).
// The touched set is updated only after the transaction commits:
// Firestore may retry the write callback, and mutating the set inside
// it would drop the merge on retry.
function touchedMerge(txn, ctx, tx) {
    if (!tx?.docId || ctx.snapshotState.touched.has(tx.docId)) return;
    if (ctx.snapshotState.touched.size >= SNAPSHOT_TOUCHED_MAX) {
        // Rules cap the touched map; fail before any write so the
        // entry is never changed without its before-state saved.
        throw new EodModifyError(
            'Day snapshot is full. Nothing changed. Admin: check Day Close.',
            'snapshot-touched-full');
    }
    txn.set(doc(db, snapshotPath(ctx.dateStr)),
        { touched: { [tx.docId]: touchedEntryState(tx) } }, { merge: true });
}

async function freshTx(docId) {
    const snap = await getDoc(doc(db, 'transactions', docId));
    return snap.exists() ? { ...snap.data(), docId: snap.id } : null;
}

// Execute one validated plan. ctx: { dateStr, row, match, transactions,
// snapshotState, actor }. Returns { key, txDocId, audit, createdTx?,
// duplicate? }.
export async function executePlan(ctx, plan, reasonInput) {
    const actor = ctx.actor || currentActor();
    assertCanModify(actor);
    assertDayUnlocked(ctx);
    if (!plan?.ok) throw new EodModifyError(plan?.error || 'Invalid change.');
    const reasonCheck = validateReason(reasonInput);
    if (!reasonCheck.ok) throw new EodModifyError(reasonCheck.error);
    const reason = reasonCheck.reason;
    const historical = ctx.dateStr !== getStrictDate();
    const at = new Date().toISOString();

    const { key, duplicateAudit } = await resolveKey(ctx, plan).catch(e => { throw wrapError(e, plan.action); });
    if (duplicateAudit) return { key, txDocId: duplicateAudit.tx, audit: duplicateAudit, duplicate: true };
    if (inFlight.has(key)) throw new EodModifyError('Saving…');
    inFlight.add(key);
    try {
        let tx = null;
        let createdTx = null;
        let writeTx;
        let group = null;

        if (plan.action === 'add') {
            const item = catalogItemForCanonical(plan.item, AppState.globalCatalog);
            if (!item) {
                throw new EodModifyError(`"${plan.item}" has no app catalog item. Add is blocked; add it to the catalog first.`);
            }
            const agent = await resolveAddAgent(ctx);
            if (!agent.agentId) {
                throw new EodModifyError(`Agent account for ${plan.agent} not found. Add is blocked so the entry is never stamped to the wrong agent.`);
            }
            const docId = `tx_${key}`;
            const existingTx = await freshTx(docId).catch(e => { throw wrapError(e, 'add'); });
            if (existingTx) return { key, txDocId: docId, audit: null, duplicate: true, createdTx: existingTx };
            createdTx = {
                id: generateTxId(), clientTxId: key, docId,
                receiptNo: generateReceiptNo(),
                type: item.type, name: item.name, trackAs: item.trackAs, cat: item.cat,
                amount: plan.amount, qty: plan.qty, payment: plan.payment,
                cashAmt: plan.cashAmt, mfsAmt: plan.mfsAmt, isDeleted: false,
                // Report has no entry time at aggregate level; stamp the
                // correction time and flag it, never invent a sale time.
                time: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
                dateStr: ctx.dateStr,
                // Agent's desk/session that day when present (stock guard
                // then applies to that session); otherwise null and the
                // entry is unguarded — it still counts in matching and
                // reports, but no drawer stock/cash moves.
                deskId: agent.deskId, sessionId: agent.sessionId,
                agentId: agent.agentId, agentName: agent.agentName,
                actedByAdminUid: actor.uid, actedByAdminName: actor.name,
                eodCorrection: true, eodKey: key, eodReason: reason,
                timestamp: serverTimestamp()
            };
            plan = { ...plan, txDocId: docId };
            group = guardGroup(createdTx, guardEntryForTx(createdTx), historical);
            writeTx = (txn) => txn.set(doc(db, 'transactions', docId), createdTx);
        } else {
            tx = await freshTx(plan.txDocId).catch(e => { throw wrapError(e, plan.action); });
            const stale = staleCheck(plan, tx);
            if (!stale.ok) throw new EodModifyError(stale.error);
            const can = canModifyTx(tx, { role: actor.role, uid: actor.uid });
            if (!can.ok) throw new EodModifyError(can.error);
            if (!isTransactionModifiable(tx, plan.action === 'delete' ? 'delete' : 'edit')) {
                throw new EodModifyError('Entry cannot change.');
            }
            if (plan.action === 'modify') {
                const payload = {
                    qty: plan.qty, amount: plan.amount, payment: plan.payment,
                    cashAmt: plan.cashAmt, mfsAmt: plan.mfsAmt, isEdited: true,
                    editHistory: arrayUnion(editHistoryEntry({
                        plan, tx, reason, actor, key,
                        newValues: {
                            qty: plan.qty, amount: plan.amount, payment: plan.payment,
                            cashAmt: plan.cashAmt, mfsAmt: plan.mfsAmt
                        }
                    }))
                };
                const shape = { ...tx, ...payload, isDeleted: false };
                group = guardGroup(shape, guardEntryForTx(shape), historical);
                writeTx = (txn) => txn.update(doc(db, 'transactions', tx.docId), payload);
            } else { // delete: soft delete, Trash semantics, existing shape
                const payload = {
                    isDeleted: true, deletedBy: actor.name,
                    deletedByUid: actor.uid, deletedAt: new Date().toString(),
                    editHistory: arrayUnion(editHistoryEntry({
                        plan, tx, reason, actor, key,
                        newValues: { isDeleted: true }
                    }))
                };
                group = guardGroup(tx, guardEntryForTx({ ...tx, isDeleted: true }), historical);
                writeTx = (txn) => txn.update(doc(db, 'transactions', tx.docId), payload);
            }
        }

        // Snapshot gate: after validation, before any entry write.
        await ensureSnapshot({ ...ctx, actor });

        const audit = buildAuditRecord({
            dateStr: ctx.dateStr, plan, reason, actor,
            txDocId: plan.txDocId, key, at
        });
        const deskId = createdTx ? createdTx.deskId : tx?.deskId;
        try {
            await runGuardedMutation({
                groups: group ? [group] : [],
                write: (txn) => {
                    writeTx(txn);
                    txn.set(doc(db, auditPath(ctx.dateStr, key)), audit);
                    if (tx) touchedMerge(txn, ctx, tx);
                    deskInvalidation(txn, deskId, historical, actor);
                }
            });
        } catch (error) {
            throw wrapError(error, plan.action);
        }
        if (tx) ctx.snapshotState.touched.add(tx.docId);
        AppState.needsRender.desk = true;
        AppState.needsRender.report = true;
        AppState.needsRender.floor = true;
        const localCreated = createdTx ? { ...createdTx, timestamp: null } : null;
        return { key, txDocId: plan.txDocId, audit, createdTx: localCreated, plan };
    } finally {
        inFlight.delete(key);
    }
}

// Undo one audit record. Reason optional (default "Undo").
export async function executeUndo(ctx, audit, reasonInput) {
    const actor = ctx.actor || currentActor();
    assertCanModify(actor);
    assertDayUnlocked(ctx);
    const plan = planUndo(audit);
    if (!plan.ok) throw new EodModifyError(plan.error);
    const reasonCheck = validateReason(reasonInput, { required: false });
    if (!reasonCheck.ok) throw new EodModifyError(reasonCheck.error);
    const reason = reasonCheck.reason;
    const key = undoKey(audit.key);
    const historical = ctx.dateStr !== getStrictDate();
    const at = new Date().toISOString();

    const existingUndo = await getDoc(doc(db, auditPath(ctx.dateStr, key)))
        .catch(e => { throw wrapError(e, 'undo'); });
    if (existingUndo.exists()) throw new EodModifyError('Already undone.');
    if (inFlight.has(key)) throw new EodModifyError('Saving…');
    inFlight.add(key);
    try {
        const tx = await freshTx(plan.txDocId).catch(e => { throw wrapError(e, 'undo'); });
        const stale = undoStaleCheck(audit, tx);
        if (!stale.ok) throw new EodModifyError(stale.error);
        const can = canModifyTx(
            plan.inverse === 'restore' ? { ...tx, isDeleted: false } : tx,
            { role: actor.role, uid: actor.uid });
        if (!can.ok) throw new EodModifyError(can.error);
        if (plan.inverse !== 'restore'
            && !isTransactionModifiable(tx, plan.inverse === 'delete' ? 'delete' : 'edit')) {
            throw new EodModifyError('Entry cannot change.');
        }

        let payload;
        let shape;
        if (plan.inverse === 'delete') {
            payload = {
                isDeleted: true, deletedBy: actor.name,
                deletedByUid: actor.uid, deletedAt: new Date().toString(),
                editHistory: arrayUnion(editHistoryEntry({
                    plan, tx, reason, actor, key, newValues: { isDeleted: true }
                }))
            };
            shape = { ...tx, isDeleted: true };
        } else if (plan.inverse === 'restore') {
            payload = {
                isDeleted: false, isRestored: true, restoredBy: actor.name,
                restoredByUid: actor.uid, restoredAt: new Date().toString(),
                editHistory: arrayUnion(editHistoryEntry({
                    plan, tx, reason, actor, key, newValues: { isDeleted: false }
                }))
            };
            shape = { ...tx, isDeleted: false };
        } else { // modify back to before-values, split included
            const cashAmt = plan.restore.c === undefined
                ? splitForModify(tx, plan.restore.a).cashAmt
                : plan.restore.c;
            const mfsAmt = Math.round((plan.restore.a - cashAmt) * 100) / 100;
            const payment = cashAmt > 0 && mfsAmt > 0 ? 'Split' : mfsAmt > 0 ? 'MFS' : 'Cash';
            payload = {
                qty: plan.restore.q, amount: plan.restore.a, payment,
                cashAmt, mfsAmt, isEdited: true,
                editHistory: arrayUnion(editHistoryEntry({
                    plan, tx, reason, actor, key,
                    newValues: {
                        qty: plan.restore.q, amount: plan.restore.a,
                        payment, cashAmt, mfsAmt
                    }
                }))
            };
            shape = { ...tx, ...payload, isDeleted: false };
        }
        const group = guardGroup(shape, guardEntryForTx(shape), historical);

        await ensureSnapshot({ ...ctx, actor });
        const undoAudit = buildAuditRecord({
            dateStr: ctx.dateStr, plan, reason, actor,
            txDocId: plan.txDocId, key, at, undoOf: audit.key
        });
        try {
            await runGuardedMutation({
                groups: group ? [group] : [],
                write: (txn) => {
                    txn.update(doc(db, 'transactions', tx.docId), payload);
                    txn.set(doc(db, auditPath(ctx.dateStr, key)), undoAudit);
                    touchedMerge(txn, ctx, tx);
                    deskInvalidation(txn, tx.deskId, historical, actor);
                }
            });
        } catch (error) {
            throw wrapError(error, 'undo');
        }
        ctx.snapshotState.touched.add(tx.docId);
        AppState.needsRender.desk = true;
        AppState.needsRender.report = true;
        AppState.needsRender.floor = true;
        return { key, txDocId: plan.txDocId, audit: undoAudit, plan };
    } finally {
        inFlight.delete(key);
    }
}

// History: one bounded read batch, only when the user opens it.
export async function loadHistory(dateStr) {
    const snap = await getDocs(query(
        collection(db, auditCollectionPath(dateStr)),
        orderBy('at', 'desc'), limit(50)));
    return snap.docs.map(d => ({ ...d.data(), key: d.id }));
}
