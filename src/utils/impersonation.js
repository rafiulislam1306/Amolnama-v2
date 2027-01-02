// src/utils/impersonation.js
// Pure helpers for verified Center Admin impersonation ("Act As User").
//
// Security (audit P1-1): impersonation is time-boxed to 30 minutes. The
// sessionStorage record is JSON { uid, startedAt } so a stale tab/reload
// cannot silently resume acting as another user hours later. Legacy plain
// -uid records (written before this upgrade, possibly mid-shift) are treated
// as starting now exactly once and rewritten in the new format, so an
// in-progress shift is not kicked out by the upgrade itself.
import { safeImageUrl } from './helpers.js';
import { isAdminRole, normalizeRole, roleIn } from './roles.js';

export const IMPERSONATION_STORAGE_KEY = 'amolnama_impersonate_uid';
export const IMPERSONATION_TTL_MS = 30 * 60 * 1000;

export const DEFAULT_AVATAR_SVG =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23666666'%3E%3Cpath d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/%3E%3C/svg%3E";

/**
 * Pre-upgrade rule restored 2026-12-16: only a verified Center Admin
 * (the REAL signed-in role, never the impersonated/effective role) may
 * impersonate another registered user. Owner and all other roles cannot.
 */
export function canStartImpersonation({ realUserRole, realUid, targetUid }) {
    if (!isAdminRole(realUserRole)) return false;
    const cleanReal = String(realUid || '').trim();
    const cleanTarget = String(targetUid || '').trim();
    if (!cleanReal || !cleanTarget) return false;
    if (cleanReal === cleanTarget) return false;
    return true;
}

/** The role of the real signed-in user, ignoring any impersonated role. */
export function getRealRole(appState) {
    if (!appState) return 'user';
    if (appState.realUser) return normalizeRole(appState.realUserRole);
    return normalizeRole(appState.currentUserRole);
}

/**
 * Consistent privileged-action guard (audit P1-4): checks the REAL role so
 * an admin acting as a floor agent keeps admin rights, and — critically —
 * acting as an admin/owner never grants them. Pure; callers show the alert.
 */
export function requireRealRole(appState, roles = ['admin', 'owner']) {
    if (!appState) return false;
    if (appState.realUserApproved === false) return false;
    const allowed = Array.isArray(roles) ? roles : [roles];
    return roleIn(getRealRole(appState), allowed);
}

export function isImpersonationExpired(startedAt, now = Date.now(), ttlMs = IMPERSONATION_TTL_MS) {
    const start = Number(startedAt);
    if (!Number.isFinite(start) || start <= 0) return true;
    // A start time far in the future means a tampered/clock-skewed record.
    if (start - now > 5 * 60 * 1000) return true;
    return now - start >= ttlMs;
}

/**
 * Parses a stored impersonation record. Returns
 * { uid, startedAt, legacy, expired } or null when absent/unusable.
 * Legacy plain-uid strings get startedAt = now (one-time grace, see header).
 */
export function parseStoredImpersonation(raw, now = Date.now()) {
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text) return null;
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            const uid = String(parsed?.uid || '').trim();
            const startedAt = Number(parsed?.startedAt);
            if (!uid || !Number.isFinite(startedAt) || startedAt <= 0) return null;
            return { uid, startedAt, legacy: false, expired: isImpersonationExpired(startedAt, now) };
        } catch (_) {
            return null;
        }
    }
    // Legacy format: bare uid with no timestamp.
    return { uid: text, startedAt: now, legacy: true, expired: false };
}

/**
 * Formats an internal role slug into a clear human-readable badge label.
 */
export function formatRoleDisplayName(role) {
    const slug = normalizeRole(role);
    if (slug === 'super_admin') return 'Super Admin';
    if (slug === 'admin') return 'Center Admin';
    if (slug === 'owner') return 'System Owner';
    if (slug === 'center_manager') return 'Center Manager';
    if (slug === 'manager') return 'Floor Manager';
    return 'Floor Agent';
}

/**
 * Builds the effective AppState user object and profile metadata for an
 * impersonated account from its Firestore `users/{uid}` document.
 */
export function buildImpersonatedUserProfile(targetUid, targetData = {}) {
    const uid = String(targetUid || '').trim();
    const data = targetData && typeof targetData === 'object' ? targetData : {};
    const email = data.email || null;
    const nickname = typeof data.nickname === 'string' ? data.nickname.trim() : '';
    const displayName =
        (typeof data.displayName === 'string' && data.displayName.trim()) ||
        nickname ||
        (email ? String(email).split('@')[0] : 'User');
    const photoURL = safeImageUrl(typeof data.photoURL === 'string' ? data.photoURL.trim() : '', '') || null;
    const role = normalizeRole(data.role);
    const canPerformCashActions = Boolean(data.canPerformCashActions);

    return {
        user: {
            uid,
            email,
            displayName,
            photoURL,
            providerData: []
        },
        role,
        nickname,
        displayName,
        canPerformCashActions,
        approved: data.approved,
        disabled: data.disabled === true
    };
}

