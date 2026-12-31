// src/features/eod/modify.js
//
// Pure Phase 2 modify logic: plan / validate / idempotency / undo inverse /
// audit + snapshot shapes. No DOM, no Firestore, no mutation of inputs.
// Execution lives in ./modify-store.js (lazy-loaded only when a modify
// action is tapped; flag OFF never loads either module's write paths).
//
// Spark (free tier) discipline: audit records are one small doc per action
// with compact keys and before/after qty+amount only (never a full tx
// copy); the day snapshot is per agent x item aggregates plus the before
// state of only the entries actually touched (recorded lazily).

import {
    canonicalAgentName, canonicalItemForTransaction, canonicalizeTransaction,
    isAppOnlyItem, isExcludedItem, isReportOnlyItem
} from './matching.js';

// Keep in sync with transactions.js MAX_TX_AMOUNT / MAX_TX_QTY (not
// imported here: that module pulls in Firebase and the whole desk UI).
export const MAX_TX_AMOUNT = 999999;
export const MAX_TX_QTY = 10000;
export const REASON_MIN = 3;
export const REASON_MAX = 120;

// Only these row statuses may be modified. Excluded / report-only /
// app-only / unmapped-agent / matched rows never get action buttons.
export const MODIFY_STATUSES = ['missing-entry', 'extra-entry', 'qty-diff', 'amount-diff'];
export function isModifiableRow(row) {
    return Boolean(row) && MODIFY_STATUSES.includes(row.status)
        && !isExcludedItem(row.item) && !isReportOnlyItem(row.item) && !isAppOnlyItem(row.item);
}

// Which actions make sense for a row. Qty is the truth for items; ERS
// matches on amount, so an ERS amount gap can also be closed by adding /
// deleting an ERS entry.
export function actionsForRow(row) {
    if (!isModifiableRow(row)) return [];
    const reportQty = num(row.reportQty), appQty = num(row.appQty);
    const reportAmount = num(row.reportAmount), appAmount = num(row.appAmount);
    switch (row.status) {
        case 'missing-entry': return ['add'];
        case 'extra-entry': return ['delete'];
        case 'qty-diff':
            return reportQty > appQty ? ['add', 'modify'] : ['modify', 'delete'];
        case 'amount-diff':
            if (row.item === 'ERS') {
                return reportAmount > appAmount ? ['add', 'modify'] : ['modify', 'delete'];
            }
            return ['modify'];
        default: return [];
    }
}

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
export function round2(value) {
    const n = num(value);
    const sign = n < 0 ? -1 : 1;
    return sign * Math.round((Math.abs(n) + 1e-9) * 100) / 100;
}
function clean(value) {
    return String(value === null || value === undefined ? '' : value).trim().replace(/\s+/g, ' ');
}

// --- Reason -----------------------------------------------------------------
export function validateReason(reason, { required = true } = {}) {
    const text = clean(reason);
    if (!text) {
        return required
            ? { ok: false, error: 'Reason is required.' }
            : { ok: true, reason: 'Undo' };
    }
    if (text.length < REASON_MIN) return { ok: false, error: `Reason is too short (minimum ${REASON_MIN} characters).` };
    if (text.length > REASON_MAX) return { ok: false, error: `Reason is too long (maximum ${REASON_MAX} characters).` };
    return { ok: true, reason: text };
}

// --- Candidate entries ------------------------------------------------------
// Live sale entries behind a difference row (same canonical agent + item),
// oldest first. Deleted / transfer / adjustment entries are never offered.
export function candidateTxs(row, transactions, dateStr) {
    if (!row) return [];
    return (transactions || []).filter(tx => {
        if (!tx || !tx.docId || tx.isPending || tx.isOffline) return false;
        if (dateStr && tx.dateStr && tx.dateStr !== dateStr) return false;
        const c = canonicalizeTransaction(tx);
        return c.kind === 'sale' && c.item === row.item
            && c.agent.toLowerCase() === String(row.agent || '').toLowerCase();
    }).sort((a, b) => String(a.time || '').localeCompare(String(b.time || ''))
        || num(a.id) - num(b.id));
}

