// src/features/auth.js
import { auth, db } from '../config/firebase.js';
import { setPersistence, browserLocalPersistence, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signOut, EmailAuthProvider, linkWithCredential, signInWithEmailAndPassword, updatePassword, updateEmail, reauthenticateWithPopup, reauthenticateWithCredential } from "firebase/auth";
import { doc, setDoc, updateDoc, serverTimestamp, terminate, clearIndexedDbPersistence, waitForPendingWrites } from "firebase/firestore";
import { showAppAlert, showFlashMessage, openModal, closeModal, markInputError, clearInputError, refreshInert } from '../utils/ui-helpers.js';
import { formatUserIdentifier, safeStorageGetJson, safeImageUrl, generateUuid, getStrictDate } from '../utils/helpers.js';
import { AppState, resetAppState } from '../core/state.js';
import { initUserData } from '../core/app-init.js';
import { getTxListenerUnsubscribe, setTxListenerUnsubscribe } from './reports.js';
import { getRecycleAttentionCount } from './recycle.js';
import {
    canStartImpersonation,
    formatRoleDisplayName,
    writeStoredImpersonationUid,
    clearStoredImpersonationUid,
    isImpersonationExpired,
    requireRealRole,
    DEFAULT_AVATAR_SVG,
    renderImpersonationBanner
} from '../utils/impersonation.js';
import { ReadCache } from '../utils/read-cache.js';

let isSwitchingAccount = false;

function getCleanPhoneNumber(phone) {
    let clean = String(phone || '').replace(/[\s\-\(\)\+]/g, '');
    if (clean.startsWith('880')) {
        clean = clean.substring(2);
    }
    if (clean && !clean.startsWith('0')) {
        clean = '0' + clean;
    }
    return clean;
}

function getPhoneVirtualEmail(phone) {
    const clean = getCleanPhoneNumber(phone);
    return `phone_${clean}@amolnama.internal`;
}

export function normalizePhoneNumber(phone) {
    return getCleanPhoneNumber(phone);
}

// ==========================================
//   PIN SECURITY (audit P1-3)
// ==========================================
// No OTP (deferred): the PIN is a full password equivalent, so weak PINs are
// rejected at set-time and guessing is slowed by a client lockout on top of
// Firebase's own too-many-requests throttling. The client lockout can be
// cleared by wiping site data — it is a speed bump, not the real barrier.
export const PIN_MIN_LENGTH = 6;
export const PIN_MAX_LENGTH = 8;
export const PIN_MAX_FAILED_ATTEMPTS = 5;
export const PIN_LOCKOUT_MS = 5 * 60 * 1000;
export const IDLE_LOCK_MS = 15 * 60 * 1000;
const PIN_LOCKOUT_STORAGE_KEY = 'amolnama_pin_lockout';
const WEAK_PINS = new Set([
    '123456', '654321', '000000', '111111', '222222', '333333', '444444',
    '555555', '666666', '777777', '888888', '999999', '123123', '112233',
    '121212', '123321', '012345', '543210', '1234567', '7654321',
    '12345678', '87654321', '00000000', '11111111', '12341234'
]);

export function isWeakPin(pin, phone = '') {
    const value = String(pin || '').trim();
    if (!/^\d+$/.test(value)) return true;
    if (value.length < PIN_MIN_LENGTH || value.length > PIN_MAX_LENGTH) return true;
    if (WEAK_PINS.has(value)) return true;
    if (/^(\d)\1+$/.test(value)) return true; // all same digit
    // Straight ascending / descending runs (012345, 987654, ...)
    let ascending = true;
    let descending = true;
    for (let i = 1; i < value.length; i++) {
        if (Number(value[i]) !== Number(value[i - 1]) + 1) ascending = false;
        if (Number(value[i]) !== Number(value[i - 1]) - 1) descending = false;
    }
    if (ascending || descending) return true;
    // Simple repeats of a 2- or 3-digit block (121212, 123123, ...)
    for (const blockLen of [2, 3]) {
        if (value.length % blockLen === 0) {
            const block = value.slice(0, blockLen);
            if (block.repeat(value.length / blockLen) === value) return true;
        }
    }
    // PIN equal to the phone number's suffix is guessable from the number.
    const cleanPhone = getCleanPhoneNumber(phone);
    if (cleanPhone && cleanPhone.length >= value.length && cleanPhone.endsWith(value)) return true;
    return false;
}

export function isPinLockedOut(state, now = Date.now()) {
    return Boolean(state && Number(state.lockedUntil) > now);
}

/** Pure lockout transition: returns the next persisted state after a failure. */
export function registerPinFailure(state, now = Date.now()) {
    const prev = state && typeof state === 'object' ? state : {};
    if (isPinLockedOut(prev, now)) return { count: PIN_MAX_FAILED_ATTEMPTS, lockedUntil: Number(prev.lockedUntil), lastFailAt: now };
    // Failures older than the lockout window no longer count toward a lock.
    const recent = Number(prev.lastFailAt) > 0 && now - Number(prev.lastFailAt) < PIN_LOCKOUT_MS;
    const count = (recent ? Number(prev.count) || 0 : 0) + 1;
    return {
        count,
        lockedUntil: count >= PIN_MAX_FAILED_ATTEMPTS ? now + PIN_LOCKOUT_MS : 0,
        lastFailAt: now
    };
}

function readPinLockoutState() {
    const parsed = safeStorageGetJson(PIN_LOCKOUT_STORAGE_KEY, null);
    return parsed && typeof parsed === 'object' ? parsed : { count: 0, lockedUntil: 0, lastFailAt: 0 };
}

function writePinLockoutState(state) {
    try { localStorage.setItem(PIN_LOCKOUT_STORAGE_KEY, JSON.stringify(state)); } catch (_) {}
}

function clearPinLockoutState() {
    try { localStorage.removeItem(PIN_LOCKOUT_STORAGE_KEY); } catch (_) {}
}

/**
 * Splits an offline queue into the logging-out user's entries and everyone
 * else's, so logout can warn about unsynced money without destroying it.
 */
