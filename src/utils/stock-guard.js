// src/utils/stock-guard.js
// Pure math for the transactional stock/cash guard (audit P0-4, Round 2).
//
// Model: each session doc carries `stockGuard.entries`, a map keyed by
// transaction doc id -> { t: trackAs, s: stockDelta, c: cashDelta,
// m: mfsDelta }. Available stock/cash = opening balances + sum of entries.
// Every new-client money write updates its entry inside the SAME Firestore
// transaction that writes the transaction doc, and the transaction reads
// the session doc first — so concurrent new-client writes contend on the
// session doc and serialize; the loser retries, re-reads the guard, and is
// rejected if it would oversell.
//
// Mixed-version safety: an old client writes transactions without touching
// the guard. Before any decrementing write, the new client re-queries the
// desk's transactions for the day and merges them over the guard entries
// (queried truth wins per doc id; guard-only entries are new-client writes
// the query snapshot may have missed). Drift therefore self-heals on the
// next decrement instead of compounding. The residual window is an
// old-client decrement landing between the new client's query and its
// transaction commit — documented in the upgrade report; only Cloud
// Functions (or all staff on the new version) closes it completely.

function finiteNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

export function normalizeGuardEntry(entry) {
    if (!entry || typeof entry !== 'object') return { t: '', s: 0, c: 0, m: 0 };
    return {
        t: typeof entry.t === 'string' ? entry.t : '',
        s: Math.trunc(finiteNum(entry.s)),
        c: Math.round(finiteNum(entry.c) * 100) / 100,
        m: Math.round(finiteNum(entry.m) * 100) / 100
    };
}

export function isZeroGuardEntry(entry) {
    const e = normalizeGuardEntry(entry);
    return e.s === 0 && e.c === 0 && e.m === 0;
}

// Later maps win per doc id (queried truth overrides stale guard entries).
export function mergeGuardEntries(...maps) {
    const merged = {};
    for (const map of maps) {
        if (!map || typeof map !== 'object') continue;
        for (const [docId, entry] of Object.entries(map)) {
            if (!docId) continue;
            merged[docId] = normalizeGuardEntry(entry);
        }
    }
    return merged;
}

export function computeGuardBalances({ openingInventory = {}, openingCash = 0, entries = {} } = {}) {
    const stock = {};
    for (const [trackAs, qty] of Object.entries(openingInventory || {})) {
        stock[trackAs] = Math.trunc(finiteNum(qty));
    }
    let cash = Math.round(finiteNum(openingCash) * 100) / 100;
    let mfs = 0;
    for (const entry of Object.values(entries || {})) {
        const e = normalizeGuardEntry(entry);
        if (e.t && e.s !== 0) stock[e.t] = (stock[e.t] || 0) + e.s;
        cash = Math.round((cash + e.c) * 100) / 100;
        mfs = Math.round((mfs + e.m) * 100) / 100;
    }
    return { stock, cash, mfs };
}

/**
 * Decide whether applying newEntries (docId -> entry, replacing any prior
 * entry for that doc) keeps stock/cash/MFS at or above zero.
 * A floor is violated only when the balance goes negative AND worsens —
 * improving an already-negative balance (e.g. after an offline oversell)
 * is always allowed, and increments are never blocked.
 */
export function evaluateGuard({
    openingInventory = {},
    openingCash = 0,
    guardEntries = {},
    queriedEntries = null,
    newEntries = {},
    allowNegativeStock = false,
    allowNegativeCash = false,
    allowNegativeMfs = false
} = {}) {
    const baseEntries = mergeGuardEntries(guardEntries, queriedEntries || {});
    const before = computeGuardBalances({ openingInventory, openingCash, entries: baseEntries });
    const mergedEntries = mergeGuardEntries(baseEntries, newEntries);
    const after = computeGuardBalances({ openingInventory, openingCash, entries: mergedEntries });

    const violations = [];
    const touchedTracks = new Set();
    for (const entry of Object.values(newEntries || {})) {
        const e = normalizeGuardEntry(entry);
        if (e.t) touchedTracks.add(e.t);
    }
    if (!allowNegativeStock) {
        for (const trackAs of touchedTracks) {
            const b = before.stock[trackAs] || 0;
            const a = after.stock[trackAs] || 0;
            if (a < 0 && a < b) {
                violations.push({ kind: 'stock', trackAs, availableBefore: b, availableAfter: a });
            }
        }
    }
    if (!allowNegativeCash && after.cash < 0 && after.cash < before.cash) {
        violations.push({ kind: 'cash', availableBefore: before.cash, availableAfter: after.cash });
    }
    if (!allowNegativeMfs && after.mfs < 0 && after.mfs < before.mfs) {
        violations.push({ kind: 'mfs', availableBefore: before.mfs, availableAfter: after.mfs });
    }
    return { ok: violations.length === 0, violations, before, after, mergedEntries };
}

// Prune zero entries when the map grows large so the session doc stays
// small; zero entries only matter as tombstones overriding stale guard
// entries, and a fresh query re-derives them when needed.
export function pruneGuardEntries(entries, maxEntries = 800) {
    const keys = Object.keys(entries || {});
    if (keys.length <= maxEntries) return entries;
    const pruned = {};
    for (const [docId, entry] of Object.entries(entries)) {
        if (!isZeroGuardEntry(entry)) pruned[docId] = entry;
    }
    return pruned;
}