// Canonical qty one unit of this tx contributes (Pair SIM counts double).
export function txQtyWeight(tx) {
    return /^pair\s*sim$/i.test(clean(tx && tx.name)) ? 2 : 1;
}

// Default entry to modify: prefer a non-Pair entry whose qty can absorb
// the whole gap and stay >= 1; otherwise the largest entry.
export function defaultModifyTx(row, candidates) {
    const list = candidates || [];
    if (!list.length) return null;
    const gap = num(row.reportQty) - num(row.appQty); // canonical units
    const fits = list.filter(tx => {
        const w = txQtyWeight(tx);
        return gap % w === 0 && num(tx.qty, 1) + gap / w >= 1;
    });
    const pool = fits.length ? fits : list;
    return [...pool].sort((a, b) =>
        (txQtyWeight(a) - txQtyWeight(b)) || (num(b.qty, 1) - num(a.qty, 1)))[0];
}

// --- Agent resolution for Add ----------------------------------------------
// Target agent identity + desk/session, from that day's entries first
// (same item preferred, then any entry with a desk), then the users list.
// agentId stays null when unresolvable: Add is then hard-blocked rather
// than stamping a wrong agentId.
export function resolveAgent(row, transactions, users = [], dateStr) {
    const agentName = canonicalAgentName(row && row.agent);
    const dayTxs = (transactions || []).filter(tx =>
        tx && (!dateStr || !tx.dateStr || tx.dateStr === dateStr)
        && canonicalAgentName(tx.agentName).toLowerCase() === agentName.toLowerCase()
        && tx.agentId);
    const pick = dayTxs.find(tx => canonicalItemForTransaction(tx) === row.item && tx.deskId && tx.sessionId)
        || dayTxs.find(tx => tx.deskId && tx.sessionId)
        || dayTxs[0] || null;
    if (pick) {
        return {
            agentId: pick.agentId, agentName: pick.agentName || agentName,
            deskId: pick.deskId || null, sessionId: pick.sessionId || null,
            source: 'day-entry'
        };
    }
    const user = (users || []).find(u => u && (
        canonicalAgentName(u.nickname).toLowerCase() === agentName.toLowerCase()
        || canonicalAgentName(u.displayName).toLowerCase() === agentName.toLowerCase()));
    if (user) {
        return {
            agentId: user.uid || user.id || null,
            agentName: user.nickname || user.displayName || agentName,
            deskId: null, sessionId: null, source: 'users'
        };
    }
    return { agentId: null, agentName, deskId: null, sessionId: null, source: 'unresolved' };
}

