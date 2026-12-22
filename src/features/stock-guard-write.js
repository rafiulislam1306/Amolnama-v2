// src/features/stock-guard-write.js
// Firestore integration for the transactional stock/cash guard (P0-4).
// See src/utils/stock-guard.js for the model and mixed-version analysis.
import { collection, doc, getDocs, query, where, runTransaction, serverTimestamp, setDoc } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { num, roundMoney } from '../utils/helpers.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { getInventoryChange, getNormalizedTrackAs } from './inventory.js';
import { evaluateGuard, normalizeGuardEntry, pruneGuardEntries } from '../utils/stock-guard.js';

export class StockGuardError extends Error {
    constructor(violations) {
        const v = violations[0] || {};
        super(v.kind === 'stock'
            ? `Insufficient stock: ${v.availableBefore}x ${v.trackAs} available.`
            : `Insufficient drawer ${v.kind === 'mfs' ? 'MFS' : 'cash'}: ${v.availableBefore} Tk available.`);
        this.name = 'StockGuardError';
        this.code = 'stock-guard-insufficient';
        this.violations = violations;
    }
}

export function isStockGuardError(e) {
    return Boolean(e && e.code === 'stock-guard-insufficient');
}

/** Guard entry for a transaction doc shape (deleted txs contribute zero). */
export function guardEntryForTx(tx) {
    if (!tx || tx.isDeleted) return { t: '', s: 0, c: 0, m: 0 };
    const trackAs = getNormalizedTrackAs(tx.trackAs || tx.name);
    const tracked = trackAs
        && (AppState.globalInventoryGroups || []).includes(trackAs)
        && tx.name !== 'Physical Cash'
        && tx.name !== 'ERS Flexiload';
    const cash = (tx.cashAmt !== undefined && tx.cashAmt !== null)
        ? num(tx.cashAmt)
        : (tx.payment === 'Cash' ? num(tx.amount) : 0);
    const mfs = (tx.mfsAmt !== undefined && tx.mfsAmt !== null)
        ? num(tx.mfsAmt)
        : (tx.payment === 'MFS' ? num(tx.amount) : 0);
    return normalizeGuardEntry({
        t: tracked ? trackAs : '',
        s: tracked ? getInventoryChange(tx) : 0,
        c: roundMoney(cash),
        m: roundMoney(mfs)
    });
}

function entryIsDecrement(entry) {
    const e = normalizeGuardEntry(entry);
    return e.s < 0 || e.c < 0 || e.m < 0;
}

/**
 * Fresh queried entries for a desk/day (mixed-version reconciliation):
 * every transaction doc belonging to the session, deleted ones as zero
 * tombstones, plus this device's pending/offline entries the server
 * query cannot see yet.
 */
export async function fetchQueriedGuardEntries({ deskId, dateStr, sessionId }) {
    const entries = {};
    if (!deskId || !dateStr) return entries;
    const snap = await getDocs(query(
        collection(db, 'transactions'),
        where('dateStr', '==', dateStr),
        where('deskId', '==', deskId)
    ));
    snap.forEach(d => {
        const data = d.data() || {};
        if (!txBelongsToDeskOnDate(data, { deskId, sessionId, dateStr })) return;
        entries[d.id] = guardEntryForTx(data);
    });
    for (const localTx of (AppState.transactions || [])) {
        if (!localTx || (!localTx.isPending && !localTx.isOffline)) continue;
        if (!localTx.docId || entries[localTx.docId]) continue;
        if (!txBelongsToDeskOnDate(localTx, { deskId, sessionId, dateStr })) continue;
        entries[localTx.docId] = guardEntryForTx(localTx);
    }
    return entries;
}

function openingFromSession(sessionData) {
    const opening = sessionData?.openingBalances || {};
    // Opening inventory keys may be item names rather than trackAs groups;
    // normalize so guard stock keys match entry trackAs keys. If both a
    // trackAs key and an item-name key exist, trackAs wins (P3-8 rule) —
    // approximated here by preferring keys that are already group names.
    const inventory = {};
    const groups = AppState.globalInventoryGroups || [];
    for (const [key, qty] of Object.entries(opening.inventory || {})) {
        const norm = getNormalizedTrackAs(key) || key;
        if (groups.includes(key)) {
            inventory[key] = Math.trunc(num(qty));
        } else if (!(norm in inventory)) {
            inventory[norm] = Math.trunc(num(qty));
        }
    }
    return { inventory, cash: roundMoney(num(opening.cash)) };
}