/**
 * Audit metadata stamped on writes made while acting as another user, or
 * null during normal sessions. Carries the REAL actor's uid/name and when
 * the impersonation began (audit P1-1/P2-5), keeping the legacy
 * actedByAdmin* keys other screens already read.
 */
export function getImpersonationAuditMeta(appState) {
    if (!appState || !appState.isImpersonating) return null;
    const adminUid = appState.realUser?.uid;
    if (!adminUid) return null;
    const adminName =
        appState.realUserNickname ||
        appState.realUserDisplayName ||
        appState.realUser?.displayName ||
        'Center Admin';
    const startedAt = Number(appState.impersonationStartedAt);
    return {
        actedByAdminUid: adminUid,
        actedByAdminName: adminName,
        realUid: adminUid,
        realName: adminName,
        impersonationStartedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null
    };
}

/**
 * Reads the stored impersonation session, enforcing the 30-minute expiry.
 * Expired/corrupt records are cleared; legacy plain-uid records are
 * rewritten once as JSON stamped now. Returns { uid, startedAt } or null.
 */
export function readStoredImpersonation(now = Date.now()) {
    try {
        if (typeof sessionStorage === 'undefined') return null;
        const parsed = parseStoredImpersonation(sessionStorage.getItem(IMPERSONATION_STORAGE_KEY), now);
        if (!parsed) return null;
        if (parsed.expired) {
            sessionStorage.removeItem(IMPERSONATION_STORAGE_KEY);
            return null;
        }
        if (parsed.legacy) {
            sessionStorage.setItem(
                IMPERSONATION_STORAGE_KEY,
                JSON.stringify({ uid: parsed.uid, startedAt: parsed.startedAt })
            );
        }
        return { uid: parsed.uid, startedAt: parsed.startedAt };
    } catch (_) {
        return null;
    }
}

export function readStoredImpersonationUid() {
    return readStoredImpersonation()?.uid || null;
}

export function writeStoredImpersonationUid(uid, startedAt = Date.now()) {
    try {
        if (typeof sessionStorage === 'undefined') return;
        const trimmed = String(uid || '').trim();
        if (trimmed) {
            const start = Number(startedAt);
            sessionStorage.setItem(
                IMPERSONATION_STORAGE_KEY,
                JSON.stringify({ uid: trimmed, startedAt: Number.isFinite(start) && start > 0 ? start : Date.now() })
            );
        } else {
            sessionStorage.removeItem(IMPERSONATION_STORAGE_KEY);
        }
    } catch (_) {
        // Ignore storage restrictions
    }
}

export function clearStoredImpersonationUid() {
    try {
        if (typeof sessionStorage === 'undefined') return;
        sessionStorage.removeItem(IMPERSONATION_STORAGE_KEY);
    } catch (_) {
        // Ignore storage restrictions
    }
}

/**
 * Updates the persistent top impersonation banner and body state class.
 * Uses safe text assignment (innerText/textContent) to prevent HTML injection.
 */
export function renderImpersonationBanner(appState) {
    if (typeof document === 'undefined') return false;
    const banner = document.getElementById('impersonation-banner');
    const textEl = document.getElementById('impersonation-banner-text');
    const isActive = Boolean(appState && appState.isImpersonating && appState.currentUser);

    if (document.body && document.body.classList) {
        document.body.classList.toggle('is-impersonating', isActive);
    }

    if (!banner) return isActive;

    if (!isActive) {
        banner.style.display = 'none';
        return false;
    }

    const targetName =
        appState.userNickname ||
        appState.userDisplayName ||
        appState.currentUser?.displayName ||
        'User';
    const roleLabel = formatRoleDisplayName(appState.currentUserRole);
    const startedAt = Number(appState.impersonationStartedAt);
    let expiryNote = '';
    if (Number.isFinite(startedAt) && startedAt > 0) {
        const remainingMs = IMPERSONATION_TTL_MS - (Date.now() - startedAt);
        expiryNote = remainingMs > 0
            ? ` · expires in ${Math.max(1, Math.ceil(remainingMs / 60000))}m`
            : ' · expired';
    }

    if (textEl) {
        textEl.innerText = `Acting as ${targetName} (${roleLabel})${expiryNote}`;
    }
    banner.style.display = 'flex';
    return true;
}
