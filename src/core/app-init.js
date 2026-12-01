// src/core/app-init.js
import { doc, getDoc, setDoc, collection, query, where, getDocs } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from './state.js';
import { getStrictDate, formatLocalISODate, formatUserIdentifier } from '../utils/helpers.js';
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
    readStoredImpersonationUid,
    clearStoredImpersonationUid,
    DEFAULT_AVATAR_SVG,
    renderImpersonationBanner
} from '../utils/impersonation.js';
import { ReadCache, CACHE_TTL } from '../utils/read-cache.js';

export function updateCurrencyUI() { 
    const userCurrency = 'Tk';
    document.querySelectorAll('.ers-currency').forEach(el => { 
        if(!el.innerText.includes('Qty')) el.innerText = userCurrency; 
    }); 
}
export async function initUserData(onComplete) {
    if(!AppState.currentUser) return;
    
    // Start background Recycle SIM listener immediately on login
    try {
        initRecycleListener();
    } catch(recycleErr) {
        console.warn("Failed to init background recycle listener:", recycleErr);
    }

    try {
        const realUser = AppState.realUser || AppState.currentUser;
        AppState.realUser = realUser;
        const realDisplayName = realUser.displayName || AppState.realUserDisplayName || 'User';
        const realUserDocRef = doc(db, 'users', realUser.uid);
        const todayStr = getStrictDate();

        let realUserData = {};
        try {
            const realDocSnap = await getDoc(realUserDocRef);
            if (realDocSnap.exists()) {
                realUserData = realDocSnap.data();
                localStorage.setItem('amolnama_cache_user_' + realUser.uid, JSON.stringify(realUserData));
                AppState.realUserRole = realUserData.role || 'user';
                AppState.realUserNickname = realUserData.nickname || '';
                AppState.realUserDisplayName = realDisplayName;
                if (!AppState.impersonatingUid && !readStoredImpersonationUid()) {
                    // Only update email and name on normal login (avoid writing the role field to prevent security rules rejections)
                    await setDoc(realUserDocRef, { email: realUser.email || null, displayName: realDisplayName }, { merge: true });
                }
            } else {
                AppState.realUserRole = 'user';
                AppState.realUserNickname = '';
                AppState.realUserDisplayName = realDisplayName;
                // Write role: 'user' on initial profile creation
                await setDoc(realUserDocRef, { email: realUser.email || null, displayName: realDisplayName, role: 'user', canPerformCashActions: false }, { merge: true });
            }
        } catch (err) {
            console.warn("Offline Mode: Loading user data from cache", err);
            AppState.lastError = "User Init: " + (err.message || String(err));
            realUserData = JSON.parse(localStorage.getItem('amolnama_cache_user_' + realUser.uid) || '{}');
            AppState.realUserRole = realUserData.role || 'user';
            AppState.realUserNickname = realUserData.nickname || '';
            AppState.realUserDisplayName = realDisplayName;
        }

        // Verify whether an authorized Center Admin impersonation session is requested
        const requestedTargetUid = AppState.impersonatingUid || readStoredImpersonationUid();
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
                    localStorage.setItem('amolnama_cache_user_' + requestedTargetUid, JSON.stringify(targetUserData));
                }
            } catch (targetErr) {
                console.warn("Offline Mode: Loading impersonated user from cache", targetErr);
                const cachedTarget = JSON.parse(localStorage.getItem('amolnama_cache_user_' + requestedTargetUid) || 'null');
                if (cachedTarget && typeof cachedTarget === 'object') {
                    targetUserData = cachedTarget;
                }
            }

            if (targetUserData) {
                const profile = buildImpersonatedUserProfile(requestedTargetUid, targetUserData);
                AppState.isImpersonating = true;
                AppState.impersonatingUid = requestedTargetUid;
                AppState.currentUser = profile.user;
                AppState.userDisplayName = profile.displayName;
                AppState.userNickname = profile.nickname;
                AppState.currentUserRole = profile.role;
                AppState.canPerformCashActions = profile.canPerformCashActions;
                userData = targetUserData;
            } else {
                AppState.isImpersonating = false;
                AppState.impersonatingUid = null;
                clearStoredImpersonationUid();
                AppState.currentUser = realUser;
                AppState.userDisplayName = AppState.realUserDisplayName;
                AppState.userNickname = AppState.realUserNickname;
                AppState.currentUserRole = AppState.realUserRole;
                AppState.canPerformCashActions = Boolean(realUserData.canPerformCashActions);
                showAppAlert("Account Unavailable", "The selected user account could not be found. Returned to your Admin account.");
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

        // 2. Fetch global catalog & inventory groups BEFORE auto-close (cached 10m to save reads on account switches)
        try {
            const gData = await ReadCache.getOrFetch('global_settings', CACHE_TTL.GLOBAL_SETTINGS_MS, async () => {
                const globalDoc = await getDoc(doc(db, 'global', 'settings'));
                return (globalDoc.exists() && globalDoc.data().catalog) ? globalDoc.data() : null;
            });
            if (gData && gData.catalog) {
                AppState.globalCatalog = gData.catalog;
                AppState.globalInventoryGroups = gData.inventoryGroups || defaultInventoryGroups;
                AppState.globalTransferAgentsCount = gData.transferAgentsCount || 6;
                AppState.globalLowStockThreshold = normalizeThreshold(gData.lowStockThreshold, DEFAULT_LOW_STOCK_THRESHOLD);
                localStorage.setItem('amolnama_cache_global', JSON.stringify({
                    catalog: AppState.globalCatalog,
                    inventoryGroups: AppState.globalInventoryGroups,
                    transferAgentsCount: AppState.globalTransferAgentsCount,
                    lowStockThreshold: AppState.globalLowStockThreshold
                }));
            } else {
                AppState.globalCatalog = defaultCatalog;
                AppState.globalInventoryGroups = defaultInventoryGroups;
                AppState.globalTransferAgentsCount = 6;
                AppState.globalLowStockThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
                if (['admin', 'owner'].includes(AppState.currentUserRole)) {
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
            const cachedGlobal = JSON.parse(localStorage.getItem('amolnama_cache_global') || 'null');
            if (cachedGlobal) {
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

        // 3. NOW run auto-close so it knows which items to calculate leftovers for
        try {
            await performLazyAutoClose();
        } catch(err) { console.warn("Offline Mode: Skipped auto-close", err); }

        const rName = document.getElementById('report-user-name');
        if (rName) rName.innerText = AppState.userDisplayName;
        const rEmail = document.getElementById('report-user-email');
        if (rEmail) rEmail.innerText = AppState.currentUser.email ? formatUserIdentifier(AppState.currentUser.email) : '';
        const isCenterReportRole = ['admin', 'owner'].includes(AppState.currentUserRole);
        let toggleWrapper = document.getElementById('admin-report-toggle-wrapper');
        if (toggleWrapper) toggleWrapper.style.display = isCenterReportRole ? 'flex' : 'none';
        const toggleInput = document.getElementById('admin-report-toggle');
        if (toggleInput && !isCenterReportRole) toggleInput.checked = false;

        const resolvedPhoto = AppState.currentUser.photoURL || DEFAULT_AVATAR_SVG;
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
        if (['manager', 'owner'].includes(AppState.currentUserRole)) {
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
            const showCashBar = AppState.currentUserRole === 'manager' && Boolean(AppState.canPerformCashActions);
            floorMgrCashBar.style.display = showCashBar ? 'block' : 'none';
        }

        updateCurrencyUI(); 
        if (typeof window.renderAppUI === 'function') window.renderAppUI();
        
        const datePicker = document.getElementById('report-date-picker');
        if (datePicker) datePicker.value = formatLocalISODate(new Date());
        
        // --- ROUTING LOGIC ---
        if (['manager', 'owner'].includes(AppState.currentUserRole)) {
            // Managers and Owners bypass desk selection and go straight to Floor Map
            document.getElementById('modal-desk-select').classList.remove('active');
            AppState.currentDeskId = null; 
            AppState.currentSessionId = null; 
            
            let viewName = AppState.currentUserRole === 'owner' ? 'Owner View' : 'Manager View';
            AppState.currentDeskName = viewName;
            document.getElementById('header-title').innerText = viewName;
            
            setTimeout(() => {
                if (window.switchTab) window.switchTab('floor', 'Live Floor Map');
                fetchTransactionsForDate(); 
            }, 150);
            
        } else if (userData.assignedDate === todayStr && userData.assignedDeskId) {
            AppState.currentDeskId = userData.assignedDeskId;
            
            try {
                const deskSnap = await getDoc(doc(db, 'desks', AppState.currentDeskId));
                let deskData;
                if (deskSnap.exists()) {
                    deskData = deskSnap.data();
                    localStorage.setItem('amolnama_cache_desk_' + AppState.currentDeskId, JSON.stringify(deskData));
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

                        localStorage.setItem('amolnama_cache_session_' + AppState.currentSessionId, JSON.stringify(sData));
                        if (sData.openingBalances) {
                            AppState.currentOpeningCash = parseFloat(sData.openingBalances.cash) || 0;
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
                    await setDoc(doc(db, 'users', AppState.currentUser.uid), { assignedDeskId: null, assignedDate: null }, { merge: true });
                    await loadFloorMap();
                }
            } catch (err) {
                console.warn("Offline Mode: Restoring desk/session from cache", err);
                let deskData = JSON.parse(localStorage.getItem('amolnama_cache_desk_' + AppState.currentDeskId) || 'null');
                let sData = deskData?.currentSessionId ? JSON.parse(localStorage.getItem('amolnama_cache_session_' + deskData.currentSessionId) || 'null') : null;
                if (deskData && deskData.status === 'open' && isSessionForDate(deskData.currentSessionId, sData?.dateStr, todayStr)) {
                    AppState.currentSessionId = deskData.currentSessionId;
                    AppState.currentSessionDate = todayStr;
                    AppState.currentDeskName = (deskData.name && deskData.name !== 'undefined') ? deskData.name : (AppState.currentDeskId.startsWith('personal_') ? (AppState.userNickname || AppState.userDisplayName.split(' ')[0]) + "'s Drawer" : 'Floor Desk');
                    AppState.viewingDeskId = AppState.currentDeskId;
                    document.getElementById('header-title').innerText = `${AppState.currentDeskName}`;
                    if (sData && sData.openingBalances) {
                        AppState.currentOpeningCash = parseFloat(sData.openingBalances.cash) || 0;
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
        showAppAlert("Connection Error", "Failed to sync user data. If this persists, check your Firestore security rules.");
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