export function partitionOfflineQueue(entries, uid, ownerFields = ['queuedByUid', 'agentId', 'actedByAdminUid', 'openedByUid', 'sentByUid']) {
    const own = [];
    const others = [];
    (Array.isArray(entries) ? entries : []).forEach(entry => {
        if (!entry || typeof entry !== 'object') { others.push(entry); return; }
        const owners = ownerFields.flatMap(field => [entry[field], entry.data?.[field], entry.tx?.[field]]);
        if (uid && owners.includes(uid)) own.push(entry);
        else others.push(entry);
    });
    return { own, others };
}

// ==========================================
//   RE-AUTHENTICATION (audit P1-1/P1-2/P1-3)
// ==========================================
// Sensitive actions (starting impersonation, changing the PIN, unlocking an
// idle session) require proving identity again. Google accounts re-auth via
// popup; phone+PIN accounts via a masked PIN prompt (never window.prompt,
// which echoes the PIN in plain text on a shared shop device).
const RECENT_LOGIN_MS = 5 * 60 * 1000;

function promptForPinCredential(title, message) {
    return new Promise(resolve => {
        if (typeof document === 'undefined' || !document.body) { resolve(null); return; }
        document.getElementById('modal-reauth-pin')?.remove?.();
        const overlay = document.createElement('div');
        overlay.id = 'modal-reauth-pin';
        overlay.className = 'modal-overlay active';
        overlay.style.cssText = 'z-index:10003;display:flex;align-items:center;justify-content:center;';
        overlay.innerHTML = `
            <div style="background:var(--surface-color,#fff);color:var(--text-primary,#111);border-radius:18px;padding:24px;max-width:340px;width:calc(100% - 40px);box-shadow:0 12px 40px rgba(0,0,0,0.25);">
                <h3 style="margin:0 0 8px;font-size:1.05rem;font-weight:800;"></h3>
                <p style="margin:0 0 16px;font-size:0.88rem;color:var(--text-secondary,#555);"></p>
                <input type="password" inputmode="numeric" autocomplete="current-password" maxlength="8"
                    style="width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid var(--border-color,#ccc);font-size:1.1rem;letter-spacing:4px;text-align:center;background:var(--bg-color,#fff);color:var(--text-primary,#111);"
                    aria-label="Enter your PIN">
                <div style="display:flex;gap:10px;margin-top:16px;">
                    <button type="button" data-reauth-cancel style="flex:1;padding:12px;border-radius:12px;border:1px solid var(--border-color,#ccc);background:transparent;color:var(--text-primary,#111);font-weight:700;cursor:pointer;">Cancel</button>
                    <button type="button" data-reauth-confirm style="flex:1;padding:12px;border-radius:12px;border:none;background:var(--accent-color,#007bff);color:#fff;font-weight:800;cursor:pointer;">Confirm</button>
                </div>
            </div>`;
        overlay.querySelector('h3').innerText = title;
        overlay.querySelector('p').innerText = message;
        const input = overlay.querySelector('input');
        const finish = (value) => { overlay.remove(); resolve(value); };
        overlay.querySelector('[data-reauth-cancel]').addEventListener('click', () => finish(null));
        overlay.querySelector('[data-reauth-confirm]').addEventListener('click', () => finish(input.value.trim() || null));
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(input.value.trim() || null); });
        overlay.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); finish(null); }
        });
        overlay.addEventListener('click', (e) => e.stopPropagation());
        document.body.appendChild(overlay);
        setTimeout(() => { try { input.focus(); } catch (_) {} }, 50);
    });
}

function hasRecentLogin(user) {
    const last = Date.parse(user?.metadata?.lastSignInTime || '');
    return Number.isFinite(last) && Date.now() - last < RECENT_LOGIN_MS;
}

/**
 * Re-authenticates the REAL signed-in user. Returns true on success.
 * `force: true` always prompts (idle unlock); otherwise a sign-in within
 * the last 5 minutes counts as recent. Never re-auths as an impersonated
 * user — auth.currentUser is always the real account.
 */
export async function reauthenticateCurrentUser({ force = false, title = 'Confirm Your Identity', message = 'Please confirm it is you to continue.' } = {}) {
    const user = auth.currentUser;
    if (!user) return false;
    if (!force && hasRecentLogin(user)) return true;
    const providers = Array.isArray(user.providerData) ? user.providerData : [];
    const googleProvider = providers.find(pr => pr.providerId === 'google.com');
    const passwordProvider = providers.find(pr => pr.providerId === 'password' && pr.email);
    if (googleProvider) {
        try {
            await reauthenticateWithPopup(user, new GoogleAuthProvider());
            return true;
        } catch (err) {
            // Popup closed / different Google account: fall through to PIN
            // when the account also has one, otherwise fail closed.
            if (!passwordProvider) return false;
        }
    }
    if (passwordProvider) {
        const pin = await promptForPinCredential(title, message);
        if (!pin) return false;
        try {
            await reauthenticateWithCredential(user, EmailAuthProvider.credential(passwordProvider.email, pin));
            return true;
        } catch (_) {
            return false;
        }
    }
    return false;
}

// ==========================================
//   IDLE SESSION LOCK (audit P1-2)
// ==========================================
// Shared shop device: after 15 minutes without interaction the screen locks
// and needs re-authentication. Data stays loaded (a mid-shift lock must not
// lose the drawer), but nothing is visible or tappable behind the overlay.
let idleTimer = null;
let lastActivityAt = Date.now();
let idleListenersBound = false;
let impersonationWatchTimer = null;

function hideSessionLock() {
    AppState.sessionLocked = false;
    try { localStorage.removeItem('amolnama_locked_at'); localStorage.setItem('amolnama_last_activity', String(Date.now())); } catch (_) {}
    document.getElementById('modal-session-lock')?.remove?.();
}

