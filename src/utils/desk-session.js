// src/utils/desk-session.js
// Shared, pure session-selection + drawer-name rules for the Live Floor map
// and Desk Transfer. Both surfaces MUST agree on which open sessions exist
// today and what a drawer is called — otherwise a drawer can be visible on
// Floor yet missing from the transfer target list (reported 2026-12-19).

export function isPersonalDrawerId(deskId) {
    return Boolean(deskId && String(deskId).startsWith('personal_'));
}

function openedAtMillis(openedAt) {
    if (!openedAt) return 0;
    if (typeof openedAt.toMillis === 'function') return openedAt.toMillis();
    if (openedAt.seconds) return openedAt.seconds * 1000;
    const parsed = Date.parse(openedAt);
    return Number.isFinite(parsed) ? parsed : 0;
}

/** dd/mm/yyyy in Asia/Dhaka for a timestamp — same format as getStrictDate(). */
export function dhakaDateStr(millis) {
    if (!millis) return '';
    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric'
        }).formatToParts(new Date(millis));
        const get = (type) => parts.find(p => p.type === type)?.value || '';
        return `${get('day')}/${get('month')}/${get('year')}`;
    } catch (_) {
        return '';
    }
}

/**
 * Is this open session one of today's? dateStr is the primary stamp, but a
 * session opened today must not be dropped solely because dateStr is
 * missing/legacy/mismatched — openedAt (Dhaka) decides then. A session
 * opened on a previous day stays excluded even if left open.
 */
export function isSessionForToday(data, todayStr) {
    if (!data || !data.deskId) return false;
    if (data.dateStr === todayStr) return true;
    const opened = openedAtMillis(data.openedAt);
    return opened > 0 && dhakaDateStr(opened) === todayStr;
}

/**
 * Select today's open sessions from the raw open-sessions list.
 * Order matters: filter to today FIRST, then dedupe by deskId keeping the
 * newest session. Deduping before the date filter let a stale session from
 * a previous day (left open, newer openedAt) shadow today's session, which
 * was then dropped by the date check — the drawer vanished from transfers
 * while Floor (which filtered first) still showed it.
 * Entries are { id, data } as produced by the open_sessions cache.
 */
export function selectTodaysOpenSessions(openSessionsList, todayStr) {
    const uniqueDesks = new Map();
    (Array.isArray(openSessionsList) ? openSessionsList : []).forEach(entry => {
        const data = entry?.data;
        if (!isSessionForToday(data, todayStr)) return;
        const existing = uniqueDesks.get(data.deskId);
        if (!existing || openedAtMillis(data.openedAt) > openedAtMillis(existing.data.openedAt)) {
            uniqueDesks.set(data.deskId, entry);
        }
    });
    return Array.from(uniqueDesks.values());
}

/**
 * Floor-card inclusion: personal drawers and the current desk are always
 * shown; a shared desk with no sales activity, no stock and no cash is a
 * ghost and hidden on the Floor map. Transfer destinations deliberately do
 * NOT use this ghost rule (see shouldIncludeTransferDestination): an agent
 * who just opened a shared desk has no sales/stock/cash yet, and a transfer
 * is often exactly how they receive stock.
 */
export function shouldIncludeDeskSession({ session, isMyDesk = false, currentDeskId = null, hasSalesActivity, totalStockQty, liveCash } = {}) {
    if (!session || !session.deskId) return false;
    const isCurrentDesk = Boolean(isMyDesk || (currentDeskId && session.deskId === currentDeskId));
    if (!isPersonalDrawerId(session.deskId) && !isCurrentDesk && !hasSalesActivity && totalStockQty === 0 && liveCash === 0) {
        return false;
    }
    return true;
}

/**
 * Transfer-destination inclusion: EVERY desk with today's open session is a
 * valid destination, regardless of sales activity, stock or cash — the
 * transfer may be how that agent receives their first stock. Only the
 * sender's own desk/session is excluded, by deskId/sessionId, never by
 * agent uid: the same agent's other open drawer/desk still appears.
 */
export function shouldIncludeTransferDestination({ session, sessionId = null, currentDeskId = null, currentSessionId = null } = {}) {
    if (!session || !session.deskId) return false;
    if (currentDeskId && session.deskId === currentDeskId) return false;
    if (currentSessionId && sessionId && sessionId === currentSessionId) return false;
    return true;
}

const GENERIC_AGENT_NAMES = new Set(['', 'agent', 'system', 'system auto-rollover', 'personal drawer', 'my drawer']);

function cleanName(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function firstNameOf(value) {
    const name = cleanName(value);
    return name ? name.split(/\s+/)[0] : '';
}

/** A usable agent name from session.openedBy, or '' for System/Agent/blank. */
function agentNameFromOpenedBy(openedBy) {
    const name = cleanName(openedBy);
    if (GENERIC_AGENT_NAMES.has(name.toLowerCase())) return '';
    return firstNameOf(name);
}

/** "Rahim's Drawer" -> "Rahim"; generic drawer names -> ''. */
function agentNameFromDeskName(deskName) {
    const name = cleanName(deskName);
    const match = name.match(/^(.+?)['’]s Drawer$/i);
    if (!match) return '';
    const agent = match[1].trim();
    return GENERIC_AGENT_NAMES.has(agent.toLowerCase()) ? '' : agent;
}

function formatDeskId(deskId) {
    return String(deskId || '').replace(/_/g, ' ').toUpperCase();
}

/**
 * Resolve what a drawer is called, everywhere it is shown.
 * Personal drawers: user nickname first, then displayName first name, then
 * session openedBy (never System/Agent), then a specific stored deskName,
 * else "Personal Drawer". This applies even when session.deskName is a
 * generic/stale value like "Personal Drawer" — the old floor self-heal only
 * ran when deskName was missing, so a generic name never got the nickname.
 * Shared desks keep their desk name (desk doc wins) and openedBy agent.
 * Returns { displayDeskName, agentName, isPersonalDrawer }.
 */
export function resolveDrawerDisplay({ session, userData = null, deskDocData = null } = {}) {
    const deskId = session?.deskId || '';
    if (isPersonalDrawerId(deskId)) {
        const agentName =
            cleanName(userData?.nickname) ||
            firstNameOf(userData?.displayName) ||
            agentNameFromOpenedBy(session?.openedBy) ||
            agentNameFromDeskName(session?.deskName) ||
            agentNameFromDeskName(deskDocData?.name);
        return {
            displayDeskName: agentName ? `${agentName}'s Drawer` : 'Personal Drawer',
            agentName: agentName || 'Agent',
            isPersonalDrawer: true
        };
    }
    const displayDeskName = cleanName(deskDocData?.name) || cleanName(session?.deskName) || formatDeskId(deskId);
    return {
        displayDeskName,
        agentName: agentNameFromOpenedBy(session?.openedBy) || 'Agent',
        isPersonalDrawer: false
    };
}