async function prepareGroups(groups) {
    // groups: [{ sessionId, deskId, dateStr, newEntries, reconcile,
    //            allowNegativeStock, allowNegativeCash, allowNegativeMfs }]
    // Perf: reconcile queries for different sessions run in parallel.
    await Promise.all(groups.map(async (group) => {
        const needsReconcile = group.reconcile
            || Object.values(group.newEntries || {}).some(entryIsDecrement);
        group.queriedEntries = null;
        if (needsReconcile && group.deskId && group.dateStr) {
            try {
                group.queriedEntries = await fetchQueriedGuardEntries(group);
            } catch (_) {
                // Reconciliation is best-effort: the guard entries alone
                // still serialize new-client writes. A failed query must
                // not block the till; the transaction itself will surface
                // genuine connectivity/permission failures.
                group.queriedEntries = null;
            }
        }
    }));
    return groups;
}

function applyGroupsInTransaction(txn, groups, sessionSnaps) {
    const results = [];
    groups.forEach((group, i) => {
        const snap = sessionSnaps[i];
        if (!snap || !snap.exists()) {
            results.push({ sessionId: group.sessionId, guarded: false, violations: [] });
            return;
        }
        const sessionData = snap.data() || {};
        const opening = openingFromSession(sessionData);
        const evaluation = evaluateGuard({
            openingInventory: opening.inventory,
            openingCash: opening.cash,
            guardEntries: sessionData.stockGuard?.entries || {},
            queriedEntries: group.queriedEntries,
            newEntries: group.newEntries,
            allowNegativeStock: Boolean(group.allowNegativeStock),
            allowNegativeCash: Boolean(group.allowNegativeCash),
            allowNegativeMfs: Boolean(group.allowNegativeMfs)
        });
        results.push({ sessionId: group.sessionId, guarded: true, ...evaluation });
    });
    return results;
}

function writeGuardUpdates(txn, groups, results) {
    groups.forEach((group, i) => {
        const result = results[i];
        if (!result.guarded) return;
        txn.update(doc(db, 'sessions', group.sessionId), {
            stockGuard: {
                version: 2,
                entries: pruneGuardEntries(result.mergedEntries),
                updatedAt: serverTimestamp()
            }
        });
    });
}

/**
 * Atomically write new transaction docs + guard entries.
 * txs: full transaction shapes with docId/deskId/sessionId/dateStr.
 * opts: { reconcile, allowNegativeStock, allowNegativeCash,
 *         allowNegativeMfs, flagOversell }
 * - Decrementing writes reconcile against a fresh query automatically.
 * - flagOversell (offline sync): never reject; stamp stockOversell /
 *   needsManagerReview on the tx doc instead so a manager can review.
 * - Txs without a session fall back to a plain idempotent setDoc.
 * Throws StockGuardError on floor violation.
 */
export async function writeGuardedTransactions(txs, opts = {}) {
    const list = (Array.isArray(txs) ? txs : [txs]).filter(Boolean);
    const guarded = list.filter(tx => tx.sessionId && tx.deskId && tx.docId);
    const unguarded = list.filter(tx => !(tx.sessionId && tx.deskId && tx.docId));
    for (const tx of unguarded) {
        await setDoc(doc(db, 'transactions', tx.docId), tx);
    }
    if (guarded.length === 0) return { guarded: false, oversell: [] };

    const bySession = new Map();
    for (const tx of guarded) {
        if (!bySession.has(tx.sessionId)) {
            bySession.set(tx.sessionId, {
                sessionId: tx.sessionId,
                deskId: tx.deskId,
                dateStr: tx.dateStr,
                newEntries: {},
                reconcile: Boolean(opts.reconcile),
                allowNegativeStock: Boolean(opts.allowNegativeStock || tx.overrideReason),
                allowNegativeCash: Boolean(opts.allowNegativeCash || tx.overrideReason),
                allowNegativeMfs: Boolean(opts.allowNegativeMfs || tx.overrideReason),
                txs: []
            });
        }
        const group = bySession.get(tx.sessionId);
        group.newEntries[tx.docId] = guardEntryForTx(tx);
        group.txs.push(tx);
        if (tx.overrideReason) {
            group.allowNegativeStock = true;
            group.allowNegativeCash = true;
            group.allowNegativeMfs = true;
        }
    }
    const groups = await prepareGroups([...bySession.values()]);
    const oversell = [];

    await runTransaction(db, async (txn) => {
        oversell.length = 0;
        // Perf: all transaction reads in parallel (Firestore allows
        // concurrent txn.get before any write).
        const [sessionSnaps, txSnapList] = await Promise.all([
            Promise.all(groups.map(group => txn.get(doc(db, 'sessions', group.sessionId)))),
            Promise.all(guarded.map(tx => txn.get(doc(db, 'transactions', tx.docId))))
        ]);
        const txSnaps = new Map(guarded.map((tx, i) => [tx.docId, txSnapList[i]]));
        const results = applyGroupsInTransaction(txn, groups, sessionSnaps);
        const violations = results.flatMap(r => r.violations || []);
        if (violations.length > 0 && !opts.flagOversell) {
            throw new StockGuardError(violations);
        }
        const oversellDocIds = new Set();
        if (violations.length > 0 && opts.flagOversell) {
            for (const group of groups) {
                for (const tx of group.txs) {
                    if (entryIsDecrement(group.newEntries[tx.docId])) oversellDocIds.add(tx.docId);
                }
            }
        }
        for (const tx of guarded) {
            if (txSnaps.get(tx.docId)?.exists()) continue; // idempotent replay
            const toWrite = oversellDocIds.has(tx.docId)
                ? { ...tx, stockOversell: true, needsManagerReview: true }
                : tx;
            if (oversellDocIds.has(tx.docId)) oversell.push(tx.docId);
            txn.set(doc(db, 'transactions', tx.docId), toWrite);
        }
        writeGuardUpdates(txn, groups, results);
    });
    return { guarded: true, oversell };
}

