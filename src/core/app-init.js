// src/core/app-init.js
import { doc, getDoc, setDoc, serverTimestamp } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from './state.js';
import { getStrictDate, getBusinessISODate, formatUserIdentifier, safeStorageGetJson, safeStorageSet, isApprovedUser, safeImageUrl, num } from '../utils/helpers.js';
import { defaultInventoryGroups, defaultCatalog } from './constants.js';
import { performLazyAutoClose, loadFloorMap, executeHandleDeskSelect } from '../features/desk.js';
import { fetchTransactionsForDate } from '../features/reports.js';
import { setupBottomSheetDrag, showAppAlert } from '../utils/ui-helpers.js';
import { initRecycleListener } from '../features/recycle.js';
import { DEFAULT_LOW_STOCK_THRESHOLD, normalizeThreshold } from '../utils/stock-alerts.js';
import { isSessionForDate } from '../utils/session-guard.js';
import {
    canStartImpersonation,
    buildImpersonatedUserProfile,
    readStoredImpersonation,
    clearStoredImpersonationUid,
    isImpersonationExpired,
    DEFAULT_AVATAR_SVG,
    renderImpersonationBanner
} from '../utils/impersonation.js';
import { ReadCache, CACHE_TTL } from '../utils/read-cache.js';
import { isAdminOrOwnerRole, isManagerRole, normalizeRole, roleIn } from '../utils/roles.js';
import { SHEET_PRIVATE_PATH, resolveSheetEndpoint } from '../utils/sheet-endpoint.js';

export function updateCurrencyUI() { 
    const userCurrency = '৳';
    document.querySelectorAll('.ers-currency').forEach(el => { 
        if(!el.innerText.includes('Qty')) el.innerText = userCurrency; 
    }); 
}
/**
 * Blocking screen for accounts awaiting admin approval (or disabled).
 * Built dynamically so no index.html change is needed. The app behind it
 * never initializes: no recycle listener, catalog, desk, or rollover runs
 * for an unapproved account (audit P0-1).
 */
export function showPendingApprovalScreen(userData = {}) {
    if (typeof document === 'undefined' || !document.body) return;
    document.getElementById('splash-screen')?.classList?.remove('active');
    document.getElementById('modal-desk-select')?.classList?.remove('active');
    document.getElementById('modal-pending-approval')?.remove?.();
    const disabled = userData?.disabled === true;
    const overlay = document.createElement('div');
    overlay.id = 'modal-pending-approval';
    overlay.className = 'modal-overlay active';
    overlay.style.cssText = 'z-index:10001;display:flex;align-items:center;justify-content:center;background:var(--bg-color,#0e1621);';
    overlay.innerHTML = `
        <div style="text-align:center;padding:32px 24px;max-width:360px;width:calc(100% - 40px);color:var(--text-primary,#fff);">
            <h2 style="margin:0 0 10px;font-size:1.35rem;font-weight:800;">${disabled ? 'Account Disabled' : 'Pending Approval'}</h2>
            <p style="margin:0 0 24px;font-size:0.95rem;line-height:1.55;color:var(--text-secondary,#aaa);">
                ${disabled
                    ? 'Account disabled. Contact Center Admin.'
                    : 'Waiting for a Center Admin to approve this account. Then tap Check Again.'}
            </p>
            <button type="button" data-pending-recheck style="width:100%;padding:14px;border-radius:14px;border:none;background:var(--accent-color,#007bff);color:#fff;font-weight:800;font-size:1rem;cursor:pointer;margin-bottom:12px;">Check Again</button>
            <button type="button" data-pending-logout style="width:100%;padding:14px;border-radius:14px;border:1px solid var(--border-color,#444);background:transparent;color:var(--text-primary,#fff);font-weight:700;cursor:pointer;">Sign Out</button>
        </div>`;
    overlay.querySelector('[data-pending-recheck]').addEventListener('click', () => window.location.reload());
    overlay.querySelector('[data-pending-logout]').addEventListener('click', () => {
        if (typeof window.logout === 'function') window.logout();
        else if (window.Amolnama && typeof window.Amolnama.logout === 'function') window.Amolnama.logout();
    });
    overlay.addEventListener('click', (e) => e.stopPropagation());
    document.body.appendChild(overlay);
}

export function hidePendingApprovalScreen() {
    document.getElementById('modal-pending-approval')?.remove?.();
}