// --- Canonical item -> app entry shape --------------------------------------
// Reverse of matching.APP_ITEM_TO_CANONICAL for the items AgentWise can
// produce, with the catalog's trackAs/cat as fallback when the live
// catalog has no such item. Unknown items return null: Add is blocked
// instead of inventing a catalog entry.
export const CANONICAL_TO_APP_ITEM = {
    'No. 1 Plan': { name: 'No. 1 Plan', trackAs: 'No. 1 Plan', cat: 'new-sim' },
    'Prime': { name: 'Prime', trackAs: 'Prime', cat: 'new-sim' },
    'Djuice': { name: 'Djuice', trackAs: 'Djuice', cat: 'new-sim' },
    'Skitto': { name: 'Skitto', trackAs: 'Skitto', cat: 'new-sim' },
    'Power Prime': { name: 'Power Prime', trackAs: 'Power Prime', cat: 'new-sim' },
    'Recycle SIM': { name: 'Recycle SIM', trackAs: 'Recycle SIM', cat: 'new-sim' },
    'eSIM Prepaid': { name: 'eSIM Prepaid', trackAs: 'eSIM Prepaid', cat: 'new-sim' },
    'eSIM Postpaid': { name: 'eSIM Postpaid', trackAs: 'eSIM Postpaid', cat: 'new-sim' },
    'eSIM Skitto': { name: 'eSIM Skitto', trackAs: 'eSIM Skitto', cat: 'new-sim' },
    'Nishchinto Basic': { name: 'Nishchinto Basic', trackAs: '', cat: 'new-sim' },
    'Regular Kit': { name: 'Regular Replacement', trackAs: 'Regular Kit', cat: 'paid-rep' },
    'Skitto Kit': { name: 'Skitto Replacement', trackAs: 'Skitto Kit', cat: 'paid-rep' },
    'eSIM Kit': { name: 'eSIM Replacement', trackAs: 'eSIM Prepaid', cat: 'paid-rep' },
    'eSIM Skitto Kit': { name: 'Skitto eSIM Replacement', trackAs: 'eSIM Skitto', cat: 'paid-rep' },
    'FOC Regular': { name: 'FOC Regular', trackAs: 'Regular Kit', cat: 'foc' },
    'FOC eSIM': { name: 'FOC eSIM', trackAs: 'eSIM Prepaid', cat: 'foc' },
    'FOC Govt. Regular': { name: 'Govt. FOC', trackAs: 'Regular Kit', cat: 'free-action' },
    'FOC Govt. eSIM': { name: 'FOC Govt. eSIM', trackAs: 'eSIM Prepaid', cat: 'free-action' },
    'Death ToF': { name: 'Death TOF', trackAs: 'Regular Kit', cat: 'free-action' },
    'Ownership Transfer': { name: 'Ownership Transfer', trackAs: '', cat: 'service' },
    'MNP': { name: 'MNP', trackAs: '', cat: 'service' },
    'MNP Check': { name: 'MNP Check', trackAs: '', cat: 'service' },
    'Itemized Bill': { name: 'Itemized Bill', trackAs: '', cat: 'service' },
    'Recycle SIM Re-issue': { name: 'Recycle SIM Reissue', trackAs: '', cat: 'service' },
    'Product Migration': { name: 'Product Migration', trackAs: '', cat: 'service' },
    'SMS Roaming': { name: 'SMS Roaming', trackAs: '', cat: 'service' },
    'Biometric Check': { name: 'Biometric Check', trackAs: '', cat: 'service' },
    'Faulty /Damaged Scratch Card': { name: 'Faulty /Damaged Scratch Card', trackAs: '', cat: 'service' },
    'Alo CC Camera': { name: 'Alo CC Camera', trackAs: 'Alo CC Camera', cat: 'device' },
    'Pocket Router': { name: 'Pocket Router', trackAs: 'Pocket Router', cat: 'device' },
    'Modem': { name: 'Modem', trackAs: 'Modem', cat: 'device' },
    'ERS': { name: 'ERS Flexiload', trackAs: '', cat: 'service', type: 'ERS' }
};

export function catalogItemForCanonical(item, catalog = {}) {
    const base = CANONICAL_TO_APP_ITEM[item];
    if (!base) return null;
    const live = Object.values(catalog || {}).find(c => c && c.name === base.name);
    if (live) {
        return {
            name: live.name,
            trackAs: live.trackAs === '' ? '' : (live.trackAs || base.trackAs),
            cat: live.cat || base.cat,
            type: base.type || 'Item',
            price: num(live.price),
            inCatalog: true
        };
    }
    return { ...base, type: base.type || 'Item', price: null, inCatalog: false };
}

// --- Plans ------------------------------------------------------------------
// A plan is the validated, ready-to-execute description of one action.
// `before` / `after` are the compact {q, a} (+del) states stored in audit.
function validateQtyAmount({ qty, amount, isErs }) {
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_TX_QTY) {
        return `Quantity must be a whole number between 1 and ${MAX_TX_QTY.toLocaleString('en-US')}.`;
    }
    if (!Number.isFinite(amount) || amount < 0 || amount > MAX_TX_AMOUNT) {
        return `Amount must be between 0 and ${MAX_TX_AMOUNT.toLocaleString('en-US')}.`;
    }
    if (isErs && amount <= 0) return 'ERS amount must be greater than 0.';
    return null;
}

