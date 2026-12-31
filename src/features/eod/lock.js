// src/features/eod/lock.js
//
// Pure Phase 3 day-lock logic: checklist, accepted variances, day-state
// shapes, lock/reopen plans. No DOM, no Firestore. Execution lives in
// ./lock-store.js (lazy-loaded only when a lock action is tapped or the
// day state is read; flag OFF never loads it).
//
// Rules schema (published, future-proofed): reconciliations/{YYYY-MM-DD}
// state machine open -> checking -> submitted/locked -> reopened
// (leaving locked is Admin-only in rules) -> checking -> locked v+1.
// Final snapshot per lock version at snapshots/submit_<date>_<version>
// (the `final` snapshot is immutable in rules, so each version gets its
// own). Audit acts: lock / reopen / accept-variance, append-only.
//
// Spark: day state is ONE doc read (cached per date in the UI);
// lock = 1 transaction (3 reads, 3 writes); reopen = 1 transaction
// (2 reads, 2 writes); accept variance = 1 transaction (1 read, 2 writes).

// Local copies of tiny helpers (not imported from modify.js: that would
// pull modify+matching into the main bundle; they stay lazy chunks).
export function dateKeyOf(dateStr) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(dateStr || '').trim());
    return m ? `${m[3]}-${m[2]}-${m[1]}` : String(dateStr || '').replace(/\//g, '-');
}
export function round2(value) {
    const n = Number(value) || 0;
    const sign = n < 0 ? -1 : 1;
    return sign * Math.round((Math.abs(n) + 1e-9) * 100) / 100;
}
export function validateReason(reason) {
    const text = String(reason || '').trim().replace(/\s+/g, ' ');
    if (!text) return { ok: false, error: 'Reason is required.' };
    if (text.length < 3) return { ok: false, error: 'Reason is too short (minimum 3 characters).' };
    if (text.length > 120) return { ok: false, error: 'Reason is too long (maximum 120 characters).' };
    return { ok: true, reason: text };
}

export const LOCKED_STATES = ['submitted', 'locked'];
export const isLockedState = (state) => LOCKED_STATES.includes(state);
export const EOD_LOCK_ROLES = ['admin', 'manager', 'owner', 'center_manager'];

export function canLockDay(role) {
    return EOD_LOCK_ROLES.includes(String(role || '').toLowerCase());
}
// Reopen is Admin (Rafi) only — Eric's decision, also enforced in rules.
export function canReopenDay(role) {
    return String(role || '').toLowerCase() === 'admin';
}

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

// --- Accepted variances -----------------------------------------------------
// A variance acceptance is bound to the exact row values seen. If any
// entry changes afterwards, the key no longer matches and the difference
// is unresolved again — acceptance can never silently cover new numbers.
export function varianceKey(row) {
    if (!row) return '';
    return [
        String(row.agent || '').toLowerCase(), row.item || '', row.status || '',
        `rq${num(row.reportQty)}`, `ra${round2(num(row.reportAmount))}`,
        `aq${num(row.appQty)}`, `aa${round2(num(row.appAmount))}`
    ].join('|');
}

export function buildVariance({ row, reason, actor, at } = {}) {
    return {
        key: varianceKey(row),
        agent: row.agent, item: row.item, status: row.status,
        rq: num(row.reportQty), ra: round2(num(row.reportAmount)),
        aq: num(row.appQty), aa: round2(num(row.appAmount)),
        reason, by: { uid: actor.uid, name: actor.name, role: actor.role }, at
    };
}

// Differences not covered by an accepted variance.
export function unresolvedDifferences(match, variances = []) {
    const accepted = new Set((variances || []).map(v => v && v.key));
    return ((match && match.differences) || []).filter(r => !accepted.has(varianceKey(r)));
}
export function acceptedCount(match, variances = []) {
    const accepted = new Set((variances || []).map(v => v && v.key));
    return ((match && match.differences) || []).filter(r => accepted.has(varianceKey(r))).length;
}

// --- Pre-lock checklist -------------------------------------------------------
// Hard blocks: unresolved differences, unbalanced file proof, unmapped
// items. Final snapshot is written inside the lock transaction, so a
// snapshot failure blocks the lock atomically (nothing half-locks).
export function lockChecklist({ match, proof, unmappedItems = [], variances = [], dayState = null } = {}) {
    const unresolved = unresolvedDifferences(match, variances);
    const items = [
        {
            id: 'proof', label: 'Report balanced',
            ok: Boolean(proof && proof.balanced),
            detail: proof && proof.balanced ? '' : 'File check failed. Re-upload the report.'
        },
        {
            id: 'differences', label: 'Differences resolved',
            ok: unresolved.length === 0,
            detail: unresolved.length
                ? `${unresolved.length} unresolved. Fix or accept each with a reason.` : ''
        },
        {
            id: 'unmapped', label: 'Items mapped',
            ok: !(unmappedItems || []).length,
            detail: (unmappedItems || []).length
                ? `Unmapped: ${unmappedItems.join(', ')}` : ''
        },
        {
            id: 'snapshot', label: 'Final snapshot on lock',
            ok: true, detail: ''
        }
    ];
    const alreadyLocked = isLockedState(dayState && dayState.state);
    return {
        items,
        unresolved,
        accepted: acceptedCount(match, variances),
        alreadyLocked,
        ok: !alreadyLocked && items.every(i => i.ok)
    };
}

// --- Day doc / audit shapes ---------------------------------------------------
export const dayPath = (dateStr) => `reconciliations/${dateKeyOf(dateStr)}`;
export const finalSnapshotId = (dateStr, version) =>
    `submit_${dateKeyOf(dateStr)}_${version}`;