/**
 * Atomically apply a mutation (edit/delete/restore/permanent-delete)
 * together with guard entry replacements.
 * groups: [{ sessionId, deskId, dateStr, newEntries, reconcile,
 *            allowNegativeStock, allowNegativeCash, allowNegativeMfs }]
 * write(txn): performs the actual document writes (txn.update/delete/set).
 * Throws StockGuardError when the mutation would worsen a negative floor.
 */
export async function runGuardedMutation({ groups = [], write }) {
    const validGroups = groups.filter(g => g && g.sessionId);
    if (validGroups.length === 0) {
        await runTransaction(db, async (txn) => { write(txn); });
        return { guarded: false };
    }
    await prepareGroups(validGroups);
    await runTransaction(db, async (txn) => {
        const sessionSnaps = [];
        for (const group of validGroups) {
            sessionSnaps.push(await txn.get(doc(db, 'sessions', group.sessionId)));
        }
        const results = applyGroupsInTransaction(txn, validGroups, sessionSnaps);
        const violations = results.flatMap(r => r.violations || []);
        if (violations.length > 0) throw new StockGuardError(violations);
        write(txn);
        writeGuardUpdates(txn, validGroups, results);
    });
    return { guarded: true };
}

/** Build a mutation group for one tx whose entry changes to newEntry. */
export function guardGroupForTx(tx, newEntry, opts = {}) {
    if (!tx || !tx.sessionId || !tx.docId) return null;
    return {
        sessionId: tx.sessionId,
        deskId: tx.deskId || null,
        dateStr: tx.dateStr || null,
        newEntries: { [tx.docId]: normalizeGuardEntry(newEntry) },
        reconcile: Boolean(opts.reconcile),
        allowNegativeStock: Boolean(opts.allowNegativeStock),
        allowNegativeCash: Boolean(opts.allowNegativeCash),
        allowNegativeMfs: Boolean(opts.allowNegativeMfs)
    };
}

/**
 * Guard check usable inside a caller's own Firestore transaction (recycle
 * sale, offline recycle sync). Call the returned function after the
 * caller's reads and before any writes. Throws StockGuardError on floor
 * violation, or with flagOversell returns { oversell:true } so the caller
 * can stamp the tx doc for manager review.
 */
export async function createGuardCheck(tx, opts = {}) {
    if (!tx || !tx.sessionId || !tx.deskId || !tx.docId) {
        return async () => ({ guarded: false, oversell: false });
    }
    const group = {
        sessionId: tx.sessionId,
        deskId: tx.deskId,
        dateStr: tx.dateStr,
        newEntries: { [tx.docId]: guardEntryForTx(tx) },
        reconcile: Boolean(opts.reconcile),
        allowNegativeStock: Boolean(opts.allowNegativeStock || tx.overrideReason),
        allowNegativeCash: Boolean(opts.allowNegativeCash || tx.overrideReason),
        allowNegativeMfs: Boolean(opts.allowNegativeMfs || tx.overrideReason)
    };
    await prepareGroups([group]);
    return async (txn) => {
        const sessionSnap = await txn.get(doc(db, 'sessions', group.sessionId));
        const results = applyGroupsInTransaction(txn, [group], [sessionSnap]);
        const violations = results[0]?.violations || [];
        if (violations.length > 0 && !opts.flagOversell) {
            throw new StockGuardError(violations);
        }
        writeGuardUpdates(txn, [group], results);
        return { guarded: Boolean(results[0]?.guarded), oversell: violations.length > 0, violations };
    };
}
