// src/utils/impersonation.js
// Pure helpers for verified Center Admin impersonation ("Act As User").

export const IMPERSONATION_STORAGE_KEY = 'amolnama_impersonate_uid';

export const DEFAULT_AVATAR_SVG =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23666666'%3E%3Cpath d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/%3E%3C/svg%3E";

/**
 * Only a verified Center Admin (realUserRole === 'admin') may impersonate
 * another registered user. Self-impersonation and non-admin roles are rejected.
 */
export function canStartImpersonation({ realUserRole, realUid, targetUid }) {
    if (realUserRole !== 'admin') return false;
    const cleanReal = String(realUid || '').trim();
    const cleanTarget = String(targetUid || '').trim();
    if (!cleanReal || !cleanTarget) return false;
    if (cleanReal === cleanTarget) return false;
    return true;
}

/**
 * Formats an internal role slug into a clear human-readable badge label.
 */
export function formatRoleDisplayName(role) {
    if (role === 'admin') return 'Center Admin';
    if (role === 'owner') return 'System Owner';
    if (role === 'center_manager') return 'Center Manager';
    if (role === 'manager') return 'Floor Manager';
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
    const photoURL = typeof data.photoURL === 'string' && data.photoURL.trim() ? data.photoURL.trim() : null;
    const role = data.role || 'user';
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
        canPerformCashActions
    };
}

/**
 * Returns lightweight audit metadata when an Admin is actively acting on behalf
 * of another user, or null during normal (non-impersonated) sessions.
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
    return {
        actedByAdminUid: adminUid,
        actedByAdminName: adminName
    };
}

export function readStoredImpersonationUid() {
    try {
        if (typeof sessionStorage === 'undefined') return null;
        const val = sessionStorage.getItem(IMPERSONATION_STORAGE_KEY);
        const trimmed = val ? String(val).trim() : '';
        return trimmed || null;
    } catch (_) {
        return null;
    }
}

export function writeStoredImpersonationUid(uid) {
    try {
        if (typeof sessionStorage === 'undefined') return;
        const trimmed = String(uid || '').trim();
        if (trimmed) {
            sessionStorage.setItem(IMPERSONATION_STORAGE_KEY, trimmed);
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

    if (textEl) {
        textEl.innerText = `Acting as ${targetName} (${roleLabel})`;
    }
    banner.style.display = 'flex';
    return true;
}