export const finalSnapshotPath = (dateStr, version) =>
    `${dayPath(dateStr)}/snapshots/${finalSnapshotId(dateStr, version)}`;
export const lockAuditKey = (dateStr, version) => `lock_${dateKeyOf(dateStr)}_${version}`;
export const reopenAuditKey = (dateStr, version) => `reopen_${dateKeyOf(dateStr)}_${version}`;
export const varianceAuditKey = (dateStr, row) => {
    // Deterministic per exact row values: double-tap = same audit doc.
    let h = 0;
    const s = `${dateKeyOf(dateStr)}|${varianceKey(row)}`;
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    return `variance_${(h >>> 0).toString(36)}`;
};

// Compact final summary stored on the day doc at lock: aggregates only,
// never customer numbers (Eric: raw file/result numbers not stored).
export function buildDaySummary({ match, aggregate, variances = [] } = {}) {
    const quantities = ((match && match.rows) || [])
        .filter(r => r.status !== 'excluded-info')
        .map(r => ({
            agent: r.agent, item: r.item, status: r.status,
            rq: num(r.reportQty), ra: round2(num(r.reportAmount)),
            aq: num(r.appQty), aa: round2(num(r.appAmount))
        })).slice(0, 500);
    const mysimQty = ((match && match.appOnly) || [])
        .filter(r => r.item === 'My SIM')
        .reduce((s, r) => s + num(r.appQty), 0);
    return {
        quantities,
        mysimQty,
        variances: (variances || []).slice(0, 500),
        totals: {
            reportGross: round2(num(aggregate?.recon?.reportGross)),
            appSales: round2(num(match?.totals?.appSalesAmount)),
            matched: num(match?.totals?.matchedCount),
            differences: num(match?.totals?.differenceCount),
            accepted: acceptedCount(match, variances)
        },
        result: {
            proofBalanced: Boolean(aggregate?.recon
                && num(aggregate.recon.sourceRows)
                === num(aggregate.recon.countedRows)
                + num(aggregate.recon.duplicateRows)
                + num(aggregate.recon.skippedRows))
        }
    };
}

// Day doc payload. Rules: create only open/checking; update any state,
// version non-decreasing, v/date immutable, actor-bound by/at.
export function buildDayDoc({ dateStr, state, version, actor, at, summary = null, previous = null } = {}) {
    const base = previous ? { ...previous } : {};
    return {
        ...base,
        v: 1,
        date: dateStr,
        state,
        version: num(version),
        by: { uid: actor.uid, name: actor.name, role: actor.role },
        at,
        ...(summary || {})
    };
}

// Audit record for lock / reopen / accept-variance. Rules require
// agent+item strings, before/after maps, reason >= 3, key == doc id.
export function buildLockAudit({ dateStr, act, reason, actor, at, key, before, after, agent = '', item = '' } = {}) {
    return {
        v: 1, date: dateStr, act, agent, item, tx: null,
        before: before || {}, after: after || {},
        reason, by: { uid: actor.uid, name: actor.name, role: actor.role },
        at, key
    };
}

// --- Plans ----------------------------------------------------------------------
export function planLock({ role, checklist, dayState } = {}) {
    if (!canLockDay(role)) {
        return { ok: false, error: 'Only Admin, Manager or Owner can lock the day.' };
    }
    if (isLockedState(dayState && dayState.state)) {
        return { ok: false, error: 'Day is already locked.', alreadyLocked: true };
    }
    if (!checklist || !checklist.ok) {
        const failed = ((checklist && checklist.items) || []).find(i => !i.ok);
        return { ok: false, error: (failed && failed.detail) || 'Checklist is not complete. Day cannot lock yet.' };
    }
    return { ok: true, version: num(dayState && dayState.version) + 1 };
}

export function planReopen({ role, dayState, reason } = {}) {
    if (!canReopenDay(role)) {
        return { ok: false, error: 'Only Admin can reopen a locked day.' };
    }
    if (!isLockedState(dayState && dayState.state)) {
        return { ok: false, error: 'Day is not locked.' };
    }
    const check = validateReason(reason);
    if (!check.ok) return { ok: false, error: check.error };
    return { ok: true, reason: check.reason, version: num(dayState.version) + 1 };
}

export function planAcceptVariance({ role, row, reason, dayState } = {}) {
    if (!canLockDay(role)) {
        return { ok: false, error: 'Only Admin, Manager or Owner can accept a variance.' };
    }
    if (isLockedState(dayState && dayState.state)) {
        return { ok: false, error: 'Day is locked. Admin must reopen it first.' };
    }
    if (!row || !['missing-entry', 'extra-entry', 'qty-diff', 'amount-diff', 'unmapped-agent'].includes(row.status)) {
        return { ok: false, error: 'Accept is not available for this row.' };
    }
    const check = validateReason(reason);
    if (!check.ok) return { ok: false, error: check.error };
    return { ok: true, reason: check.reason, key: varianceKey(row) };
}

// Normalize a Firestore day doc (or null) for the UI.
export function normalizeDayState(data) {
    if (!data) return null;
    return {
        state: data.state || 'open',
        version: num(data.version),
        locked: isLockedState(data.state),
        by: data.by || null,
        at: data.at || '',
        variances: Array.isArray(data.variances) ? data.variances : [],
        totals: data.totals || null,
        submitId: data.submitId || '',
        quantitiesHash: data.quantitiesHash || '',
        sheet: data.sheet || null
    };
}