export function planAdd({ row, qty, amount, payment = 'Cash' } = {}) {
    if (!isModifiableRow(row) || !actionsForRow(row).includes('add')) {
        return { ok: false, error: 'Add is not available for this row.' };
    }
    const isErs = row.item === 'ERS';
    const q = isErs ? 1 : num(qty, NaN);
    const a = round2(num(amount, NaN));
    const err = validateQtyAmount({ qty: q, amount: a, isErs });
    if (err) return { ok: false, error: err };
    if (!['Cash', 'MFS'].includes(payment)) return { ok: false, error: 'Payment must be Cash or MFS.' };
    return {
        ok: true, action: 'add', agent: row.agent, item: row.item,
        qty: q, amount: a, payment,
        cashAmt: payment === 'Cash' ? a : 0, mfsAmt: payment === 'MFS' ? a : 0,
        before: { q: 0, a: 0 },
        after: { q, a, c: payment === 'Cash' ? a : 0, m: payment === 'MFS' ? a : 0 }
    };
}

// Prefill for Add: the exact gap. Amount gap can be negative when prices
// differ (qty missing but app amount already higher); prefill floors at 0
// and the user confirms the real amount.
export function addPrefill(row) {
    if (!row) return { qty: 1, amount: 0 };
    if (row.item === 'ERS') {
        return { qty: 1, amount: Math.max(0, round2(num(row.reportAmount) - num(row.appAmount))) };
    }
    return {
        qty: Math.max(1, num(row.reportQty) - num(row.appQty)),
        amount: Math.max(0, round2(num(row.reportAmount) - num(row.appAmount)))
    };
}

export function modifyPrefill(row, tx) {
    if (!row || !tx) return { qty: 1, amount: 0 };
    if (row.item === 'ERS') {
        return {
            qty: 1,
            amount: Math.max(0, round2(num(tx.amount) + num(row.reportAmount) - num(row.appAmount)))
        };
    }
    const w = txQtyWeight(tx);
    const gap = num(row.reportQty) - num(row.appQty);
    const qty = gap % w === 0 ? num(tx.qty, 1) + gap / w : num(tx.qty, 1);
    return {
        qty: Math.max(1, qty),
        amount: Math.max(0, round2(num(tx.amount) + num(row.reportAmount) - num(row.appAmount)))
    };
}

// Payment split after a modify: method is preserved; a Split keeps its
// cash ratio so cashAmt + mfsAmt === amount exactly.
export function splitForModify(tx, newAmount) {
    const amount = round2(newAmount);
    const payment = ['Cash', 'MFS', 'Split'].includes(tx && tx.payment) ? tx.payment : 'Cash';
    if (payment === 'Cash') return { payment, cashAmt: amount, mfsAmt: 0 };
    if (payment === 'MFS') return { payment, cashAmt: 0, mfsAmt: amount };
    const beforeAmount = num(tx.amount);
    const ratio = beforeAmount > 0 ? num(tx.cashAmt) / beforeAmount : 1;
    const cashAmt = round2(amount * Math.min(1, Math.max(0, ratio)));
    return { payment, cashAmt, mfsAmt: round2(amount - cashAmt) };
}

export function planModify({ row, tx, qty, amount } = {}) {
    if (!isModifiableRow(row) || !actionsForRow(row).includes('modify')) {
        return { ok: false, error: 'Modify is not available for this row.' };
    }
    if (!tx || !tx.docId) return { ok: false, error: 'Select an entry to modify.' };
    const isErs = row.item === 'ERS';
    const q = isErs ? 1 : num(qty, NaN);
    const a = round2(num(amount, NaN));
    const err = validateQtyAmount({ qty: q, amount: a, isErs });
    if (err) return { ok: false, error: err };
    const before = {
        q: num(tx.qty, 1), a: round2(num(tx.amount)),
        c: round2(num(tx.cashAmt)), m: round2(num(tx.mfsAmt))
    };
    if (before.q === q && before.a === a) return { ok: false, error: 'No change. Edit quantity or amount first.' };
    const split = splitForModify(tx, a);
    return {
        ok: true, action: 'modify', agent: row.agent, item: row.item,
        txDocId: tx.docId, qty: q, amount: a, ...split,
        before, after: { q, a, c: split.cashAmt, m: split.mfsAmt }
    };
}