export function lockSessionNow() {
    if (!auth.currentUser || AppState.sessionLocked) return false;
    if (AppState.realUserApproved === false) return false; // pending screen already blocks
    // Unlock needs network re-auth; locking while offline would trap the
    // agent out of the till with unsynced money (review H8). Defer instead.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    if (typeof document === 'undefined' || !document.body) return false;
    AppState.sessionLocked = true;
    try { localStorage.setItem('amolnama_locked_at', String(Date.now())); } catch (_) {}
    document.getElementById('modal-session-lock')?.remove?.();
    const overlay = document.createElement('div');
    overlay.id = 'modal-session-lock';
    overlay.className = 'modal-overlay active';
    overlay.setAttribute('role', 'dialog'); overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-label', 'Session locked');
    overlay.style.cssText = 'z-index:10002;display:flex;align-items:center;justify-content:center;background:var(--bg-color,#0e1621);';
    const who = AppState.realUserNickname || AppState.realUserDisplayName || auth.currentUser.displayName || 'User';
    overlay.innerHTML = `
        <div style="text-align:center;padding:32px 24px;max-width:340px;width:calc(100% - 40px);color:var(--text-primary,#fff);">
            <h2 style="margin:0 0 8px;font-size:1.3rem;font-weight:800;">Session Locked</h2>
            <p style="margin:0 0 24px;font-size:0.92rem;color:var(--text-secondary,#aaa);"></p>
            <button type="button" data-lock-unlock style="width:100%;padding:14px;border-radius:14px;border:none;background:var(--accent-color,#007bff);color:#fff;font-weight:800;font-size:1rem;cursor:pointer;margin-bottom:12px;">Unlock</button>
            <button type="button" data-lock-logout style="width:100%;padding:14px;border-radius:14px;border:1px solid var(--border-color,#444);background:transparent;color:var(--text-primary,#fff);font-weight:700;cursor:pointer;">Log Out</button>
        </div>`;
    overlay.querySelector('p').innerText = `Locked after inactivity. Signed in as ${who}. Confirm your identity to continue.`;
    overlay.querySelector('[data-lock-unlock]').addEventListener('click', () => unlockSession());
    overlay.addEventListener('click', (e) => e.stopPropagation());
        overlay.querySelector('[data-lock-logout]').addEventListener('click', () => logout());
    document.body.appendChild(overlay);
    return true;
}

let isUnlocking = false;

/** Re-authenticates and clears the idle lock. Attached to window below. */
export async function unlockSession() {
    if (!AppState.sessionLocked || isUnlocking) return false;
    isUnlocking = true;
    try {
        const ok = await reauthenticateCurrentUser({ force: true, title: 'Unlock Session', message: 'Enter your PIN to unlock.' });
        if (ok) {
            hideSessionLock();
            resetIdleTimer();
            showFlashMessage('Session unlocked');
            return true;
        }
        showAppAlert('Unlock Failed', 'Identity could not be confirmed. Please try again or log out.');
        return false;
    } finally {
        isUnlocking = false;
    }
}

if (typeof window !== 'undefined') {
    window.unlockSession = unlockSession;
    window.lockSessionNow = lockSessionNow;
}

function resetIdleTimer() {
    lastActivityAt = Date.now();
    if (idleTimer) clearTimeout(idleTimer);
    if (!auth.currentUser) return;
    idleTimer = setTimeout(() => {
        if (Date.now() - lastActivityAt >= IDLE_LOCK_MS) lockSessionNow();
        else resetIdleTimer();
    }, IDLE_LOCK_MS);
}

function noteActivity() {
    if (AppState.sessionLocked) return;
    try { localStorage.setItem('amolnama_last_activity', String(Date.now())); } catch (_) {}
    // Throttle timer churn from scroll/pointermove storms.
    if (Date.now() - lastActivityAt < 5000 && idleTimer) { lastActivityAt = Date.now(); return; }
    resetIdleTimer();
}

function startSessionGuards() {
    if (typeof document !== 'undefined' && !idleListenersBound) {
        idleListenersBound = true;
        ['pointerdown', 'keydown', 'touchstart', 'click'].forEach(evt =>
            document.addEventListener(evt, noteActivity, { passive: true }));
        document.addEventListener('visibilitychange', () => {
            // Timers are throttled in background tabs; enforce on return.
            if (!document.hidden && auth.currentUser && Date.now() - lastActivityAt >= IDLE_LOCK_MS) {
                lockSessionNow();
            }
        });
    }
    // Reload must not bypass the idle lock (review B1): re-lock if we were
    // locked before reload or idle past the limit while away.
    try {
        const lockedAt = Number(localStorage.getItem('amolnama_locked_at')) || 0;
        const lastAct = Number(localStorage.getItem('amolnama_last_activity')) || 0;
        if (lockedAt > 0 || (lastAct > 0 && Date.now() - lastAct >= IDLE_LOCK_MS)) {
            lastActivityAt = lastAct || Date.now() - IDLE_LOCK_MS;
            lockSessionNow();
        }
    } catch (_) {}
    resetIdleTimer();
    if (!impersonationWatchTimer && typeof setInterval === 'function') {
        impersonationWatchTimer = setInterval(() => { checkImpersonationExpiry(); }, 60 * 1000);
    }
}

function stopSessionGuards() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
    hideSessionLock();
}

/** Ends impersonation once its 30-minute window passes (audit P1-1). */
export async function checkImpersonationExpiry() {
    if (!AppState.isImpersonating) return false;
    if (!isImpersonationExpired(AppState.impersonationStartedAt)) return false;
    await exitImpersonation();
    showAppAlert('Acting Session Expired', 'The 30-minute acting-as session has ended. You are back on your own account.');
    return true;
}

export function initAuth(onLoginSuccess, onLogout) {
    const setupAuthState = () => {
        onAuthStateChanged(auth, user => {
            if (user) {
                document.getElementById('modal-auth').classList.remove('active');
                startSessionGuards();
                onLoginSuccess(user);
            } else {
                stopSessionGuards();
                document.getElementById('modal-auth').classList.add('active');
                onLogout();
            }
        });
    };

    setPersistence(auth, browserLocalPersistence)
      .then(setupAuthState)
      .catch((error) => {
          console.error("Error setting persistence:", error);
          setupAuthState(); // Ensure the app still boots if persistence is blocked
      });
}

export function signInWithGoogle() {
    const provider = new GoogleAuthProvider();
    signInWithPopup(auth, provider).catch(error => {
        // Generic message: raw Firebase errors leak project/config detail (P3-2).
        console.error("Google sign in error:", error?.code || error);
        const msg = error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request'
            ? "Sign-in was cancelled. Please try again."
            : "Sign-in failed. Please try again, or use phone & PIN.";
        showAppAlert("Sign-In Failed", msg);
        const errorEl = document.getElementById('auth-error');
        if (errorEl) errorEl.innerText = msg;
    });
}

