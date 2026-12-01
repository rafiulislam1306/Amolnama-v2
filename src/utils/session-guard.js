// src/utils/session-guard.js
// Pure helpers for session-date validation, resilient desk/date transaction matching,
// and detecting orphaned transactions caused by overnight / stale sessions.

/**
 * Build the deterministic session document ID for a desk on a given DD/MM/YYYY date.
 */
export function getDeterministicSessionId(deskId, dateStr) {
    if (!deskId || !dateStr) return '';
    return `sess_${deskId}_${String(dateStr).replace(/\//g, '_')}`;
}

/**
 * Extract DD/MM/YYYY date from a deterministic session ID (e.g. sess_personal_uid_30_11_2026).
 * Returns null if the ID does not follow the deterministic format.
 */
export function extractDateFromSessionId(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    const match = sessionId.match(/_(\d{2})_(\d{2})_(\d{4})$/);
    if (!match) return null;
    return `${match[1]}/${match[2]}/${match[3]}`;
}

/**
 * Check whether an active session belongs to `targetDateStr` (DD/MM/YYYY).
 */
export function isSessionForDate(sessionId, sessionDateStr, targetDateStr) {
    if (!sessionId || !targetDateStr) return false;
    const embeddedDate = extractDateFromSessionId(sessionId);
    if (embeddedDate && embeddedDate !== targetDateStr) {
        return false;
    }
    if (sessionDateStr) {
        return sessionDateStr === targetDateStr;
    }
    return true;
}

/**
 * Unified rule for deciding whether a transaction belongs to a drawer on a specific date.
 * Matches by exact sessionId OR by matching deskId + dateStr so transactions stamped with
 * a stale/duplicate sessionId remain visible and counted inside the drawer.
 */
export function txBelongsToDeskOnDate(tx, { deskId = null, sessionId = null, dateStr = null } = {}) {
    if (!tx || tx.isDeleted) return false;
    const dateMatches = !dateStr || !tx.dateStr || tx.dateStr === dateStr;
    if (sessionId && tx.sessionId === sessionId && dateMatches) {
        return true;
    }
    if (deskId && dateStr && tx.deskId === deskId && tx.dateStr === dateStr) {
        return true;
    }
    return false;
}

/**
 * Find non-deleted transactions that belong to `deskId` on `dateStr` but are linked to a
 * different (stale/duplicate) sessionId than `activeSessionId`.
 */
export function findOrphanedDeskTransactions(transactions, { deskId, activeSessionId, dateStr } = {}) {
    if (!Array.isArray(transactions) || !deskId || !activeSessionId || !dateStr) return [];
    return transactions.filter(tx => (
        tx &&
        !tx.isDeleted &&
        tx.deskId === deskId &&
        tx.dateStr === dateStr &&
        tx.sessionId !== activeSessionId
    ));
}

/**
 * Identify center-level transactions (such as Floor Manager cash actions) recorded without a drawer.
 */
export function isDesklessTransaction(tx) {
    return Boolean(tx && !tx.deskId && !tx.sessionId);
}

/**
 * Filter candidate transactions for a single day's rollover/closing math.
 * Excludes soft-deleted transactions and any cross-day transaction whose dateStr
 * does not match targetDateStr (preventing overnight stale-session sales from being
 * deducted on BOTH Day 1 closing and Day 2 opening).
 */
export function filterRolloverTransactions(transactions, targetDateStr = null) {
    if (!Array.isArray(transactions)) return [];
    return transactions.filter(tx => {
        if (!tx || tx.isDeleted) return false;
        if (targetDateStr && tx.dateStr && tx.dateStr !== targetDateStr) {
            return false;
        }
        return true;
    });
}

/**
 * Pure midnight rollover & stale-session decision helper used by visibility/focus/timer checks.
 * Works for BOTH desk agents AND deskless roles (Managers / Owners).
 */
export function evaluateMidnightRollover({
    lastKnownTodayStr = '',
    nowTodayStr = '',
    pickerDateStr = '',
    hasDesk = false,
    currentSessionId = null,
    currentSessionDate = ''
} = {}) {
    if (!nowTodayStr) {
        return {
            dateChanged: false,
            needsDeskRefresh: false,
            needsCenterRefresh: false,
            shouldAdvancePicker: false
        };
    }

    const dateChanged = Boolean(lastKnownTodayStr && lastKnownTodayStr !== nowTodayStr);
    const deskSessionStale = Boolean(
        hasDesk && (!currentSessionId || !isSessionForDate(currentSessionId, currentSessionDate, nowTodayStr))
    );
    const shouldAdvancePicker = Boolean(
        dateChanged && (!pickerDateStr || pickerDateStr === lastKnownTodayStr)
    );

    return {
        dateChanged,
        needsDeskRefresh: deskSessionStale,
        needsCenterRefresh: dateChanged && !deskSessionStale,
        shouldAdvancePicker
    };
}
