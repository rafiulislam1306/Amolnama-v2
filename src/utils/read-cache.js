// src/utils/read-cache.js
// Pure TTL + in-flight deduplication cache and Firestore free-plan query helpers.

export const CACHE_TTL = {
    SESSIONS_TODAY_MS: 60 * 1000,         // 1 minute for today's sessions
    SESSIONS_HISTORICAL_MS: 5 * 60 * 1000, // 5 minutes for read-only past dates
    OPEN_SESSIONS_MS: 45 * 1000,          // 45 seconds for live open desks metadata
    DESK_AGENTS_MS: 2 * 60 * 1000,        // 2 minutes for assigned agents label
    DOC_LOOKUP_MS: 5 * 60 * 1000,         // 5 minutes for user/desk name lookups
    HISTORICAL_TXS_MS: 5 * 60 * 1000,     // 5 minutes for read-only past date ledgers
    RECYCLE_ARCHIVE_MS: 5 * 60 * 1000,    // 5 minutes for completed/cancelled recycle SIMs
    GLOBAL_SETTINGS_MS: 10 * 60 * 1000    // 10 minutes for global catalog/settings
};

export const ACTIVE_RECYCLE_STATUSES = ['applied', 'arrived', 'scheduled'];
export const ARCHIVE_RECYCLE_STATUSES = ['completed', 'cancelled'];

export function createReadCache() {
    const store = new Map();
    const inflight = new Map();
    let hits = 0;
    let misses = 0;
    let deduped = 0;

    return {
        get(key, ttlMs, now = Date.now()) {
            const entry = store.get(key);
            if (!entry) return undefined;
            if (typeof ttlMs === 'number' && ttlMs >= 0 && (now - entry.ts) > ttlMs) {
                store.delete(key);
                return undefined;
            }
            hits += 1;
            return entry.value;
        },

        set(key, value, now = Date.now()) {
            store.set(key, { value, ts: now });
            return value;
        },

        async getOrFetch(key, ttlMs, fetcher, { forceRefresh = false } = {}) {
            if (!forceRefresh) {
                const cached = this.get(key, ttlMs);
                if (cached !== undefined) return cached;
            }

            if (inflight.has(key)) {
                deduped += 1;
                return inflight.get(key);
            }

            misses += 1;
            const promise = Promise.resolve()
                .then(() => fetcher())
                .then((result) => {
                    store.set(key, { value: result, ts: Date.now() });
                    return result;
                })
                .finally(() => {
                    inflight.delete(key);
                });

            inflight.set(key, promise);
            return promise;
        },

        invalidate(key) {
            store.delete(key);
            inflight.delete(key);
        },

        invalidatePrefix(prefix) {
            for (const key of store.keys()) {
                if (key.startsWith(prefix)) store.delete(key);
            }
            for (const key of inflight.keys()) {
                if (key.startsWith(prefix)) inflight.delete(key);
            }
        },

        clear() {
            store.clear();
            inflight.clear();
            hits = 0;
            misses = 0;
            deduped = 0;
        },

        stats() {
            return { hits, misses, deduped, size: store.size };
        }
    };
}

export const ReadCache = createReadCache();

export function invalidateDeskCaches(cache = ReadCache) {
    cache.invalidatePrefix('sessions_date:');
    cache.invalidatePrefix('open_sessions:');
    cache.invalidatePrefix('desk_agents:');
    cache.invalidatePrefix('desk_doc:');
}

export function invalidateUserCaches(cache = ReadCache) {
    cache.invalidatePrefix('user_doc:');
    cache.invalidatePrefix('desk_agents:');
}

/**
 * Only today's active date requires a live onSnapshot listener.
 * Read-only past dates use a 1-time cached getDocs query to save Firestore reads.
 */
export function shouldUseRealtimeTxListener({ isToday } = {}) {
    return Boolean(isToday);
}

/**
 * Avoid tearing down and re-subscribing to today's transaction listener when
 * we are already actively subscribed to the exact same date.
 */
export function shouldReuseActiveTxListener({
    activeDateStr,
    targetDateStr,
    isToday,
    hasUnsubscribe,
    forceRefresh = false
} = {}) {
    if (forceRefresh) return false;
    if (!isToday || !hasUnsubscribe) return false;
    if (!activeDateStr || !targetDateStr) return false;
    return String(activeDateStr) === String(targetDateStr);
}

/**
 * Completed & cancelled Recycle SIM entries are loaded lazily on demand
 * rather than streamed on every login.
 */
export function shouldLoadRecycleArchive({ activeFilterStatus = 'all', searchQuery = '', archiveLoaded = false } = {}) {
    if (archiveLoaded) return false;
    if (activeFilterStatus === 'completed' || activeFilterStatus === 'cancelled') return true;
    const trimmed = String(searchQuery || '').trim();
    return trimmed.length >= 3;
}

/**
 * Resolves yesterday's closing inventory directly from a desk document's stored
 * pointer/snapshot so morning rollovers cost 0-1 reads instead of scanning every
 * historical session ever created for that desk.
 */
export function resolveCarryOverFromDeskDoc(deskData, todayStr) {
    if (!deskData || typeof deskData !== 'object') {
        return { canSkipHistoryScan: false, carryOverInv: null, pointerSessionId: null, lastSessionDate: null };
    }

    const lastDate = deskData.lastSessionDate || null;
    const lastId = deskData.lastSessionId || null;
    const lastInv = deskData.lastClosingInventory;
    const snapshotValid = deskData.closingSnapshotValid !== false;

    if (
        deskData.status === 'closed' &&
        snapshotValid &&
        lastDate &&
        lastDate !== todayStr &&
        lastInv &&
        typeof lastInv === 'object' &&
        !Array.isArray(lastInv)
    ) {
        return {
            canSkipHistoryScan: true,
            carryOverInv: { ...lastInv },
            pointerSessionId: lastId,
            lastSessionDate: lastDate
        };
    }

    const pointerSessionId =
        (lastId && lastId !== 'null')
            ? lastId
            : (deskData.currentSessionId && deskData.currentSessionId !== 'null' ? deskData.currentSessionId : null);

    return {
        canSkipHistoryScan: false,
        carryOverInv: null,
        pointerSessionId,
        lastSessionDate: lastDate
    };
}