// ==========================================
//   PHONE + PIN SIGN-IN HANDLERS
// ==========================================

export function showPhoneLoginView() {
    document.getElementById('auth-main-options').style.display = 'none';
    document.getElementById('auth-phone-view').style.display = 'flex';
    resetPhoneLoginView();
}

export function hidePhoneLoginView() {
    document.getElementById('auth-phone-view').style.display = 'none';
    document.getElementById('auth-main-options').style.display = 'flex';
    const errorEl = document.getElementById('auth-error');
    if (errorEl) errorEl.innerText = '';
}

export function resetPhoneLoginView() {
    const phoneInput = document.getElementById('auth-phone-input');
    const pinInput = document.getElementById('auth-pin-input');
    clearInputError(phoneInput);
    clearInputError(pinInput);
    if (phoneInput) phoneInput.value = '';
    if (pinInput) {
        pinInput.value = '';
        pinInput.type = 'password';
    }
    resetPinToggleState('modal-auth');
    const errorEl = document.getElementById('auth-error');
    if (errorEl) errorEl.innerText = '';
}

export async function signInWithPhoneAndPin() {
    const phoneInput = document.getElementById('auth-phone-input');
    const pinInput = document.getElementById('auth-pin-input');
    clearInputError(phoneInput);
    clearInputError(pinInput);
    const rawPhone = phoneInput ? phoneInput.value.trim() : '';
    const pin = pinInput ? pinInput.value.trim() : '';
    const errorEl = document.getElementById('auth-error');
    if (errorEl) errorEl.innerText = '';

    const cleanPhone = rawPhone ? getCleanPhoneNumber(rawPhone) : '';
    if (!cleanPhone || !/^01[3-9]\d{8}$/.test(cleanPhone)) {
        markInputError(phoneInput);
        showAppAlert("Invalid Phone", "Please enter a valid 11-digit mobile number (e.g. 017XXXXXXXX).");
        return;
    }
    if (!/^\d{6,8}$/.test(pin)) {
        markInputError(pinInput);
        showAppAlert("Invalid PIN", "Please enter your 6 to 8-digit PIN.");
        return;
    }

    // Client lockout after repeated failures (audit P1-3), checked before
    // any network attempt so a locked device cannot keep guessing.
    const lockoutState = readPinLockoutState();
    if (isPinLockedOut(lockoutState)) {
        const waitMin = Math.max(1, Math.ceil((Number(lockoutState.lockedUntil) - Date.now()) / 60000));
        const msg = `Too many failed attempts. Please wait ${waitMin} minute${waitMin === 1 ? '' : 's'} before trying again, or sign in with Google.`;
        if (errorEl) errorEl.innerText = msg;
        showAppAlert("Sign-In Locked", msg);
        return;
    }

    const virtualEmail = getPhoneVirtualEmail(cleanPhone);
    const signinBtn = document.getElementById('btn-phone-signin');
    if (signinBtn) {
        signinBtn.disabled = true;
        signinBtn.innerText = "SIGNING IN...";
    }

    try {
        await signInWithEmailAndPassword(auth, virtualEmail, pin);
        clearPinLockoutState();
        showFlashMessage("Signed in successfully!");
    } catch (err) {
        console.error("Phone PIN sign in error:", err?.code || err);
        // One generic message for every credential failure: distinguishing
        // "no account" from "wrong PIN" lets anyone probe which phone
        // numbers are registered (audit P1-3), and config errors must not
        // leak Firebase Console detail (P3-2).
        let msg = "Invalid phone number or PIN. If you have not linked a PIN yet, sign in with Google first and link your phone in Profile Hub.";
        if (err.code === 'auth/too-many-requests') {
            msg = "Too many failed attempts. Please wait a few minutes before trying again.";
            writePinLockoutState({ count: PIN_MAX_FAILED_ATTEMPTS, lockedUntil: Date.now() + PIN_LOCKOUT_MS, lastFailAt: Date.now() });
        } else if (err.code === 'auth/operation-not-allowed' || err.code === 'auth/network-request-failed') {
            msg = "Phone sign-in is unavailable right now. Please sign in with Google.";
        } else {
            const next = registerPinFailure(readPinLockoutState());
            writePinLockoutState(next);
            if (isPinLockedOut(next)) {
                msg = "Too many failed attempts. PIN sign-in is locked for 5 minutes on this device. You can still sign in with Google.";
            }
        }
        if (errorEl) errorEl.innerText = msg;
        showAppAlert("Sign-In Failed", msg);
    } finally {
        if (signinBtn) {
            signinBtn.disabled = false;
            signinBtn.innerText = "SIGN IN WITH PIN";
        }
    }
}

// ==========================================
//   PHONE + PIN LINKING HANDLERS
// ==========================================

function resetPinToggleState(modalId) {
    const modal = document.getElementById(modalId);
    if (!modal || typeof modal.querySelectorAll !== 'function') return;
    modal.querySelectorAll('.pin-toggle-btn').forEach(btn => {
        btn.setAttribute('aria-label', 'Show PIN');
        btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
    });
}