export function planDelete({ row, tx } = {}) {
    if (!isModifiableRow(row) || !actionsForRow(row).includes('delete')) {
        return { ok: false, error: 'Delete is not available for this row.' };
    }
    if (!tx || !tx.docId) return { ok: false, error: 'Select an entry to delete.' };
    const before = { q: num(tx.qty, 1), a: round2(num(tx.amount)) };
    return {
        ok: true, action: 'delete', agent: row.agent, item: row.item,
        txDocId: tx.docId, qty: before.q, amount: before.a,
        before, after: { q: 0, a: 0, del: true }
    };
}

// Mirror of transactions.isTransactionModifiable's permission rules, as a
// pure pre-check (the store also calls the real helper before writing).
// EOD adds stricter rules: sale entries only, never transfer/adjustment,
// never an already-deleted or unsynced entry.
export function canModifyTx(tx, { role, uid } = {}) {
    if (!tx) return { ok: false, error: 'Entry not found.' };
    const type = clean(tx.type).toLowerCase();
    if (type.startsWith('transfer') || type === 'adjustment') {
        return { ok: false, error: 'Transfers and cash adjustments cannot be modified here.' };
    }
    if (tx.isDeleted) return { ok: false, error: 'Entry is already in Trash.' };
    if (tx.isOffline || tx.isPending) return { ok: false, error: 'Entry is still syncing. Try again in a moment.' };
    const privileged = ['admin', 'owner', 'manager', 'center_manager'].includes(clean(role).toLowerCase());
    if (!privileged && tx.agentId && uid && tx.agentId !== uid) {
        return { ok: false, error: 'You can only modify your own entries.' };
    }
    return { ok: true };
}