export async function initUserData(onComplete) {
    if(!AppState.currentUser) { if (onComplete) onComplete(); return; }

    try {
        const realUser = AppState.realUser || AppState.currentUser;
        AppState.realUser = realUser;
        // Never persist generic 'User': nickname-less phone accounts would
        // all merge into one identity in handover/reports.
        const realDisplayName = realUser.displayName || AppState.realUserDisplayName || '';
        const realUserDocRef = doc(db, 'users', realUser.uid);
        const todayStr = getStrictDate();
        // Perf: global catalog fetch is independent of the user doc — start
        // it now, apply it only after the approval gate below. Saves one
        // full network round-trip from the splash-screen waterfall.
        const globalSettingsPromise = ReadCache.getOrFetch('global_settings', CACHE_TTL.GLOBAL_SETTINGS_MS, async () => {
            const globalDoc = await getDoc(doc(db, 'global', 'settings'));
            if (!globalDoc.exists() || !globalDoc.data().catalog) return null;
            // Never cache legacy endpoint secret fields (readable by
            // all approved staff); manager+ loads them separately.
            const { eodSheetEndpointUrl, eodSheetSecret, ...rest } = globalDoc.data();
            void eodSheetEndpointUrl; void eodSheetSecret;
            return rest;
        }).then(data => ({ data }), error => ({ error }));

        let realUserData = {};
        let realUserDocKnown = false; // true when Firestore (or cache) actually told us the doc state
        try {
            const realDocSnap = await getDoc(realUserDocRef);
            if (realDocSnap.exists()) {
                realUserDocKnown = true;
                realUserData = realDocSnap.data();
                safeStorageSet('amolnama_cache_user_' + realUser.uid, realUserData);
                AppState.realUserRole = normalizeRole(realUserData.role);
                AppState.realUserNickname = realUserData.nickname || '';
                AppState.realUserDisplayName = realDisplayName;
                // Grandfathering (P0-1): docs without an `approved` field are
                // existing staff and stay approved. We never write
                // approved:false onto an existing doc here.
                if (isApprovedUser(realUserData) && !AppState.impersonatingUid && !readStoredImpersonation()
                    && realDisplayName && (realUserData.email !== (realUser.email || null) || realUserData.displayName !== realDisplayName)) {
                    // Perf: profile sync only when changed, never awaited —
                    // a write round-trip must not hold the splash screen.
                    setDoc(realUserDocRef, { email: realUser.email || null, displayName: realDisplayName }, { merge: true }).catch(() => {});
                }
            } else {
                // Brand-new account: provisioned UNAPPROVED. An admin must
                // approve it in user management before anything initializes.
                realUserDocKnown = true;
                AppState.realUserRole = 'user';
                AppState.realUserNickname = '';
                AppState.realUserDisplayName = realDisplayName;
                realUserData = { email: realUser.email || null, displayName: realDisplayName, role: 'user', canPerformCashActions: false, approved: false, approvedAt: null };
                await setDoc(realUserDocRef, { ...realUserData, createdAt: serverTimestamp() }, { merge: true });
                safeStorageSet('amolnama_cache_user_' + realUser.uid, realUserData);
            }
        } catch (err) {
            console.warn("Offline Mode: Loading user data from cache", err);
            AppState.lastError = "User Init: " + (err.message || String(err));
            const cached = safeStorageGetJson('amolnama_cache_user_' + realUser.uid, null);
            if (cached && typeof cached === 'object' && Object.keys(cached).length > 0) {
                realUserDocKnown = true;
                realUserData = cached;
            } else {
                // Unknown offline (no cache): let the shell load so an
                // existing staff member is not locked out by a network
                // blip. Firestore rules remain the real gate for data.
                realUserData = {};
            }
            AppState.realUserRole = normalizeRole(realUserData.role);
            AppState.realUserNickname = realUserData.nickname || '';
            AppState.realUserDisplayName = realDisplayName;
        }

        // --- APPROVAL GATE (P0-1): before recycle listener, catalog,
        // rollover/auto-close, or desk routing. ---
        AppState.realUserApproved = !realUserDocKnown || isApprovedUser(realUserData);
        AppState.isApproved = AppState.realUserApproved;
        if (!AppState.realUserApproved) {
            AppState.isImpersonating = false;
            AppState.impersonatingUid = null;
            AppState.impersonationStartedAt = null;
            clearStoredImpersonationUid();
            AppState.currentUser = realUser;
            AppState.currentUserRole = AppState.realUserRole;
            AppState.userDisplayName = AppState.realUserDisplayName;
            AppState.userNickname = AppState.realUserNickname;
            showPendingApprovalScreen(realUserData);
            return; // finally{} still runs onComplete so the splash hides
        }
        hidePendingApprovalScreen();

        // Verify whether an authorized Admin/Owner impersonation session is
        // requested and still inside its 30-minute window (P1-1). Expired
        // stored records are cleared by readStoredImpersonation().
        const storedImpersonation = readStoredImpersonation();
        let requestedTargetUid = AppState.impersonatingUid || storedImpersonation?.uid || null;
        let impersonationStartedAt = AppState.impersonationStartedAt || storedImpersonation?.startedAt || null;
        if (requestedTargetUid && isImpersonationExpired(impersonationStartedAt)) {
            requestedTargetUid = null;
            impersonationStartedAt = null;
            AppState.impersonatingUid = null;
            AppState.impersonationStartedAt = null;
            clearStoredImpersonationUid();
        }
        let userData = realUserData;

        if (canStartImpersonation({
            realUserRole: AppState.realUserRole,
            realUid: realUser.uid,
            targetUid: requestedTargetUid
        })) {
            let targetUserData = null;
            try {
                const targetSnap = await getDoc(doc(db, 'users', requestedTargetUid));
                if (targetSnap.exists()) {
                    targetUserData = targetSnap.data();
                    safeStorageSet('amolnama_cache_user_' + requestedTargetUid, targetUserData);
                }
            } catch (targetErr) {
                console.warn("Offline Mode: Loading impersonated user from cache", targetErr);
                const cachedTarget = safeStorageGetJson('amolnama_cache_user_' + requestedTargetUid, null);
                if (cachedTarget && typeof cachedTarget === 'object') {
                    targetUserData = cachedTarget;
                }
            }

            if (targetUserData && !isApprovedUser(targetUserData)) {
                // Never act as a pending/disabled account: that would bypass
                // the approval gate through the admin's session.
                AppState.isImpersonating = false;
                AppState.impersonatingUid = null;
                AppState.impersonationStartedAt = null;
                clearStoredImpersonationUid();
                AppState.currentUser = realUser;
                AppState.userDisplayName = AppState.realUserDisplayName;
                AppState.userNickname = AppState.realUserNickname;
                AppState.currentUserRole = AppState.realUserRole;
                AppState.canPerformCashActions = Boolean(realUserData.canPerformCashActions);
                showAppAlert("Pending Approval", "Account is Pending Approval or disabled. Approve it in User Management first.");
            } else if (targetUserData) {
                const profile = buildImpersonatedUserProfile(requestedTargetUid, targetUserData);
                AppState.isImpersonating = true;
                AppState.impersonatingUid = requestedTargetUid;
                AppState.impersonationStartedAt = impersonationStartedAt;
                AppState.currentUser = profile.user;
                AppState.userDisplayName = profile.displayName;
                AppState.userNickname = profile.nickname;
                AppState.currentUserRole = profile.role;
                AppState.canPerformCashActions = profile.canPerformCashActions;
                userData = targetUserData;
            } else {
                AppState.isImpersonating = false;
                AppState.impersonatingUid = null;
                AppState.impersonationStartedAt = null;
                clearStoredImpersonationUid();
                AppState.currentUser = realUser;
                AppState.userDisplayName = AppState.realUserDisplayName;
                AppState.userNickname = AppState.realUserNickname;
                AppState.currentUserRole = AppState.realUserRole;
                AppState.canPerformCashActions = Boolean(realUserData.canPerformCashActions);
                showAppAlert("Account Unavailable", "Account not found. Back on your Admin account.");
            }
        } else {
            AppState.isImpersonating = false;
            AppState.impersonatingUid = null;
            clearStoredImpersonationUid();
            AppState.currentUser = realUser;
            AppState.userDisplayName = AppState.realUserDisplayName;
            AppState.userNickname = AppState.realUserNickname;
            AppState.currentUserRole = AppState.realUserRole;
            AppState.canPerformCashActions = Boolean(realUserData.canPerformCashActions);
        }

        AppState.isApproved = true; // effective user passed the gate above

        // Background Recycle SIM listener starts only for approved users,
        // after the effective (possibly impersonated) identity is known.
        // Perf: recycle listener is non-critical for first sale — start it
        // after the shell is interactive instead of competing at startup.
        setTimeout(() => {
            try { initRecycleListener(); } catch(recycleErr) {
                console.warn("Failed to init background recycle listener:", recycleErr);
            }
        }, 1000);

        // 2. Global catalog (prefetched in parallel above) BEFORE auto-close
        try {
            const { data: gData, error: globalErr } = await globalSettingsPromise;
            if (globalErr) throw globalErr;
            if (gData && gData.catalog) {
                AppState.globalCatalog = gData.catalog;
                AppState.globalInventoryGroups = gData.inventoryGroups || defaultInventoryGroups;
                AppState.globalTransferAgentsCount = gData.transferAgentsCount || 6;
                AppState.globalLowStockThreshold = normalizeThreshold(gData.lowStockThreshold, DEFAULT_LOW_STOCK_THRESHOLD);
                // Default ON: only an explicit Settings save of
                // dayCloseEnabled=false turns Day Close/Month Setup off.
                // The legacy eodReconciliation=false was the old
                // never-enabled default, so it must not keep them hidden.
                AppState.eodReconciliation = gData.dayCloseEnabled !== false;
                safeStorageSet('amolnama_cache_global', {
                    catalog: AppState.globalCatalog,
                    inventoryGroups: AppState.globalInventoryGroups,
                    transferAgentsCount: AppState.globalTransferAgentsCount,
                    lowStockThreshold: AppState.globalLowStockThreshold
                });
            } else {
                AppState.globalCatalog = defaultCatalog;
                AppState.globalInventoryGroups = defaultInventoryGroups;
                AppState.globalTransferAgentsCount = 6;
                AppState.globalLowStockThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
                if (isAdminOrOwnerRole(AppState.realUserRole)) {
                    await setDoc(doc(db, 'global', 'settings'), {
                        catalog: AppState.globalCatalog,
                        inventoryGroups: AppState.globalInventoryGroups,
                        transferAgentsCount: AppState.globalTransferAgentsCount,
                        lowStockThreshold: AppState.globalLowStockThreshold
                    }, { merge: true });
                    ReadCache.invalidate('global_settings');
                }
            }
        } catch (err) {
            console.warn("Offline Mode: Loading global catalog from cache", err);
            const cachedGlobal = safeStorageGetJson('amolnama_cache_global', null);
            if (cachedGlobal && cachedGlobal.catalog && Array.isArray(cachedGlobal.inventoryGroups)) {
                AppState.globalCatalog = cachedGlobal.catalog;
                AppState.globalInventoryGroups = cachedGlobal.inventoryGroups;
                AppState.globalTransferAgentsCount = cachedGlobal.transferAgentsCount || 6;
                AppState.globalLowStockThreshold = normalizeThreshold(cachedGlobal.lowStockThreshold, DEFAULT_LOW_STOCK_THRESHOLD);
            } else {
                AppState.globalCatalog = defaultCatalog;
                AppState.globalInventoryGroups = defaultInventoryGroups;
                AppState.globalTransferAgentsCount = 6;
                AppState.globalLowStockThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
            }
        }

        // 2b. Sheet endpoint (URL + secret): manager+ only, from
        // global_private/eod. Legacy global/settings fallback only
        // when the private doc is absent/unreadable (pre-rules
        // rollout); agents never load either copy into AppState.
        AppState.eodSheetEndpointUrl = '';
        AppState.eodSheetSecret = '';
        if (isManagerRole(AppState.currentUserRole)) {
            let privateData = null;
            let legacyData = null;
            try {
                const privateSnap = await getDoc(doc(db, ...SHEET_PRIVATE_PATH));
                if (privateSnap.exists()) privateData = privateSnap.data();
            } catch (_) { privateData = null; }
            if (!privateData) {
                try {
                    const legacySnap = await getDoc(doc(db, 'global', 'settings'));
                    if (legacySnap.exists()) legacyData = legacySnap.data();
                } catch (_) { legacyData = null; }
            }
            const endpoint = resolveSheetEndpoint({
                role: AppState.currentUserRole, privateData, legacyData
            });
            AppState.eodSheetEndpointUrl = endpoint.url;
            AppState.eodSheetSecret = endpoint.secret;
        }

        // 3. NOW run auto-close so it knows which items to calculate leftovers for
        try {
            await performLazyAutoClose();
        } catch(err) { console.warn("Offline Mode: Skipped auto-close", err); }

        const rName = document.getElementById('report-user-name');
        if (rName) rName.innerText = AppState.userDisplayName;
        const rEmail = document.getElementById('report-user-email');
        if (rEmail) rEmail.innerText = AppState.currentUser.email ? formatUserIdentifier(AppState.currentUser.email) : '';
        const isCenterReportRole = isAdminOrOwnerRole(AppState.currentUserRole);
        let toggleWrapper = document.getElementById('admin-report-toggle-wrapper');
        if (toggleWrapper) toggleWrapper.style.display = isCenterReportRole ? 'flex' : 'none';
        const toggleInput = document.getElementById('admin-report-toggle');
        if (toggleInput && !isCenterReportRole) toggleInput.checked = false;

        const resolvedPhoto = safeImageUrl(AppState.currentUser.photoURL, DEFAULT_AVATAR_SVG);
        const rPhoto = document.getElementById('report-user-photo');
        if (rPhoto) rPhoto.src = resolvedPhoto;
        const hPhoto = document.getElementById('header-user-photo');
        if (hPhoto) hPhoto.src = resolvedPhoto;
        if (document.getElementById('tab-ers')?.classList.contains('active')) {
            document.getElementById('header-title').innerText = AppState.userNickname || AppState.userDisplayName;
        }
        renderImpersonationBanner(AppState);

        // --- MANAGER ROLE UI RESTRICTIONS ---
        const navBtns = document.querySelectorAll('.nav-item');
        const bottomNav = document.querySelector('.bottom-nav');
        if (roleIn(AppState.currentUserRole, ['manager', 'owner'])) {
            if (navBtns.length >= 2) {
                navBtns[0].style.display = 'none'; // Hide ERS
                navBtns[1].style.display = 'none'; // Hide Store
            }
            if (bottomNav) bottomNav.style.gridTemplateColumns = 'repeat(3, 1fr)';
        } else {
            if (navBtns.length >= 2) {
                navBtns[0].style.display = 'flex';
                navBtns[1].style.display = 'flex';
            }
            if (bottomNav) bottomNav.style.gridTemplateColumns = 'repeat(5, 1fr)';
        }

        const floorMgrCashBar = document.getElementById('floor-manager-cash-bar');
        if (floorMgrCashBar) {
            const showCashBar = normalizeRole(AppState.currentUserRole) === 'manager' && Boolean(AppState.canPerformCashActions);
            floorMgrCashBar.style.display = showCashBar ? 'block' : 'none';
        }

        updateCurrencyUI();
        // Perf: Store catalog renders on first Store tab switch (switchTab
        // always calls renderAppUI) — building ~all product cards during
        // startup only delays the ERS screen staff actually land on.

        const datePicker = document.getElementById('report-date-picker');
        if (datePicker) datePicker.value = getBusinessISODate(); // Asia/Dhaka, agrees with getStrictDate()
        
        // --- ROUTING LOGIC ---
        if (roleIn(AppState.currentUserRole, ['manager', 'owner'])) {
            // Managers and Owners bypass desk selection and go straight to Floor Map
            document.getElementById('modal-desk-select').classList.remove('active');
            AppState.currentDeskId = null; 
            AppState.currentSessionId = null; 
            
            let viewName = normalizeRole(AppState.currentUserRole) === 'owner' ? 'Owner View' : 'Manager View';
            AppState.currentDeskName = viewName;
            document.getElementById('header-title').innerText = viewName;
            
            setTimeout(() => {
                if (window.switchTab) window.switchTab('floor', 'Floor Map');
                fetchTransactionsForDate(); 
            }, 150);
            
        } else if (userData.assignedDate === todayStr && userData.assignedDeskId) {
            AppState.currentDeskId = userData.assignedDeskId;
            
            try {
                const deskSnap = await getDoc(doc(db, 'desks', AppState.currentDeskId));
                let deskData;
                if (deskSnap.exists()) {
                    deskData = deskSnap.data();
                    safeStorageSet('amolnama_cache_desk_' + AppState.currentDeskId, deskData);
                }

                if (deskData && deskData.status === 'open' && deskData.currentSessionId) {
                    const candidateSessionId = deskData.currentSessionId;
                    const resolvedDeskName = (deskData.name && deskData.name !== 'undefined') ? deskData.name : (AppState.currentDeskId.startsWith('personal_') ? (AppState.userNickname || AppState.userDisplayName.split(' ')[0]) + "'s Drawer" : 'Floor Desk');
                    const sessionSnap = await getDoc(doc(db, 'sessions', candidateSessionId));
                    const sData = sessionSnap.exists() ? sessionSnap.data() : null;

                    if (sData && isSessionForDate(candidateSessionId, sData.dateStr, todayStr)) {
                        AppState.currentSessionId = candidateSessionId;
                        AppState.currentSessionDate = todayStr;
                        AppState.currentDeskName = resolvedDeskName;
                        AppState.viewingDeskId = AppState.currentDeskId;
                        document.getElementById('header-title').innerText = `${AppState.currentDeskName}`;

                        safeStorageSet('amolnama_cache_session_' + AppState.currentSessionId, sData);
                        if (sData.openingBalances) {
                            AppState.currentOpeningInv = sData.openingBalances.inventory || {}; 
                        }
                        document.getElementById('modal-desk-select').classList.remove('active');
                        await fetchTransactionsForDate();
                    } else {
                        // Desk pointer was still on a previous day's session -> cleanly roll into today's session
                        await executeHandleDeskSelect(AppState.currentDeskId, resolvedDeskName, 'closed', null);
                    }
                } else {
                    AppState.currentDeskId = null;
                    AppState.currentSessionDate = '';
                    await setDoc(doc(db, 'users', AppState.currentUser.uid), { assignedDeskId: null, assignedDate: null, lastModifiedByUid: realUser.uid, updatedAt: serverTimestamp() }, { merge: true });
                    await loadFloorMap();
                }
            } catch (err) {
                console.warn("Offline Mode: Restoring desk/session from cache", err);
                let deskData = safeStorageGetJson('amolnama_cache_desk_' + AppState.currentDeskId, null);
                let sData = deskData?.currentSessionId ? safeStorageGetJson('amolnama_cache_session_' + deskData.currentSessionId, null) : null;
                if (deskData && deskData.status === 'open' && isSessionForDate(deskData.currentSessionId, sData?.dateStr, todayStr)) {
                    AppState.currentSessionId = deskData.currentSessionId;
                    AppState.currentSessionDate = todayStr;
                    AppState.currentDeskName = (deskData.name && deskData.name !== 'undefined') ? deskData.name : (AppState.currentDeskId.startsWith('personal_') ? (AppState.userNickname || AppState.userDisplayName.split(' ')[0]) + "'s Drawer" : 'Floor Desk');
                    AppState.viewingDeskId = AppState.currentDeskId;
                    document.getElementById('header-title').innerText = `${AppState.currentDeskName}`;
                    if (sData && sData.openingBalances) {
                        AppState.currentOpeningInv = sData.openingBalances.inventory || {}; 
                    }
                    document.getElementById('modal-desk-select').classList.remove('active');
                    await fetchTransactionsForDate();
                } else {
                    try { await loadFloorMap(); } catch(e){}
                }
            }
        } else {
            // Standard agent without active desk assigned today -> Auto-assign and open personal drawer
            const personalDeskId = 'personal_' + AppState.currentUser.uid;
            const myFirstName = AppState.userNickname || (AppState.userDisplayName ? AppState.userDisplayName.split(' ')[0] : 'Agent');
            const myDrawerName = `${myFirstName}'s Drawer`;
            
            try {
                // Instantly open/join the personal drawer in the background!
                await executeHandleDeskSelect(personalDeskId, myDrawerName, 'closed', null);
            } catch(autoErr) {
                console.error("Auto drawer assignment failed, falling back to map:", autoErr);
                await loadFloorMap();
            }
        }
    } catch(e) {
        console.error("App Initialization Error:", e);
        showAppAlert("Connection Problem", "Account could not load. Check internet, tap Retry. If it repeats, tell the manager — do not keep retrying sales.");
        // Fallback: Safely attempt to load map, but swallow errors if offline
        try {
            await loadFloorMap();
        } catch(fallbackErr) {
            console.error("Fallback routing failed:", fallbackErr);
            // Close loading overlays manually if everything fails
            document.getElementById('modal-desk-select').classList.remove('active');
        }
    } finally {
        if (onComplete) onComplete();
    }
    setTimeout(setupBottomSheetDrag, 300); // Failsafe to attach drag physics
}