export function togglePinVisibility(inputId, btnEl) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    if (btnEl) {
        btnEl.setAttribute('aria-label', isPassword ? 'Hide PIN' : 'Show PIN');
        btnEl.innerHTML = isPassword
            ? `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`
            : `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
    }
}

export async function copyActiveSessionId() {
    const sid = AppState.currentSessionId;
    if (!sid) return;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(sid);
            showFlashMessage("Session ID copied!");
            return;
        }
    } catch (_) {
        // Fallback below
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = sid;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showFlashMessage("Session ID copied!");
    } catch (_) {
        showAppAlert("Copy Failed", "Could not copy Session ID.");
    }
}

export function openLinkPhoneModal() {
    if (AppState.isImpersonating) {
        showAppAlert("Unavailable While Acting as User", "Phone & PIN settings can only be changed while signed in directly to your own account. Return to your Admin account first.");
        return;
    }
    closeModal('modal-profile-hub');
    const phoneInput = document.getElementById('link-phone-input');
    const pinInput = document.getElementById('link-pin-input');
    const confirmInput = document.getElementById('link-pin-confirm');
    const errorEl = document.getElementById('link-phone-error');
    clearInputError(phoneInput);
    clearInputError(pinInput);
    clearInputError(confirmInput);
    
    if (phoneInput) {
        const existingEmail = AppState.currentUser?.providerData?.find(p => p.providerId === 'password')?.email;
        if (existingEmail && existingEmail.startsWith('phone_')) {
            const extracted = existingEmail.replace('phone_', '').replace('@amolnama.internal', '');
            phoneInput.value = extracted;
        } else {
            phoneInput.value = '';
        }
    }
    if (pinInput) {
        pinInput.value = '';
        pinInput.type = 'password';
    }
    if (confirmInput) {
        confirmInput.value = '';
        confirmInput.type = 'password';
    }
    resetPinToggleState('modal-link-phone');
    if (errorEl) errorEl.innerText = '';
    
    openModal('modal-link-phone');
}

export async function linkPhoneAndPin() {
    if (AppState.isImpersonating) {
        showAppAlert("Unavailable While Acting as User", "Phone & PIN settings cannot be modified while acting as another user. Return to your Admin account first.");
        return;
    }
    if (!auth.currentUser) {
        showAppAlert("Not Signed In", "Please sign in first with Google to link your phone.");
        return;
    }

    const phoneInput = document.getElementById('link-phone-input');
    const pinInput = document.getElementById('link-pin-input');
    const confirmInput = document.getElementById('link-pin-confirm');
    clearInputError(phoneInput);
    clearInputError(pinInput);
    clearInputError(confirmInput);
    const rawPhone = phoneInput ? phoneInput.value.trim() : '';
    const pin = pinInput ? pinInput.value.trim() : '';
    const confirmPin = confirmInput ? confirmInput.value.trim() : '';
    const errorEl = document.getElementById('link-phone-error');
    if (errorEl) errorEl.innerText = '';

    const cleanPhone = rawPhone ? getCleanPhoneNumber(rawPhone) : '';
    if (!cleanPhone || !/^01[3-9]\d{8}$/.test(cleanPhone)) {
        markInputError(phoneInput);
        showAppAlert("Invalid Phone", "Please enter a valid 11-digit mobile number (e.g. 017XXXXXXXX).");
        return;
    }
    if (!/^\d{6,8}$/.test(pin)) {
        markInputError(pinInput);
        showAppAlert("Invalid PIN", "Please enter a security PIN of 6 to 8 digits.");
        return;
    }
    if (isWeakPin(pin, cleanPhone)) {
        markInputError(pinInput);
        showAppAlert("PIN Too Easy to Guess", "Please choose a less predictable PIN. Avoid sequences (123456), repeats (111111, 121212), and the last digits of your phone number.");
        return;
    }
    if (pin !== confirmPin) {
        markInputError(confirmInput);
        showAppAlert("PIN Mismatch", "The PIN and confirmation PIN do not match.");
        return;
    }

    const virtualEmail = getPhoneVirtualEmail(cleanPhone);
    const saveBtn = document.getElementById('btn-save-phone-pin');
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerText = "SAVING...";
    }

    try {
        // Re-authenticate before setting/changing the PIN (audit P1-3): an
        // unlocked shared device must not let someone silently replace the
        // owner's PIN. Changing an existing PIN always prompts; a first
        // link right after sign-in counts as recent.
        const existingPasswordProvider = auth.currentUser.providerData?.find(p => p.providerId === 'password');
        const reauthed = await reauthenticateCurrentUser({
            force: Boolean(existingPasswordProvider),
            title: 'Confirm Your Identity',
            message: existingPasswordProvider ? 'Enter your current PIN (or confirm with Google) to change it.' : 'Confirm it is you before linking a PIN.'
        });
        if (!reauthed) {
            showAppAlert("Not Confirmed", "Your identity could not be confirmed, so the PIN was not changed.");
            return;
        }

        const credential = EmailAuthProvider.credential(virtualEmail, pin);

        // Check if user already has an email/password credential linked
        const emailProvider = auth.currentUser.providerData?.find(p => p.providerId === 'password');
        
        if (emailProvider) {
            if (emailProvider.email && emailProvider.email !== virtualEmail) {
                await updateEmail(auth.currentUser, virtualEmail);
            }
            await updatePassword(auth.currentUser, pin);
        } else {
            await linkWithCredential(auth.currentUser, credential);
        }

        // Save phone metadata to Firestore user doc
        try {
            await updateDoc(doc(db, 'users', auth.currentUser.uid), {
                linkedPhone: cleanPhone,
                updatedAt: serverTimestamp()
            });
        } catch (dbErr) {
            console.warn("Could not save linked phone to Firestore user doc:", dbErr);
        }

        if (typeof auth.currentUser.reload === 'function') {
            try { await auth.currentUser.reload(); } catch (_) {}
        }

        closeModal('modal-link-phone');
        showAppAlert("Phone & PIN Linked", `Phone ${cleanPhone} is now linked to your account! You can now sign in using this phone number and PIN anytime.`);
        openProfileHub();
    } catch (err) {
        console.error("Link phone and PIN error:", err?.code || err);
        let msg = "Failed to link phone & PIN. Please try again.";
        if (err.code === 'auth/email-already-in-use' || err.code === 'auth/credential-already-in-use') {
            msg = "This phone number is already linked to another account.";
        } else if (err.code === 'auth/requires-recent-login') {
            msg = "Please log out and sign in again before updating your security PIN.";
        } else if (err.code === 'auth/weak-password') {
            msg = "That PIN is too weak. Please choose a less predictable PIN.";
        } else if (err.code === 'auth/operation-not-allowed' || err.code === 'auth/network-request-failed') {
            msg = "Phone & PIN linking is unavailable right now. Please try again later.";
        }
        if (errorEl) errorEl.innerText = msg;
        showAppAlert("Linking Failed", msg);
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerText = "SAVE & LINK TO ACCOUNT";
        }
    }
}

export function syncImpersonationBanner() {
    return renderImpersonationBanner(AppState);
}

function resetWorkspaceForUserSwitch() {
    const unsub = getTxListenerUnsubscribe();
    if (typeof unsub === 'function') {
        try { unsub(); } catch (_) {}
    }
    setTxListenerUnsubscribe(null);

    if (typeof document !== 'undefined') {
        document.querySelectorAll('.modal-overlay.active').forEach(overlay => {
            if (!['splash-screen', 'modal-auth'].includes(overlay.id)) {
                overlay.classList.remove('active');
            }
        });
        // Class-only teardown must not leak inert/aria-hidden (review B2).
        try { refreshInert(); } catch (_) {}
    }

    AppState.currentDeskId = null;
    AppState.currentSessionId = null;
    AppState.currentSessionDate = '';
    AppState.currentDeskName = '';
    AppState.viewingDeskId = null;
    AppState.currentOpeningCash = 0;
    AppState.currentOpeningInv = {};
    AppState.transactions = [];
    AppState.trashTransactions = [];
    AppState.needsRender = { desk: true, report: true, floor: true };
}

// Append-only impersonation audit (P1-1 Round 2): start/stop are recorded
// in audit_logs with the REAL actor uid bound by rules (byUid == auth.uid)
// and a server timestamp. Best-effort: during the app-first/rules-second
// rollout the old rules may reject audit_logs, and that must not break
// impersonation mid-shift.
async function writeImpersonationAudit(action, targetUid) {
    try {
        const realUid = AppState.realUser?.uid || auth.currentUser?.uid || '';
        if (!realUid) return false;
        await setDoc(doc(db, 'audit_logs', generateUuid()), {
            action,
            byUid: realUid,
            byName: AppState.realUserDisplayName || AppState.userDisplayName || 'Admin',
            byRole: AppState.realUserRole || AppState.currentUserRole || 'admin',
            targetUid: String(targetUid || ''),
            at: serverTimestamp(),
            dateStr: getStrictDate(),
            details: { targetUid: String(targetUid || '') }
        });
        return true;
    } catch (err) {
        console.warn('Impersonation audit log failed (non-blocking):', err?.code || err);
        return false;
    }
}

export async function impersonateUser(targetUid) {
    const cleanTarget = String(targetUid || '').trim();
    const realUid = AppState.realUser?.uid || AppState.currentUser?.uid || '';
    const effectiveAdminRole = AppState.realUser ? AppState.realUserRole : AppState.currentUserRole;

    if (!canStartImpersonation({ realUserRole: effectiveAdminRole, realUid, targetUid: cleanTarget })
        || !requireRealRole(AppState, ['admin', 'owner'])) {
        if (!['admin', 'owner'].includes(effectiveAdminRole)) {
            showAppAlert("Access Denied", "Only Center Admins and the System Owner can log in to another user's account.");
        }
        return false;
    }

    if (isSwitchingAccount) return false;
    isSwitchingAccount = true;

    try {
        // Re-authenticate before acting as someone else (audit P1-1): an
        // unattended admin session must not be enough. A sign-in within
        // the last 5 minutes counts as recent.
        const reauthed = await reauthenticateCurrentUser({
            title: 'Confirm Your Identity',
            message: 'Confirm it is you before acting as another user. This session will expire after 30 minutes.'
        });
        if (!reauthed) {
            showAppAlert("Not Confirmed", "Your identity could not be confirmed, so acting-as was not started.");
            return false;
        }

        if (!AppState.realUser && AppState.currentUser) {
            AppState.realUser = AppState.currentUser;
            AppState.realUserRole = AppState.currentUserRole;
            AppState.realUserDisplayName = AppState.userDisplayName;
            AppState.realUserNickname = AppState.userNickname;
        }

        await writeImpersonationAudit('impersonation_start', cleanTarget);
        resetWorkspaceForUserSwitch();
        AppState.impersonatingUid = cleanTarget;
        AppState.impersonationStartedAt = Date.now();
        writeStoredImpersonationUid(cleanTarget, AppState.impersonationStartedAt);

        await initUserData();
        syncImpersonationBanner();

        if (AppState.isImpersonating) {
            if (!['manager', 'owner'].includes(AppState.currentUserRole) && typeof window !== 'undefined' && typeof window.switchTab === 'function') {
                window.switchTab('ers', AppState.currentDeskName || AppState.userNickname || AppState.userDisplayName);
            }
            const activeName = AppState.userNickname || AppState.userDisplayName || 'User';
            showFlashMessage(`Now acting as ${activeName}`);
            return true;
        }
        return false;
    } finally {
        isSwitchingAccount = false;
    }
}

export async function exitImpersonation() {
    if (!AppState.isImpersonating && !AppState.impersonatingUid) {
        syncImpersonationBanner();
        return false;
    }
    if (isSwitchingAccount) return false;
    isSwitchingAccount = true;

    try {
        await writeImpersonationAudit('impersonation_stop', AppState.impersonatingUid || '');
        resetWorkspaceForUserSwitch();
        AppState.isImpersonating = false;
        AppState.impersonatingUid = null;
        AppState.impersonationStartedAt = null;
        clearStoredImpersonationUid();

        if (AppState.realUser) {
            AppState.currentUser = AppState.realUser;
            AppState.userDisplayName = AppState.realUserDisplayName || AppState.realUser.displayName || 'User';
        }

        await initUserData();
        syncImpersonationBanner();

        if (!['manager', 'owner'].includes(AppState.currentUserRole) && typeof window !== 'undefined' && typeof window.switchTab === 'function') {
            window.switchTab('ers', AppState.currentDeskName || AppState.userNickname || AppState.userDisplayName);
        }
        showFlashMessage("Returned to Admin account");
        return true;
    } finally {
        isSwitchingAccount = false;
    }
}

let isLoggingOut = false;

// Keys that survive logout: theme (preference, no data), the PIN lockout
// (wiping it would defeat the lockout), and the offline queues (see below).
const LOGOUT_PRESERVED_KEYS = new Set([
    'amolnama_theme',
    'amolnama_pin_lockout',
    'amolnama_offline_txs',
    'amolnama_offline_sessions'
]);

function purgeLocalSessionData() {
    try {
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
        keys.forEach(key => {
            if (key && key.startsWith('amolnama_') && !LOGOUT_PRESERVED_KEYS.has(key)) {
                localStorage.removeItem(key);
            }
        });
    } catch (_) {}
    try {
        const sKeys = [];
        for (let i = 0; i < sessionStorage.length; i++) sKeys.push(sessionStorage.key(i));
        sKeys.forEach(key => {
            if (key && key.startsWith('amolnama_')) sessionStorage.removeItem(key);
        });
    } catch (_) {}
    clearStoredImpersonationUid();
    ReadCache.clear();
}

async function performLogout(force = false) {
    if (isLoggingOut) return;
    isLoggingOut = true;
    // Firestore's own offline mutation queue (transfers, desk close, admin
    // writes made while offline) lives in IndexedDB and would be destroyed
    // by the cache purge below. Wait briefly for pending writes to reach
    // the server; if they cannot, stop and let the user choose instead of
    // silently losing money movements.
    if (!force) {
        let settled = false;
        try {
            await Promise.race([
                waitForPendingWrites(db).then(() => { settled = true; }),
                new Promise(resolve => setTimeout(resolve, 2500))
            ]);
        } catch (_) { settled = false; }
        if (!settled) {
            isLoggingOut = false;
            showAppAlert(
                "Unsynced Changes",
                "Some changes have not reached the server yet (you may be offline). Logging out now could lose them. Stay signed in until you are back online, or log out anyway?",
                true,
                () => { performLogout(true); },
                "Log Out Anyway"
            );
            return;
        }
    }
    stopSessionGuards();
    try {
        await signOut(auth);
    } catch (error) {
        console.error("Error signing out:", error?.code || error);
        // Continue purging locally even if the network sign-out failed:
        // leaving cached shop data on a shared device is the bigger risk.
    }
    purgeLocalSessionData();
    // Wipe Firestore's IndexedDB cache so the next user on this device
    // cannot read the previous user's cached documents (audit P1-2).
    // Terminate first; the page reloads right after, which re-initializes
    // Firestore cleanly. Best-effort with a timeout: another open tab can
    // block persistence clearing, and logout must not hang on it.
    try {
        await Promise.race([
            (async () => { await terminate(db); await clearIndexedDbPersistence(db); })(),
            new Promise(resolve => setTimeout(resolve, 3000))
        ]);
    } catch (err) {
        console.warn("Firestore cache purge incomplete:", err?.code || err);
    }
    resetAppState(); // Securely wipe memory before browser reloads
    window.location.reload();
}

export function logout() {
    const uid = auth.currentUser?.uid || AppState.realUser?.uid || AppState.currentUser?.uid || '';
    // Offline queues are preserved across logout (money must not vanish
    // because someone logged out before sync). Entries are UID-bound at
    // sync time, so the next user cannot push them; they sync when their
    // owner signs back in. Warn when the logging-out user has unsynced
    // entries so they know those sales are still only on this device.
    const queuedTxs = safeStorageGetJson('amolnama_offline_txs', []);
    const queuedSessions = safeStorageGetJson('amolnama_offline_sessions', []);
    const ownCount = partitionOfflineQueue(queuedTxs, uid).own.length
        + partitionOfflineQueue(queuedSessions, uid).own.length;
    if (ownCount > 0) {
        showAppAlert(
            "Unsynced Sales on This Device",
            `You have ${ownCount} unsynced offline entr${ownCount === 1 ? 'y' : 'ies'} that will stay on this device and only sync when you sign back in. Log out anyway?`,
            true,
            () => { performLogout(); },
            "Log Out"
        );
        return;
    }
    performLogout();
}

export function openProfileHub() {
    if (!AppState.currentUser) return;
    
    document.getElementById('hub-user-photo').src = safeImageUrl(AppState.currentUser.photoURL, DEFAULT_AVATAR_SVG);
    document.getElementById('hub-user-name').innerText = AppState.userNickname || AppState.userDisplayName;
    document.getElementById('hub-user-email').innerText = formatUserIdentifier(AppState.currentUser.email);

    const impSection = document.getElementById('hub-impersonation-section');
    const impLabel = document.getElementById('hub-impersonation-label');
    if (impSection) {
        if (AppState.isImpersonating) {
            impSection.style.display = 'flex';
            if (impLabel) {
                const targetName = AppState.userNickname || AppState.userDisplayName || 'User';
                const adminName = AppState.realUserNickname || AppState.realUserDisplayName || 'Admin';
                impLabel.innerText = `Acting as ${targetName} · Signed in as ${adminName}`;
            }
        } else {
            impSection.style.display = 'none';
        }
    }

    const linkPhoneBtn = document.getElementById('hub-link-phone-btn');
    if (linkPhoneBtn) {
        linkPhoneBtn.style.display = AppState.isImpersonating ? 'none' : 'flex';
    }
    
    const passwordProvider = AppState.currentUser?.providerData?.find(p => p.providerId === 'password');
    const linkPhoneTitle = document.getElementById('hub-link-phone-title');
    const linkPhoneDesc = document.getElementById('hub-link-phone-desc');
    
    if (linkPhoneTitle && linkPhoneDesc) {
        if (passwordProvider && passwordProvider.email && passwordProvider.email.startsWith('phone_')) {
            const phoneNum = passwordProvider.email.replace('phone_', '').replace('@amolnama.internal', '');
            linkPhoneTitle.innerText = "Linked: " + phoneNum;
            linkPhoneDesc.innerText = "Phone & PIN linked. Tap to update PIN or number";
        } else {
            linkPhoneTitle.innerText = "Set Up Phone & PIN";
            linkPhoneDesc.innerText = "Connect phone & PIN to sign in without Google";
        }
    }
    
    let roleBadge = document.getElementById('hub-user-role');
    let userRole = AppState.currentUserRole;
    
    let displayRole = formatRoleDisplayName(userRole);
    let isHighLevel = ['manager', 'center_manager', 'admin', 'owner'].includes(userRole);
    
    if (roleBadge) {
        roleBadge.innerText = displayRole;
        if (isHighLevel) {
            roleBadge.style.background = 'var(--info-bg)';
            roleBadge.style.color = 'var(--info-text)';
            roleBadge.style.borderColor = 'var(--info-border)';
        } else {
            roleBadge.style.background = 'var(--bg-color)';
            roleBadge.style.color = 'var(--text-secondary)';
            roleBadge.style.borderColor = 'var(--border-color)';
        }
    }
    
    // Center Admin and System Owner can manage systems (effective role, so
    // the section stays hidden while acting as a floor agent).
    const adminSection = document.getElementById('hub-admin-section');
    if (adminSection) {
        adminSection.style.display = ['admin', 'owner'].includes(userRole) ? 'flex' : 'none';
    }

    // Show attention count badge on Recycle SIM Tracker if arrived/overdue items await action
    const recycleBadge = document.getElementById('hub-recycle-attention-badge');
    if (recycleBadge) {
        const attentionCount = getRecycleAttentionCount();
        if (attentionCount > 0) {
            recycleBadge.innerText = `${attentionCount} action`;
            recycleBadge.style.display = 'inline-flex';
        } else {
            recycleBadge.style.display = 'none';
        }
    }
    
    // Populate Diagnostic Info
    document.getElementById('hub-active-desk').innerText = AppState.currentDeskName || 'None';
    document.getElementById('hub-active-session').innerText = AppState.currentSessionId || 'None';
    const copySessionBtn = document.getElementById('hub-copy-session-btn');
    if (copySessionBtn) {
        copySessionBtn.style.display = AppState.currentSessionId ? 'inline-flex' : 'none';
    }
    let dbStatusEl = document.getElementById('hub-db-status');
    if (navigator.onLine) {
        let isOfflineSession = false;
        if (AppState.currentSessionId) {
            const cachedSession = safeStorageGetJson('amolnama_cache_session_' + AppState.currentSessionId, null);
            if (cachedSession && cachedSession.isOfflineGenerated) {
                isOfflineSession = true;
            }
        }
        if (isOfflineSession) {
            const errMsg = AppState.lastError ? ` (${AppState.lastError})` : '';
            dbStatusEl.innerText = 'Offline Fallback' + errMsg;
            dbStatusEl.style.color = 'var(--warning-text)';
        } else {
            dbStatusEl.innerText = 'Online';
            dbStatusEl.style.color = 'var(--success-text)';
        }
    } else {
        dbStatusEl.innerText = 'Offline (Device)';
        dbStatusEl.style.color = 'var(--danger-text)';
    }

    const scrollBody = document.querySelector('#modal-profile-hub .hub-scroll-body');
    if (scrollBody) scrollBody.scrollTop = 0;

    syncThemeToggleUI();
    
    openModal('modal-profile-hub');
}

// ==========================================
//   GLOBAL THEME (LIGHT / DARK) MANAGEMENT
// ==========================================
const THEME_STORAGE_KEY = 'amolnama_theme';

export function isDarkModeActive() {
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const explicitAttr = root?.getAttribute?.('data-theme');
    if (explicitAttr === 'dark') return true;
    if (explicitAttr === 'light') return false;

    try {
        const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_STORAGE_KEY) : null;
        if (stored === 'dark') return true;
        if (stored === 'light') return false;
    } catch (_) {
        // Ignore storage restrictions
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        return Boolean(window.matchMedia('(prefers-color-scheme: dark)')?.matches);
    }
    return false;
}

export function syncThemeToggleUI() {
    if (typeof document === 'undefined') return;
    const dark = isDarkModeActive();
    const toggleBtn = document.getElementById('hub-theme-toggle');
    const trackEl = document.getElementById('hub-theme-switch-track');
    const descEl = document.getElementById('hub-theme-desc');
    const iconEl = document.getElementById('hub-theme-icon');

    if (toggleBtn && typeof toggleBtn.setAttribute === 'function') {
        toggleBtn.setAttribute('aria-checked', dark ? 'true' : 'false');
    }
    if (trackEl && trackEl.classList && typeof trackEl.classList.toggle === 'function') {
        trackEl.classList.toggle('is-on', dark);
    }
    if (descEl) {
        descEl.innerText = dark ? 'Dark theme active' : 'Light theme active';
    }
    if (iconEl) {
        if (iconEl.style) {
            iconEl.style.background = dark ? 'var(--purple-bg)' : 'var(--info-bg)';
            iconEl.style.color = dark ? 'var(--purple-text)' : 'var(--info-text)';
        }
        iconEl.innerHTML = dark
            ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>`
            : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`;
    }
}

export function applyTheme(mode, { persist = true } = {}) {
    const normalized = mode === 'dark' ? 'dark' : 'light';
    if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-theme', normalized);
        if (document.documentElement.style) {
            document.documentElement.style.colorScheme = normalized;
        }
        const metaTheme = typeof document.querySelector === 'function' ? document.querySelector('meta[name="theme-color"]') : null;
        if (metaTheme && typeof metaTheme.setAttribute === 'function') {
            metaTheme.setAttribute('content', normalized === 'dark' ? '#0e1621' : '#007bff');
        }
    }

    if (persist) {
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.setItem(THEME_STORAGE_KEY, normalized);
            }
        } catch (_) {
            // Ignore storage errors
        }
    }

    syncThemeToggleUI();
    return normalized;
}

export function toggleDarkMode() {
    const nextMode = isDarkModeActive() ? 'light' : 'dark';
    applyTheme(nextMode, { persist: true });
    showFlashMessage(nextMode === 'dark' ? 'Dark Mode enabled' : 'Light Mode enabled');
    return nextMode;
}

export function initTheme() {
    let saved = null;
    try {
        saved = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_STORAGE_KEY) : null;
    } catch (_) {
        saved = null;
    }

    if (saved === 'dark' || saved === 'light') {
        applyTheme(saved, { persist: false });
    } else {
        syncThemeToggleUI();
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        const mql = window.matchMedia('(prefers-color-scheme: dark)');
        const handleSystemChange = () => {
            try {
                const currentSaved = typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_STORAGE_KEY) : null;
                if (!currentSaved) syncThemeToggleUI();
            } catch (_) {
                syncThemeToggleUI();
            }
        };
        if (mql && typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', handleSystemChange);
        }
    }
}