// --- Idempotency ------------------------------------------------------------
// Deterministic from date + agent + item + action + before-values (row
// aggregates and entry values), so a double-tap or retry of the same
// intended change produces the same key and the same audit/tx doc ids.
function hash53(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

export function idempotencyKey({ dateStr, row, plan } = {}) {
    const parts = [
        dateStr || '', clean(row && row.agent).toLowerCase(), (row && row.item) || '',
        plan && plan.action, (plan && plan.txDocId) || '',
        `rq${num(row && row.reportQty)}`, `ra${round2(num(row && row.reportAmount))}`,
        `aq${num(row && row.appQty)}`, `aa${round2(num(row && row.appAmount))}`,
        `bq${plan ? plan.before.q : ''}`, `ba${plan ? plan.before.a : ''}`,
        `nq${plan ? plan.after.q : ''}`, `na${plan ? plan.after.a : ''}`,
        (plan && plan.payment) || ''
    ];
    return `eod_${hash53(parts.join('|'))}`;
}

// After an undo, deliberately redoing the same change must not collide
// with the undone audit doc: suffix _r1, _r2, ... (first free id).
export function nextIdempotencyKey(base, existingIds) {
    const taken = new Set(existingIds || []);
    if (!taken.has(base)) return base;
    for (let n = 1; n < 100; n++) {
        if (!taken.has(`${base}_r${n}`)) return `${base}_r${n}`;
    }
    return `${base}_r${Date.now().toString(36)}`;
}

export function undoKey(auditKey) {
    return `undo_${auditKey}`;
}

// --- Audit + snapshot shapes ------------------------------------------------
// Firestore paths. dateKey is YYYY-MM-DD (sortable, no slashes).
export function dateKeyOf(dateStr) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(clean(dateStr));
    return m ? `${m[3]}-${m[2]}-${m[1]}` : clean(dateStr).replace(/\//g, '-');
}
export const reconciliationPath = (dateStr) => `reconciliations/${dateKeyOf(dateStr)}`;
export const snapshotPath = (dateStr) => `${reconciliationPath(dateStr)}/snapshots/pre`;
export const auditCollectionPath = (dateStr) => `${reconciliationPath(dateStr)}/audit`;
export const auditPath = (dateStr, key) => `${auditCollectionPath(dateStr)}/${key}`;

// One small doc per action. before/after are {q, a} (+del), never a tx copy.
export function buildAuditRecord({ dateStr, plan, reason, actor, txDocId, key, at, undoOf } = {}) {
    return {
        v: 1,
        date: dateStr,
        act: plan.action,
        agent: plan.agent,
        item: plan.item,
        tx: txDocId || plan.txDocId || null,
        before: plan.before,
        after: plan.after,
        reason,
        by: { uid: actor.uid, name: actor.name, role: actor.role },
        at,
        key,
        ...(undoOf ? { undoOf } : {})
    };
}

// Compact day snapshot: agent x item aggregates only. Touched entries are
// added lazily (see touchedEntryState) before each entry's first change.
export function buildSnapshot({ dateStr, match, actor, at } = {}) {
    return {
        v: 1,
        date: dateStr,
        at,
        by: { uid: actor.uid, name: actor.name, role: actor.role },
        agg: (match && match.rows || []).map(r => ({
            agent: r.agent, item: r.item, st: r.status,
            rq: num(r.reportQty), ra: round2(num(r.reportAmount)),
            aq: num(r.appQty), aa: round2(num(r.appAmount))
        })),
        touched: {}
    };
}

// Before-state of one entry about to be touched first time. Only the
// fields needed to restore it; no customer data exists on tx docs.
export function touchedEntryState(tx) {
    if (!tx) return null;
    return {
        q: num(tx.qty, 1), a: round2(num(tx.amount)),
        pay: tx.payment || 'Cash', cash: round2(num(tx.cashAmt)), mfs: round2(num(tx.mfsAmt)),
        del: Boolean(tx.isDeleted), name: tx.name || '', type: tx.type || 'Item',
        agentId: tx.agentId || null, agentName: tx.agentName || '',
        deskId: tx.deskId || null, sessionId: tx.sessionId || null,
        dateStr: tx.dateStr || null
    };
}

// Snapshot gate: the first modify of a day may proceed only when a
// snapshot already exists or its write just succeeded. Any failure
// hard-blocks; there is no silent proceed.
export function snapshotGate({ exists, writeOk, error } = {}) {
    if (exists) return { ok: true, created: false };
    if (writeOk) return { ok: true, created: true };
    return {
        ok: false,
        error: error && String(error.code || '').includes('permission-denied')
            ? 'Snapshot blocked by Firestore rules (reconciliations collection not allowed yet). Nothing was changed. Rules must be extended and deployed before Modify can run.'
            : 'Snapshot could not be saved. Nothing was changed. Check connection and try again.'
    };
}

// --- Undo -------------------------------------------------------------------
// Inverse of one audit record. Undoing an undo is not offered (redo by
// applying the action again from the difference row).
export function planUndo(audit) {
    if (!audit || !audit.key || !audit.tx) return { ok: false, error: 'This change cannot be undone.' };
    if (audit.act === 'undo') return { ok: false, error: 'An undo cannot be undone. Apply the change again from the row.' };
    const inverse = { add: 'delete', modify: 'modify', delete: 'restore' }[audit.act];
    if (!inverse) return { ok: false, error: 'This change cannot be undone.' };
    return {
        ok: true, action: 'undo', inverse,
        agent: audit.agent, item: audit.item, txDocId: audit.tx,
        undoOf: audit.key,
        // Expected current state (stale check) and the state to restore.
        expect: audit.after, restore: audit.before,
        before: audit.after, after: audit.before
    };
}

// Current entry must still match the audit's after-state, otherwise the
// entry changed since and undoing would overwrite newer work.
export function undoStaleCheck(audit, tx) {
    if (!tx) return { ok: false, error: 'Entry no longer exists. Undo blocked.' };
    const after = (audit && audit.after) || {};
    if (audit.act === 'add' || audit.act === 'modify') {
        if (tx.isDeleted) return { ok: false, error: 'Entry is in Trash now. Undo blocked.' };
        if (num(tx.qty, 1) !== num(after.q) || round2(num(tx.amount)) !== round2(num(after.a))) {
            return { ok: false, error: 'Entry changed since this action. Undo blocked.' };
        }
    }
    if (audit.act === 'delete' && !tx.isDeleted) {
        return { ok: false, error: 'Entry was already restored. Undo blocked.' };
    }
    return { ok: true };
}

// Before-values of the target entry must still match the plan (the row
// the user saw), otherwise the plan is stale and must be re-checked.
export function staleCheck(plan, tx) {
    if (!plan || plan.action === 'add') return { ok: true };
    if (!tx) return { ok: false, error: 'Entry no longer exists. Re-check and try again.' };
    if (tx.isDeleted) return { ok: false, error: 'Entry is already in Trash. Re-check and try again.' };
    if (num(tx.qty, 1) !== num(plan.before.q) || round2(num(tx.amount)) !== round2(num(plan.before.a))) {
        return { ok: false, error: 'Entry changed since the check. Re-check and try again.' };
    }
    return { ok: true };
}

export function permissionErrorMessage(error, action) {
    const code = String((error && error.code) || '');
    if (code.includes('permission-denied')) {
        return action === 'add'
            ? 'Permission denied. Under the pending Firestore rules only Admin can add an entry for another agent, and the reconciliations collection needs rules. Nothing was changed.'
            : 'Permission denied by Firestore rules. Nothing was changed.';
    }
    if (code.includes('stock-guard')) {
        return 'Stock/cash guard blocked this change for that desk session. Nothing was changed.';
    }
    if (code.includes('unavailable') || code.includes('network')) {
        return 'Connection problem. Nothing was changed. Try again.';
    }
    return 'Could not save. Nothing was changed. Try again.';
}

// Apply a completed plan to the local day list (no refetch: Spark).
// Returns a new array; entry objects are patched copies, inputs untouched
// except the created entry object passed in for Add.
export function applyPlanToLocal(transactions, plan, createdTx) {
    const list = [...(transactions || [])];
    if (!plan) return list;
    if (plan.action === 'add' && createdTx) {
        if (!list.some(tx => tx && tx.docId === createdTx.docId)) list.push(createdTx);
        return list;
    }
    const idx = list.findIndex(tx => tx && tx.docId === plan.txDocId);
    if (idx < 0) return list;
    const tx = { ...list[idx] };
    if (plan.action === 'modify') {
        tx.qty = plan.qty; tx.amount = plan.amount;
        tx.payment = plan.payment; tx.cashAmt = plan.cashAmt; tx.mfsAmt = plan.mfsAmt;
        tx.isEdited = true;
    } else if (plan.action === 'delete') {
        tx.isDeleted = true;
    } else if (plan.action === 'undo') {
        if (plan.inverse === 'delete') tx.isDeleted = true;
        else if (plan.inverse === 'restore') tx.isDeleted = false;
        else if (plan.inverse === 'modify') {
            tx.qty = plan.restore.q; tx.amount = plan.restore.a;
            tx.cashAmt = plan.restore.c === undefined
                ? splitForModify(tx, plan.restore.a).cashAmt
                : round2(num(plan.restore.c));
            tx.mfsAmt = round2(num(plan.restore.a) - tx.cashAmt);
            tx.payment = tx.cashAmt > 0 && tx.mfsAmt > 0 ? 'Split'
                : tx.mfsAmt > 0 ? 'MFS' : 'Cash';
            tx.isEdited = true;
        }
    }
    list[idx] = tx;
    return list;
}
