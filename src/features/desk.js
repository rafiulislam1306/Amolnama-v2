// src/features/desk.js
import { collection, doc, setDoc, getDoc, getDocs, updateDoc, query, where, orderBy, limit, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { getStrictDate, formatLocalISODate, escapeHtml, escapeJsSingleQuote, generateTxId, safeStorageGetJson, safeStorageSet } from '../utils/helpers.js';
import { isSessionForDate, txBelongsToDeskOnDate, findOrphanedDeskTransactions } from '../utils/session-guard.js';
import { showAppAlert, showFlashMessage, openModal, closeModal } from '../utils/ui-helpers.js';
import { getInventoryChange, getPhysicalItems, getNormalizedTrackAs } from './inventory.js';
import { canUserPerformCashActions, openManagerCashModal } from './transfers.js';
import { priorityInventorySortOrder } from '../core/constants.js';
import {
    ReadCache,
    CACHE_TTL,
    invalidateDeskCaches,
    resolveCarryOverFromDeskDoc
} from '../utils/read-cache.js';

const ROLLOVER_DATE_STORAGE_KEY = 'amolnama_last_rollover_date';

let refreshingSessionPromise = null;
const healedOrphanTxIds = new Set();

async function fetchDeskTransactionsForRollover(deskId, sessionId, dateStr) {
    const uniqueDocs = new Map();
    if (sessionId) {
        const bySession = await getDocs(query(collection(db, 'transactions'), where('sessionId', '==', sessionId), where('isDeleted', '==', false)));
        bySession.forEach(d => uniqueDocs.set(d.id, d.data()));
    }
    if (deskId && dateStr) {
        const byDeskDate = await getDocs(query(collection(db, 'transactions'), where('deskId', '==', deskId), where('dateStr', '==', dateStr), where('isDeleted', '==', false)));
        byDeskDate.forEach(d => uniqueDocs.set(d.id, d.data()));
    }
    return Array.from(uniqueDocs.values());
}

/**
 * Ensures the active desk session belongs to today's date (DD/MM/YYYY).
 * Prevents overnight / long-open tabs from stamping today's transactions with yesterday's sessionId.
 */
export async function ensureFreshTodaySession({ silent = true } = {}) {
    if (!AppState.currentUser || !AppState.currentDeskId) return false;
    const todayStr = getStrictDate();
    if (AppState.currentSessionId && isSessionForDate(AppState.currentSessionId, AppState.currentSessionDate, todayStr)) {
        return true;
    }

    if (refreshingSessionPromise) {
        return refreshingSessionPromise;
    }

    refreshingSessionPromise = (async () => {
        try {
            const deskId = AppState.currentDeskId;
            const deskName = AppState.currentDeskName || (deskId.startsWith('personal_')
                ? `${AppState.userNickname || (AppState.userDisplayName ? AppState.userDisplayName.split(' ')[0] : 'Agent')}'s Drawer`
                : 'Floor Desk');

            // Sync date picker to today if it was stuck on a previous day from an overnight tab
            if (typeof document !== 'undefined') {
                const picker = document.getElementById('report-date-picker');
                if (picker && picker.value !== formatLocalISODate(new Date())) {
                    picker.value = formatLocalISODate(new Date());
                }
            }

            try {
                await performLazyAutoClose();
            } catch (rollErr) {
                console.warn("Rollover check during session refresh skipped:", rollErr);
            }

            await executeHandleDeskSelect(deskId, deskName, 'closed', null, { silent });
            return true;
        } catch (err) {
            console.warn("Failed to refresh stale session:", err);
            return false;
        } finally {
            refreshingSessionPromise = null;
        }
    })();

    return refreshingSessionPromise;
}

/**
 * Silently re-links today's orphaned transactions (matching deskId + dateStr but stale sessionId)
 * to the desk's active sessionId in Firestore so drawer math and future rollovers stay exact.
 */
export async function autoHealDeskOrphanedTransactions(deskId, activeSessionId, dateStr) {
    if (!AppState.currentUser || !deskId || !activeSessionId || !dateStr) return 0;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;

    const orphans = findOrphanedDeskTransactions(AppState.transactions, { deskId, activeSessionId, dateStr });
    if (orphans.length === 0) return 0;

    const isPrivileged = ['admin', 'owner', 'manager', 'center_manager'].includes(AppState.currentUserRole);
    const healable = orphans.filter(tx => (
        tx.docId &&
        !tx.isPending &&
        !tx.isOffline &&
        !healedOrphanTxIds.has(tx.docId) &&
        (isPrivileged || tx.agentId === AppState.currentUser.uid)
    ));
    if (healable.length === 0) return 0;

    healable.forEach(tx => healedOrphanTxIds.add(tx.docId));
    try {
        const batch = writeBatch(db);
        healable.forEach(tx => {
            batch.update(doc(db, 'transactions', tx.docId), { sessionId: activeSessionId });
            tx.sessionId = activeSessionId;
        });
        await batch.commit();
        return healable.length;
    } catch (err) {
        healable.forEach(tx => healedOrphanTxIds.delete(tx.docId));
        console.warn("Auto-heal orphaned desk transactions skipped:", err);
        return 0;
    }
}

// ==========================================
//   THE SEAMLESS DAILY ROLLOVER
// ==========================================
export async function performLazyAutoClose() {
    const todayStr = getStrictDate();
    try {
        // FREE-PLAN OPTIMIZATION: Skip Firestore check completely once today's rollover is already confirmed locally
        try {
            if (typeof localStorage !== 'undefined' && localStorage.getItem(ROLLOVER_DATE_STORAGE_KEY) === todayStr) {
                return;
            }
        } catch (_) {}

        // Check if system already rolled over today (Costs 1 read instead of 20+)
        const sysDocRef = doc(db, 'global', 'system_status');
        const sysSnap = await getDoc(sysDocRef);
        if (sysSnap.exists() && sysSnap.data().lastRolloverDate === todayStr) {
            try { if (typeof localStorage !== 'undefined') localStorage.setItem(ROLLOVER_DATE_STORAGE_KEY, todayStr); } catch (_) {}
            return;
        }

        const desksSnap = await getDocs(collection(db, 'desks'));

        for (const deskDoc of desksSnap.docs) {
            const deskId = deskDoc.id;
            const deskData = deskDoc.data();
            let currentSessId = deskData.currentSessionId;
            
            let lastSession = null;
            let lastSessionId = null;
            let needsRollover = false;
            let fastCarryOverInv = null;

            // 1. Determine if the current pointer is old
            if (currentSessId && currentSessId !== 'null') {
                const sessSnap = await getDoc(doc(db, 'sessions', currentSessId));
                if (sessSnap.exists()) {
                    const sData = sessSnap.data();
                    if (sData.dateStr !== todayStr) {
                        // Pointer is for an old day -> ROLLOVER REQUIRED
                        lastSession = sData;
                        lastSessionId = currentSessId;
                        needsRollover = true;
                    }
                }
            } else {
                // No active pointer -> Check stored closing pointer before scanning history
                const deskHint = resolveCarryOverFromDeskDoc(deskData, todayStr);
                if (deskHint.canSkipHistoryScan) {
                    fastCarryOverInv = deskHint.carryOverInv;
                    needsRollover = true;
                } else if (deskHint.pointerSessionId) {
                    const ptrSnap = await getDoc(doc(db, 'sessions', deskHint.pointerSessionId));
                    if (ptrSnap.exists() && ptrSnap.data().dateStr !== todayStr) {
                        lastSession = ptrSnap.data();
                        lastSessionId = deskHint.pointerSessionId;
                    }
                    needsRollover = true;
                } else {
                    needsRollover = true;
                }
            }

            if (needsRollover) {
                // 2. Legacy fallback: Find the most recent session from the past ONLY if desk had no stored pointer/snapshot
                if (!lastSession && !fastCarryOverInv) {
                    try {
                        const pastSnap = await getDocs(query(collection(db, 'sessions'), where('deskId', '==', deskId)));
                        let maxTime = 0;
                        pastSnap.forEach(docSnap => {
                            let s = docSnap.data();
                            if (s.dateStr === todayStr) return; // Ignore any blank ones already created for today
                            
                            let t = 0;
                            if (s.openedAt) {
                                if (typeof s.openedAt.toMillis === 'function') t = s.openedAt.toMillis();
                                else if (s.openedAt.seconds) t = s.openedAt.seconds * 1000;
                            }
                            if (t === 0 && s.dateStr) {
                                let pts = s.dateStr.split('/');
                                if (pts.length === 3) t = new Date(`${pts[2]}-${pts[1]}-${pts[0]}T00:00:00`).getTime();
                            }
                            
                            if (t > maxTime) {
                                maxTime = t;
                                lastSession = s;
                                lastSessionId = docSnap.id;
                            }
                        });
                    } catch (err) { console.error("History scan failed:", err); }
                }

                let carryOverInv = fastCarryOverInv ? { ...fastCarryOverInv } : {};
                let carryOverCash = 0;

                // 3. Calculate leftovers from the found history
                if (lastSession) {
                    if (lastSession.openingBalances?.inventory) {
                        Object.entries(lastSession.openingBalances.inventory).forEach(([k, v]) => {
                            let normKey = getNormalizedTrackAs(k);
                            if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + (parseInt(v, 10) || 0);
                        });
                    }
                    if (lastSession.status === 'open') carryOverCash = parseFloat(lastSession.openingBalances?.cash) || 0;

                    // Fetch ALL transactions for that session OR matching deskId + lastSession.dateStr
                    const rolloverTxs = await fetchDeskTransactionsForRollover(deskId, lastSessionId, lastSession.dateStr);
                    rolloverTxs.forEach(tx => {
                        let change = getInventoryChange(tx);
                        let normTrackAs = getNormalizedTrackAs(tx.trackAs);
                        if (change !== 0 && normTrackAs) carryOverInv[normTrackAs] = (carryOverInv[normTrackAs] || 0) + change;
                        if (lastSession.status === 'open') carryOverCash += (tx.cashAmt || 0);
                    });

                    // Seal the old session if it was left open
                    if (lastSession.status === 'open') {
                        let finalCash = carryOverCash;
                        if (finalCash > 0) {
                            await setDoc(doc(collection(db, 'transactions')), {
                                id: Date.now() + Math.floor(Math.random() * 1000),
                                receiptNo: `SYS-${Date.now().toString().slice(-4)}`,
                                type: 'adjustment', name: 'System Auto-Handover',
                                trackAs: 'Physical Cash', amount: finalCash, qty: 1,
                                payment: 'Auto-Dropped to Manager', cashAmt: -Math.abs(finalCash), mfsAmt: 0,
                                isDeleted: false, time: '11:59 PM', dateStr: lastSession.dateStr,
                                deskId: deskId, sessionId: lastSessionId, agentId: 'system',
                                agentName: 'System Auto-Close', timestamp: serverTimestamp()
                            });
                        }
                        await updateDoc(doc(db, 'sessions', lastSessionId), {
                            status: 'closed_by_system', closedAt: serverTimestamp(),
                            expectedClosing: { cash: 0, inventory: carryOverInv }
                        });
                        carryOverCash = 0;
                    }
                }

                // 4. Create the new Saturday session or Repair an existing blank one
                const deterministicId = `sess_${deskId}_${todayStr.replace(/\//g, '_')}`;
                const sessionDocRef = doc(db, 'sessions', deterministicId);
                let newSessionId = deterministicId;
                let newStatus = (lastSession && lastSession.status === 'open') ? 'open' : 'closed';

                const sessionSnap = await getDoc(sessionDocRef);
                if (sessionSnap.exists()) {
                    // REPAIR: Update the blank session already created today
                    await updateDoc(sessionDocRef, {
                        openingBalances: { cash: carryOverCash, inventory: carryOverInv }
                    });
                } else {
                    // NEW: Create brand new session
                    await setDoc(sessionDocRef, {
                        deskId: deskId, dateStr: todayStr, 
                        openedBy: 'System Auto-Rollover', openedByUid: 'system', openedAt: serverTimestamp(),
                        status: newStatus, openingBalances: { cash: carryOverCash, inventory: carryOverInv }
                    });
                }

                // 5. Finalize Desk Pointer (store lastSessionId & closing snapshot so future rollovers cost 0-1 reads)
                await updateDoc(doc(db, 'desks', deskId), {
                    status: newStatus,
                    currentSessionId: newSessionId,
                    lastSessionId: newSessionId,
                    lastSessionDate: todayStr,
                    lastClosingInventory: carryOverInv
                });
            }
        }
        
        // Mark rollover as complete for today so other agents logging in skip this heavy loop
        await setDoc(doc(db, 'global', 'system_status'), { lastRolloverDate: todayStr }, { merge: true });
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(ROLLOVER_DATE_STORAGE_KEY, todayStr); } catch (_) {}
        invalidateDeskCaches();
    } catch(e) { console.error("Rollover system failed:", e); }
}

// ==========================================
//    SHIFT & FLOOR MANAGEMENT
// ==========================================
export async function loadFloorMap(_hasRetried = false) {
    const container = document.getElementById('desk-list-container');
    if (!container || !AppState.currentUser) return;
    container.innerHTML = '<div class="spinner" style="margin: 0 auto;"></div>';
    document.getElementById('modal-desk-select')?.classList.add('active');

    try {
        const desksSnapshot = await getDocs(collection(db, 'desks'));
        let sharedDesksHTML = '';
        let personalDeskHTML = '';
        
        const personalDeskId = 'personal_' + AppState.currentUser.uid;
        const myFirstName = AppState.userNickname || (AppState.userDisplayName ? AppState.userDisplayName.split(' ')[0] : 'Agent');
        const myDrawerName = `${myFirstName}'s Drawer`;
        const safeDrawerName = escapeJsSingleQuote(myDrawerName);
        let foundPersonal = false;

        if (desksSnapshot.empty && !_hasRetried) {
            await setDoc(doc(db, 'desks', 'desk_1'), { name: 'Desk 1', status: 'closed', currentSessionId: null });
            await setDoc(doc(db, 'desks', 'desk_2'), { name: 'Desk 2', status: 'closed', currentSessionId: null });
            await setDoc(doc(db, 'desks', 'desk_3'), { name: 'Desk 3', status: 'closed', currentSessionId: null });
            await loadFloorMap(true); return;
        }

        desksSnapshot.forEach(docSnap => {
            const desk = docSnap.data();
            // Desks are now universally active
            const statusDot = '<div style="width: 10px; height: 10px; border-radius: 50%; background-color: #10b981; box-shadow: 0 0 8px rgba(16, 185, 129, 0.4);"></div>';
            const statusText = '<span style="color: var(--success-text); font-size: 0.8rem; font-weight: 600;">Active</span>';
            
            if (docSnap.id === personalDeskId) {
                foundPersonal = true;
                
                // Silent update to fix existing generic names in Firebase
                if (desk.name === 'Personal Drawer') {
                    setDoc(doc(db, 'desks', personalDeskId), { name: myDrawerName }, { merge: true }).catch(()=>{});
                }
                
                personalDeskHTML = `
                    <div style="margin-bottom: 32px;">
                        <div style="font-size: 0.75rem; font-weight: 800; color: var(--accent-color); text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; margin-left: 4px;">My Workspace</div>
                        <div class="admin-form-card floor-desk-select-card" role="button" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}" style="padding: 16px; margin-bottom: 0; cursor: pointer; transition: transform 0.1s; display: flex; justify-content: space-between; align-items: center; gap: 12px; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: 16px; box-shadow: 0 2px 8px rgba(0,0,0,0.04);" onclick="handleDeskSelect('${escapeJsSingleQuote(docSnap.id)}', '${safeDrawerName}', '${escapeJsSingleQuote(desk.status)}', '${escapeJsSingleQuote(desk.currentSessionId)}')">
                            <div style="display: flex; align-items: center; gap: 16px; min-width: 0; flex: 1;">
                                <div style="width: 48px; height: 48px; flex-shrink: 0; border-radius: 12px; background: rgba(139, 92, 246, 0.12); color: #8b5cf6; display: flex; align-items: center; justify-content: center;">
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>
                                </div>
                                <div style="min-width: 0; flex: 1;">
                                    <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: var(--text-primary); overflow-wrap: anywhere;">${escapeHtml(myDrawerName)}</h3>
                                    <div style="display: flex; align-items: center; gap: 6px; margin-top: 4px;">
                                        ${statusDot} ${statusText}
                                    </div>
                                </div>
                            </div>
                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.5; flex-shrink: 0;"><path d="m9 18 6-6-6-6"/></svg>
                        </div>
                    </div>
                `;
            } else if (!desk.isPersonal) {
                sharedDesksHTML += `
                    <div class="admin-form-card floor-desk-select-card" role="button" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}" style="padding: 16px; margin-bottom: 12px; cursor: pointer; transition: transform 0.1s; display: flex; justify-content: space-between; align-items: center; gap: 12px; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: 16px; box-shadow: 0 2px 8px rgba(0,0,0,0.02);" onclick="handleDeskSelect('${escapeJsSingleQuote(docSnap.id)}', '${escapeJsSingleQuote(desk.name)}', '${escapeJsSingleQuote(desk.status)}', '${escapeJsSingleQuote(desk.currentSessionId)}')">
                        <div style="display: flex; align-items: center; gap: 16px; min-width: 0; flex: 1;">
                            <div style="width: 48px; height: 48px; flex-shrink: 0; border-radius: 12px; background: rgba(14, 165, 233, 0.1); color: var(--accent-color); display: flex; align-items: center; justify-content: center;">
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="14" x="2" y="7" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>
                            </div>
                            <div style="min-width: 0; flex: 1;">
                                <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: var(--text-primary); overflow-wrap: anywhere;">${escapeHtml(desk.name)}</h3>
                                <div style="display: flex; align-items: center; gap: 6px; margin-top: 4px;">
                                    ${statusDot} ${statusText}
                                </div>
                            </div>
                        </div>
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.5; flex-shrink: 0;"><path d="m9 18 6-6-6-6"/></svg>
                    </div>
                `;
            }
        });

        if (!foundPersonal) {
            await setDoc(doc(db, 'desks', personalDeskId), { name: myDrawerName, status: 'closed', currentSessionId: null, isPersonal: true });
            personalDeskHTML = `
                <div style="margin-bottom: 32px;">
                    <div style="font-size: 0.75rem; font-weight: 800; color: var(--accent-color); text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; margin-left: 4px;">My Workspace</div>
                    <div class="admin-form-card floor-desk-select-card" role="button" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}" style="padding: 16px; margin-bottom: 0; cursor: pointer; transition: transform 0.1s; display: flex; justify-content: space-between; align-items: center; gap: 12px; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: 16px; box-shadow: 0 2px 8px rgba(0,0,0,0.04);" onclick="handleDeskSelect('${escapeJsSingleQuote(personalDeskId)}', '${safeDrawerName}', 'closed', 'null')">
                        <div style="display: flex; align-items: center; gap: 16px; min-width: 0; flex: 1;">
                            <div style="width: 48px; height: 48px; flex-shrink: 0; border-radius: 12px; background: rgba(139, 92, 246, 0.12); color: #8b5cf6; display: flex; align-items: center; justify-content: center;">
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>
                            </div>
                            <div style="min-width: 0; flex: 1;">
                                <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: var(--text-primary); overflow-wrap: anywhere;">${escapeHtml(myDrawerName)}</h3>
                                <div style="display: flex; align-items: center; gap: 6px; margin-top: 4px;">
                                    <div style="width: 10px; height: 10px; border-radius: 50%; background-color: #94a3b8;"></div> <span style="color: #94a3b8; font-size: 0.8rem; font-weight: 600;">Closed</span>
                                </div>
                            </div>
                        </div>
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.5; flex-shrink: 0;"><path d="m9 18 6-6-6-6"/></svg>
                    </div>
                </div>
            `;
        }

        if (sharedDesksHTML) {
            sharedDesksHTML = `
                <div style="margin-bottom: 24px;">
                    <div style="font-size: 0.75rem; font-weight: 700; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; margin-left: 4px;">Shared Floor Desks</div>
                    ${sharedDesksHTML}
                </div>
            `;
        }
        
        container.innerHTML = personalDeskHTML + sharedDesksHTML;
    } catch (e) { container.innerHTML = `<div style="color: var(--danger-text); padding:16px;">Error loading map. Refresh app.</div>`; }
}

export function handleDeskSelect(deskId, deskName, status, sessionId) {
    let actionText = status === 'open' ? 'join' : 'open';
    showAppAlert("Confirm Workspace", `Are you sure you want to ${actionText} ${deskName}?`, true, () => {
        executeHandleDeskSelect(deskId, deskName, status, sessionId);
    }, "Confirm");
}

export async function executeHandleDeskSelect(deskId, deskName, status, sessionId, options = {}) {
    const silent = Boolean(options && options.silent);
    let activeSessionId = (sessionId === 'null' || sessionId === 'undefined' || !sessionId) ? null : sessionId;
    const todayStr = getStrictDate();

    try {
        // ALWAYS verify an existing sessionId actually belongs to today before reusing it (even if status === 'open')
        if (activeSessionId) {
            const sessSnap = await getDoc(doc(db, 'sessions', activeSessionId));
            if (sessSnap.exists() && isSessionForDate(activeSessionId, sessSnap.data().dateStr, todayStr)) {
                if (status !== 'open' || sessSnap.data().status !== 'open') {
                    await updateDoc(doc(db, 'sessions', activeSessionId), {
                        status: 'open',
                        openedBy: AppState.userNickname || AppState.userDisplayName,
                        openedByUid: AppState.currentUser.uid,
                        deskName: deskName
                    });
                    await setDoc(doc(db, 'desks', deskId), { status: 'open', name: deskName, currentSessionId: activeSessionId }, { merge: true });
                }
            } else {
                activeSessionId = null;
            }
        }

        if (!activeSessionId) {
            const deterministicId = `sess_${deskId}_${todayStr.replace(/\//g, '_')}`;
            const sessionDocRef = doc(db, 'sessions', deterministicId);
            const sessionSnap = await getDoc(sessionDocRef);
            
            if (sessionSnap.exists()) {
                activeSessionId = deterministicId;
                const todaySession = sessionSnap.data();
                if (todaySession.status !== 'open') {
                    await updateDoc(sessionDocRef, {
                        status: 'open',
                        openedBy: AppState.userNickname || AppState.userDisplayName,
                        openedByUid: AppState.currentUser.uid,
                        deskName: deskName
                    });
                }
                await setDoc(doc(db, 'desks', deskId), { status: 'open', currentSessionId: activeSessionId, name: deskName }, { merge: true });
            } else {
                // FREE-PLAN OPTIMIZATION: Check desk doc's stored closing snapshot / pointer before scanning all past sessions
                let carryOverInv = {};
                let carryOverCash = 0;
                let lastSession = null;
                let lastSessionId = null;
                let resolvedFromDeskSnapshot = false;

                try {
                    const deskDocSnap = await getDoc(doc(db, 'desks', deskId));
                    if (deskDocSnap.exists()) {
                        const deskHint = resolveCarryOverFromDeskDoc(deskDocSnap.data(), todayStr);
                        if (deskHint.canSkipHistoryScan) {
                            Object.entries(deskHint.carryOverInv || {}).forEach(([k, v]) => {
                                const normKey = getNormalizedTrackAs(k);
                                if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + (parseInt(v, 10) || 0);
                            });
                            resolvedFromDeskSnapshot = true;
                        } else if (deskHint.pointerSessionId) {
                            const ptrSnap = await getDoc(doc(db, 'sessions', deskHint.pointerSessionId));
                            if (ptrSnap.exists() && ptrSnap.data().dateStr !== todayStr) {
                                lastSession = ptrSnap.data();
                                lastSessionId = deskHint.pointerSessionId;
                            }
                        }
                    }
                } catch (_) {}

                // Legacy fallback: scan past sessions ONLY if desk had no stored closing snapshot or session pointer
                if (!resolvedFromDeskSnapshot && !lastSession) {
                    const pastSnap = await getDocs(query(collection(db, 'sessions'), where('deskId', '==', deskId)));
                    let maxTime = 0;
                    
                    pastSnap.forEach(docSnap => {
                        let s = docSnap.data();
                        if (s.dateStr === todayStr) return; // skip today's session if any exist under other IDs (defense)
                        
                        let t = 0;
                        if (s.openedAt) {
                            if (typeof s.openedAt.toMillis === 'function') t = s.openedAt.toMillis();
                            else if (s.openedAt.seconds) t = s.openedAt.seconds * 1000;
                        }
                        if (t === 0 && s.dateStr) {
                            let pts = s.dateStr.split('/');
                            if (pts.length === 3) t = new Date(`${pts[2]}-${pts[1]}-${pts[0]}T00:00:00`).getTime();
                        }
                        if (t > maxTime) {
                            maxTime = t;
                            lastSession = s;
                            lastSessionId = docSnap.id;
                        }
                    });
                }

                if (!resolvedFromDeskSnapshot && lastSession) {
                    if (lastSession.openingBalances?.inventory) {
                        Object.entries(lastSession.openingBalances.inventory).forEach(([k, v]) => {
                            let normKey = getNormalizedTrackAs(k);
                            if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + (parseInt(v, 10) || 0);
                        });
                    }
                    const rolloverTxs = await fetchDeskTransactionsForRollover(deskId, lastSessionId, lastSession.dateStr);
                    rolloverTxs.forEach(tx => {
                        let change = getInventoryChange(tx);
                        let normTrackAs = getNormalizedTrackAs(tx.trackAs);
                        if (change !== 0 && normTrackAs) carryOverInv[normTrackAs] = (carryOverInv[normTrackAs] || 0) + change;
                    });
                }

                activeSessionId = deterministicId;
                await setDoc(sessionDocRef, {
                    deskId: deskId, 
                    dateStr: todayStr, 
                    openedBy: AppState.userNickname || AppState.userDisplayName, 
                    openedByUid: AppState.currentUser.uid, 
                    openedAt: serverTimestamp(),
                    status: 'open', 
                    openingBalances: { cash: carryOverCash, inventory: carryOverInv },
                    deskName: deskName
                });

                await setDoc(doc(db, 'desks', deskId), { status: 'open', currentSessionId: activeSessionId, lastSessionId: activeSessionId, lastSessionDate: todayStr, name: deskName }, { merge: true });
            }
        }

        await setDoc(doc(db, 'users', AppState.currentUser.uid), { assignedDeskId: deskId, assignedDate: todayStr }, { merge: true });
        invalidateDeskCaches();

        // Update local state ONLY after main network requests succeed
        AppState.currentDeskId = deskId;
        AppState.currentDeskName = deskName;
        AppState.currentSessionId = activeSessionId;
        AppState.currentSessionDate = todayStr;
        if (!silent || !AppState.viewingDeskId) {
            AppState.viewingDeskId = deskId;
        }

        document.getElementById('modal-desk-select')?.classList.remove('active');
        if (!silent) {
            const hdrTitle = document.getElementById('header-title');
            if (hdrTitle) hdrTitle.innerText = `${deskName}`;
        }
        
        const sessionSnap = await getDoc(doc(db, 'sessions', activeSessionId));
        if (sessionSnap.exists() && sessionSnap.data().openingBalances) {
            let dbCash = parseFloat(sessionSnap.data().openingBalances.cash) || 0;
            if (dbCash > 0) {
                await updateDoc(doc(db, 'sessions', activeSessionId), { 'openingBalances.cash': 0 });
                dbCash = 0;
            }
            AppState.currentOpeningCash = dbCash;
            AppState.currentOpeningInv = sessionSnap.data().openingBalances.inventory || {}; 
        }

        if (window.fetchTransactionsForDate) await window.fetchTransactionsForDate();
        if (!silent) {
            showFlashMessage(`Joined ${deskName}!`);
            if (window.switchTab) window.switchTab('desk', deskName);
            if (window.renderDeskDashboard) window.renderDeskDashboard(deskId);
        } else {
            if (typeof window.renderAppUI === 'function') window.renderAppUI();
            if (typeof window.renderDeskDashboard === 'function') window.renderDeskDashboard(AppState.viewingDeskId || deskId);
            if (typeof window.renderPersonalReport === 'function') window.renderPersonalReport();
        }

    } catch(e) { 
        console.error("Network/Permission error joining desk, entering Offline Mode fallback:", e); 
        AppState.lastError = "Desk Join: " + (e.message || String(e));
        if (!silent) {
            showAppAlert("Offline Fallback", "Could not connect workspace to the database. Switched to Offline Mode. Error: " + (e.message || e), false, null, "OK");
        }
        
        // 1. Generate a deterministic offline session ID matching the online scheme
        let offlineSessionId = `sess_${deskId}_${todayStr.replace(/\//g, '_')}`;

        AppState.currentDeskId = deskId;
        AppState.currentDeskName = deskName;
        AppState.currentSessionId = offlineSessionId;
        AppState.currentSessionDate = todayStr;
        if (!silent || !AppState.viewingDeskId) {
            AppState.viewingDeskId = deskId;
        }
        AppState.currentOpeningCash = 0;
        AppState.currentOpeningInv = {};

        const sessionPayload = {
            deskId: deskId, 
            dateStr: todayStr, 
            openedBy: AppState.userNickname || AppState.userDisplayName, 
            openedByUid: AppState.currentUser.uid, 
            status: 'open', 
            openingBalances: { cash: 0, inventory: {} },
            deskName: deskName,
            isOfflineGenerated: true
        };

        // 2. Cache it locally so it survives reloads
        safeStorageSet('amolnama_cache_desk_' + deskId, {
            status: 'open', currentSessionId: offlineSessionId, name: deskName
        });
        safeStorageSet('amolnama_cache_session_' + offlineSessionId, sessionPayload);

        // 3. Queue it for sync (deduplicated by session id)
        const parsedOfflineSessions = safeStorageGetJson('amolnama_offline_sessions', []);
        let offlineSessions = Array.isArray(parsedOfflineSessions) ? parsedOfflineSessions : [];
        const existingIdx = offlineSessions.findIndex(s => s && s.id === offlineSessionId);
        if (existingIdx > -1) {
            offlineSessions[existingIdx] = { id: offlineSessionId, data: sessionPayload };
        } else {
            offlineSessions.push({ id: offlineSessionId, data: sessionPayload });
        }
        safeStorageSet('amolnama_offline_sessions', offlineSessions);

        document.getElementById('modal-desk-select')?.classList.remove('active');
        if (!silent) {
            const hdrTitle = document.getElementById('header-title');
            if (hdrTitle) hdrTitle.innerText = `${deskName}`;
        }
        
        if (window.fetchTransactionsForDate) await window.fetchTransactionsForDate();
        
        if (!silent) {
            if (typeof window.showAppAlert === 'function') {
                window.showAppAlert("Offline Workspace", "You have joined this workspace offline. Sales will be saved to your device and can be synced later.");
            }
            if (window.switchTab) window.switchTab('desk', deskName);
            if (window.renderDeskDashboard) window.renderDeskDashboard(deskId);
        }
    }
}

// ==========================================
//    FLOOR MAP UI & DRAWER ROUTING
// ==========================================
export function shouldIncludeDeskOnFloor({ session, isMyDesk, hasSalesActivity, totalStockQty, liveCash }) {
    const isPersonalDrawer = Boolean(session && session.deskId && session.deskId.startsWith('personal_'));
    const isCurrentDesk = Boolean(isMyDesk || (session && session.deskId && AppState.currentDeskId && session.deskId === AppState.currentDeskId));
    // Inactive desk filter: skip shared floor desks with no activity/stock/cash, but DO NOT skip active personal drawers or the user's current desk
    if (!isPersonalDrawer && !isCurrentDesk && !hasSalesActivity && totalStockQty === 0 && liveCash === 0) {
        return false;
    }
    return true;
}

export function generateFloorDeskCard({ session, isMyDesk, liveCash, invDisplay, displayDeskName, agentNamesStr, rankBadgeHTML = '' }) {
    let cardStyle = isMyDesk 
        ? `margin-bottom: 0; padding: 20px; width: 100%; max-width: 100%; overflow: hidden; box-sizing: border-box; background: var(--info-bg); border: 2px solid var(--info-border); border-radius: 20px; box-shadow: 0 8px 24px rgba(0,0,0,0.06); position: relative; transition: all 0.3s var(--spring-physics);`
        : `margin-bottom: 0; padding: 20px; width: 100%; max-width: 100%; overflow: hidden; box-sizing: border-box; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: 20px; box-shadow: 0 4px 16px rgba(0,0,0,0.03); position: relative; transition: all 0.3s var(--spring-physics);`;

    let badge = '';
    if (isMyDesk) {
        badge = `<div style="position: absolute; top: 0; right: 0; background: var(--info-text); color: var(--surface-color); font-size: 0.65rem; font-weight: 800; padding: 6px 16px; border-bottom-left-radius: 16px; border-top-right-radius: 18px; text-transform: uppercase; letter-spacing: 1px; z-index: 5;">My Drawer</div>`;
    }

    let safeDeskName = escapeJsSingleQuote(displayDeskName || '');
    let actionBtn = isMyDesk 
        ? `<button type="button" class="btn-primary-full" style="width: 100%; margin-top: 8px; border-radius: 14px;" onpointerdown="this.style.transform='scale(0.96)'" onpointerup="this.style.transform='scale(1)'" onclick="openMyDeskDashboard()">Open My Drawer</button>`
        : `<button type="button" class="btn-outline" style="width: 100%; color: var(--purple-text); border-color: var(--purple-border); padding: 14px; margin-top: 8px; border-radius: 14px; font-weight: 700;" onpointerdown="this.style.transform='scale(0.95)'" onpointerup="this.style.transform='scale(1)'" onclick="peekAtDesk('${escapeJsSingleQuote(session.deskId)}', '${safeDeskName}')">View Details</button>`;

    let agentIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.7;"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`;

    return `
        <div style="${cardStyle}">
            ${badge}
            <div style="margin-bottom: 16px; position: relative;">
                <h4 style="margin: 0 0 6px 0; color: var(--text-primary); font-size: 1.35rem; font-weight: 800; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: 'Outfit', sans-serif; padding-right: ${isMyDesk ? '84px' : '0px'};">
                    ${escapeHtml(displayDeskName)}
                </h4>
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <div style="display: flex; align-items: center; gap: 6px; font-size: 0.9rem; color: ${isMyDesk ? 'var(--info-text)' : 'var(--text-secondary)'}; font-weight: 600; min-width: 0;">
                        ${agentIcon}
                        <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(agentNamesStr)}</span>
                    </div>
                    ${rankBadgeHTML}
                </div>
            </div>
            
            <div style="background: ${isMyDesk ? 'var(--surface-color)' : 'var(--bg-color)'}; border-radius: 12px; padding: 12px 16px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; border: 1px solid var(--border-color);">
                <span style="font-size: 0.85rem; font-weight: 700; color: ${isMyDesk ? 'var(--info-text)' : 'var(--text-secondary)'}; text-transform: uppercase; letter-spacing: 0.5px;">Live Cash</span>
                <span class="tabular-nums" style="font-size: 1.35rem; font-weight: 800; color: var(--success-text); letter-spacing: -0.5px;">${liveCash} <span style="font-size: 0.9rem; opacity: 0.8;">Tk</span></span>
            </div>

            <div style="margin-bottom: ${isMyDesk ? '8px' : '16px'};">
                <span style="display: block; font-size: 0.75rem; font-weight: 800; color: ${isMyDesk ? 'var(--info-text)' : 'var(--text-secondary)'}; margin-bottom: 10px; text-transform: uppercase; letter-spacing: 0.5px;">Physical Stock</span>
                <div style="display: flex; flex-wrap: wrap; gap: 8px;">${invDisplay}</div>
            </div>
            
            ${actionBtn}
        </div>
    `;
}

export function shouldShowFloorManagerCashBar({ role, canPerformCashActions } = {}) {
    const userRole = role !== undefined ? role : AppState.currentUserRole;
    const canCash = canPerformCashActions !== undefined ? canPerformCashActions : AppState.canPerformCashActions;
    return userRole === 'manager' && Boolean(canCash);
}

export async function renderLiveFloorTab() {
    const cashBar = document.getElementById('floor-manager-cash-bar');
    if (cashBar) {
        const showCashBar = shouldShowFloorManagerCashBar();
        cashBar.style.display = showCashBar ? 'block' : 'none';
    }

    const container = document.getElementById('live-floor-container');
    container.innerHTML = '<div class="spinner" style="align-self: center; margin-top: 40px;"></div>';

    const emptyFloorStateHTML = `
        <div class="empty-state" style="grid-column: 1 / -1; width: 100%;">
            <div class="empty-state-icon">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>
            </div>
            <div class="empty-state-title">No Active Desks on Floor</div>
            <div class="empty-state-desc">Open a desk or personal drawer to begin recording floor sales and activity.</div>
        </div>`;

    try {
        const todayStr = getStrictDate();
        // FREE-PLAN OPTIMIZATION: Cache open sessions for 45s so live sales repaint Floor Map with 0 extra reads
        const openSessionsList = await ReadCache.getOrFetch(`open_sessions:${todayStr}`, CACHE_TTL.OPEN_SESSIONS_MS, async () => {
            const snap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
            return snap.docs.map(d => ({ id: d.id, data: d.data() }));
        });
        if (!openSessionsList || openSessionsList.length === 0) { container.innerHTML = emptyFloorStateHTML; return; }

        let uniqueDesks = new Map();
        openSessionsList.forEach(entry => {
            const data = entry.data;
            if (data.dateStr !== todayStr) return;
            if (uniqueDesks.has(data.deskId)) {
                const existingOpenedAt = uniqueDesks.get(data.deskId).data.openedAt;
                const newOpenedAt = data.openedAt;
                const existingTime = (existingOpenedAt && typeof existingOpenedAt.toMillis === 'function') ? existingOpenedAt.toMillis() : (existingOpenedAt?.seconds ? existingOpenedAt.seconds * 1000 : 0);
                const newTime = (newOpenedAt && typeof newOpenedAt.toMillis === 'function') ? newOpenedAt.toMillis() : (newOpenedAt?.seconds ? newOpenedAt.seconds * 1000 : 0);
                if (newTime > existingTime) {
                    uniqueDesks.set(data.deskId, entry);
                }
            } else {
                uniqueDesks.set(data.deskId, entry);
            }
        });
        
        let docsArray = Array.from(uniqueDesks.values());
        docsArray.sort((a, b) => a.data.deskId.localeCompare(b.data.deskId, undefined, { numeric: true }));
        
        let myIndex = docsArray.findIndex(entry => entry.id === AppState.currentSessionId || (AppState.currentDeskId && entry.data.deskId === AppState.currentDeskId));
        if (myIndex > 0) {
            let myDoc = docsArray.splice(myIndex, 1)[0];
            docsArray.unshift(myDoc);
        }

        let floorHTML = '';
        for (const docSnap of docsArray) {
            const session = docSnap.data; const sid = docSnap.id;
            const isPersonalDrawer = Boolean(session.deskId && session.deskId.startsWith('personal_'));
            const isMyDesk = (sid === AppState.currentSessionId) || Boolean(session.deskId && AppState.currentDeskId && session.deskId === AppState.currentDeskId);
            
            // 3. ZERO READ COST: Match by sessionId OR deskId+todayStr so stale-session txs still count on Floor Map
            const sessionTxs = AppState.transactions.filter(tx => txBelongsToDeskOnDate(tx, {
                deskId: session.deskId,
                sessionId: sid,
                dateStr: todayStr
            }));

            let liveCash = parseFloat(session.openingBalances?.cash) || 0;
            let liveInv = {};
            if (session.openingBalances?.inventory) {
                Object.entries(session.openingBalances.inventory).forEach(([k, v]) => {
                    let normKey = getNormalizedTrackAs(k);
                    if (normKey) liveInv[normKey] = (liveInv[normKey] || 0) + (parseInt(v, 10) || 0);
                });
            }
            let liveServicesCount = 0;

            sessionTxs.forEach(tx => {
                let safeCashAmt = tx.cashAmt !== undefined ? tx.cashAmt : (tx.payment === 'Cash' ? tx.amount : 0);
                liveCash += safeCashAmt;
                
                let change = getInventoryChange(tx);
                if (change !== 0) {
                    let normKey = getNormalizedTrackAs(tx.trackAs);
                    if (normKey) liveInv[normKey] = (liveInv[normKey] || 0) + change;
                } else {
                    let txCategory = tx.cat;
                    if (!txCategory) {
                        let catItem = Object.values(AppState.globalCatalog).find(c => c.name === tx.name);
                        if (catItem) txCategory = catItem.cat;
                    }
                    if (txCategory === 'service' || txCategory === 'free-action') {
                        liveServicesCount += Math.abs(tx.qty);
                    }
                }
            });

            // Filter out inactive desks (no sales/product/service transactions today, 0 remaining physical stock, and 0 live cash)
            let totalStockQty = Object.values(liveInv).reduce((sum, qty) => sum + Math.max(0, qty || 0), 0);
            let hasSalesActivity = false;
            sessionTxs.forEach(tx => {
                if (tx.type === 'Item' || tx.type === 'ERS' || tx.type === 'sale') {
                    hasSalesActivity = true;
                }
            });

            if (!shouldIncludeDeskOnFloor({ session, isMyDesk, hasSalesActivity, totalStockQty, liveCash })) {
                continue;
            }

            let invDisplay = '';
            let sortedLiveInv = Object.entries(liveInv).sort((a, b) => {
                let indexA = priorityInventorySortOrder.indexOf(a[0]);
                let indexB = priorityInventorySortOrder.indexOf(b[0]);
                if (indexA !== -1 && indexB !== -1) return indexA - indexB;
                if (indexA !== -1) return -1;
                if (indexB !== -1) return 1;
                return a[0].localeCompare(b[0]);
            });

            for (const [name, qty] of sortedLiveInv) {
                if (qty !== 0) {
                    let isLow = qty < 3;
                    let bg = isLow ? 'var(--danger-bg)' : 'var(--bg-color)';
                    let border = isLow ? 'var(--danger-border)' : 'var(--border-color)';
                    let color = isLow ? 'var(--danger-text)' : 'var(--text-secondary)';
                    invDisplay += `<div style="flex-grow: 1; min-width: 0; max-width: 100%; display: flex; justify-content: space-between; align-items: center; background:${bg}; border: 1px solid ${border}; padding:6px 10px; border-radius:12px; font-size:0.75rem; color:${color}; font-weight:700;"><span style="overflow-wrap: anywhere;">${escapeHtml(name)}</span> <span style="margin-left: 8px; padding-left: 8px; border-left: 1px solid ${border}; flex-shrink: 0;">${qty}</span></div>`;
                }
            }
            
            if (invDisplay) {
                // Invisible flex-grow spacer to stop the last row from stretching!
                invDisplay += `<div style="flex-grow: 999;"></div>`;
            } else {
                invDisplay = '<span style="font-size:0.8rem; color:var(--text-secondary); font-style: italic;">No physical stock tracked.</span>';
            }

            // isMyDesk is defined at the beginning of the loop

            let displayDeskName = session.deskName;
            let agentNamesStr = session.openedBy ? session.openedBy.split(' ')[0] : 'Agent';

            // SELF-HEALING: If this is an older session missing the denormalized name, or it was auto-opened by the System
            if (!displayDeskName || agentNamesStr === 'System') {
                try {
                    const deskDocData = await ReadCache.getOrFetch(`desk_doc:${session.deskId}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                        const dSnap = await getDoc(doc(db, 'desks', session.deskId));
                        return dSnap.exists() ? dSnap.data() : null;
                    });
                    if (deskDocData && deskDocData.name) {
                        displayDeskName = deskDocData.name;
                    } else if (session.deskId && session.deskId.startsWith('personal_')) {
                        const uid = session.deskId.replace('personal_', '');
                        const userDocData = await ReadCache.getOrFetch(`user_doc:${uid}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                            const uSnap = await getDoc(doc(db, 'users', uid));
                            return uSnap.exists() ? uSnap.data() : null;
                        });
                        if (userDocData && userDocData.nickname) {
                            displayDeskName = `${userDocData.nickname}'s Drawer`;
                            agentNamesStr = userDocData.nickname;
                        } else if (userDocData && userDocData.displayName) {
                            const firstName = userDocData.displayName.split(' ')[0];
                            displayDeskName = `${firstName}'s Drawer`;
                            agentNamesStr = firstName;
                        } else {
                            displayDeskName = "Personal Drawer";
                        }
                    } else {
                        displayDeskName = session.deskId.startsWith('personal_') ? "Personal Drawer" : session.deskId.replace('_', ' ').toUpperCase();
                    }
                    
                    // If it's a personal drawer, extract the agent's name to replace "System"
                    if (session.deskId.startsWith('personal_') && displayDeskName.includes("'s Drawer")) {
                        agentNamesStr = displayDeskName.replace("'s Drawer", "").trim();
                    }

                    // Update cached session object + heal Firestore doc so future renders need 0 lookups
                    session.deskName = displayDeskName;
                    session.openedBy = agentNamesStr;
                    updateDoc(doc(db, 'sessions', sid), { deskName: displayDeskName, openedBy: agentNamesStr }).catch(()=>{});
                } catch(e) {
                    displayDeskName = session.deskId.replace('_', ' ').toUpperCase();
                }
            }

            if (session.deskId.startsWith('personal_') && isMyDesk) {
                displayDeskName = "My Drawer";
            }

            floorHTML += generateFloorDeskCard({
                session,
                isMyDesk,
                liveCash,
                invDisplay,
                displayDeskName,
                agentNamesStr,
                rankBadgeHTML: ''
            });
        }
        if (!floorHTML) {
            container.innerHTML = emptyFloorStateHTML;
        } else {
            container.innerHTML = floorHTML;
        }
    } catch (e) { 
        const personalDeskId = 'personal_' + (AppState.currentUser?.uid || 'guest');
        const myFirstName = AppState.userNickname || (AppState.userDisplayName ? AppState.userDisplayName.split(' ')[0] : 'Agent');
        const myDrawerName = `${myFirstName}'s Drawer`;
        const safeDrawerName = escapeJsSingleQuote(myDrawerName);

        container.innerHTML = `
            <div style="padding: 40px 20px; text-align: center;">
                <div class="empty-state-icon" style="margin: 0 auto 16px auto;">
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l20 20"/><path d="M8.53 8.53A9 9 0 0 1 19.76 12.4"/><path d="M4.68 4.68A13 13 0 0 0 2.08 9.5"/><path d="M12 20h.01"/></svg>
                </div>
                <h3 style="color: var(--danger-text); margin-bottom: 8px;">Floor Map Offline</h3>
                <p style="color: var(--text-secondary); margin-bottom: 24px; font-size: 0.95rem;">Cannot sync with other agents on the floor due to connection issues.</p>
                
                <div style="padding: 20px; background: var(--surface-color); border: 1px solid var(--border-color); border-radius: 16px; text-align: left; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
                    <h4 style="margin: 0 0 8px 0; font-size: 1.1rem; color: var(--text-primary);">My Workspace</h4>
                    <p style="margin: 0 0 16px 0; color: var(--text-secondary); font-size: 0.85rem; line-height: 1.4;">You can still open your personal drawer to record sales offline. Sales will be saved locally.</p>
                    <button type="button" class="btn-primary-full" style="width: 100%; border-radius: 12px; font-weight: 800; padding: 14px;" onpointerdown="this.style.transform='scale(0.96)'" onpointerup="this.style.transform='scale(1)'" onclick="handleDeskSelect('${escapeJsSingleQuote(personalDeskId)}', '${safeDrawerName}', 'closed', 'null')">
                        Open My Drawer
                    </button>
                </div>
            </div>
        `;
    }
}

export function openMyDeskDashboard() {
    AppState.viewingDeskId = AppState.currentDeskId;
    const peekHeader = document.getElementById('desk-peek-header');
    if (peekHeader) peekHeader.style.display = 'none';
    
    const actionBtns = document.getElementById('desk-action-buttons');
    if (actionBtns) actionBtns.style.display = 'block';
    
    const deskTitle = document.getElementById('desk-dashboard-title');
    if (deskTitle) deskTitle.innerText = AppState.currentDeskName + ' (My Drawer)';
    
    if (window.switchTab) window.switchTab('desk', AppState.currentDeskName);
    if (window.renderDeskDashboard) window.renderDeskDashboard(AppState.currentDeskId);
}

export function peekAtDesk(targetDeskId, targetDeskName) {
    if (targetDeskId === AppState.currentDeskId) {
        openMyDeskDashboard(); 
    } else {
        AppState.viewingDeskId = targetDeskId;
        const actionBtns = document.getElementById('desk-action-buttons');
        if (actionBtns) actionBtns.style.display = 'none';
        
        const peekHeader = document.getElementById('desk-peek-header');
        if (peekHeader) peekHeader.style.display = 'flex';
        
        const deskTitle = document.getElementById('desk-dashboard-title');
        if (deskTitle) deskTitle.innerText = targetDeskName;

        if (window.switchTab) window.switchTab('desk', targetDeskName + ' (Peek)');
        if (window.renderDeskDashboard) window.renderDeskDashboard(targetDeskId);
    }
}

export function handleMyDrawerNav() {
    if (AppState.currentDeskId) {
        openMyDeskDashboard();
    } else if (canUserPerformCashActions()) {
        openManagerCashModal();
    } else {
        showAppAlert("No Active Desk", "You are not currently assigned to an open desk. Please open or join one from the Live Floor map first.");
        if(window.switchTab) window.switchTab('floor', 'Live Floor Map');
    }
}

// ==========================================
//    CLOSE DESK & RECONCILIATION
// ==========================================
let expectedClosingStats = { cash: 0, inventory: {} };
let actualClosingStats = { cash: 0, inventory: {} };
let isClosingDesk = false;

export async function initiateCloseDesk() {
    if (!AppState.currentSessionId || !AppState.currentDeskId) { showAppAlert("Error", "You are not assigned to an open desk."); return; }

    try {
        const sessionSnap = await getDoc(doc(db, 'sessions', AppState.currentSessionId));
        if (!sessionSnap.exists()) {
            showAppAlert("Error", "Active desk session could not be found.");
            return;
        }

        const sessionData = sessionSnap.data();
        let expectedCash = parseFloat(sessionData.openingBalances?.cash) || 0;
        let expectedMfs = 0;
        let expectedInv = {};
        if (sessionData.openingBalances?.inventory) {
            Object.entries(sessionData.openingBalances.inventory).forEach(([k, v]) => {
                let normKey = getNormalizedTrackAs(k);
                if (normKey) expectedInv[normKey] = (expectedInv[normKey] || 0) + (parseInt(v, 10) || 0);
            });
        }

        const closeTxs = await fetchDeskTransactionsForRollover(
            AppState.currentDeskId,
            AppState.currentSessionId,
            sessionData.dateStr || getStrictDate()
        );

        closeTxs.forEach(tx => {
            let safeCashAmt = tx.cashAmt !== undefined ? tx.cashAmt : (tx.payment === 'Cash' ? tx.amount : 0);
            expectedCash += safeCashAmt; 
            expectedMfs += (tx.mfsAmt !== undefined ? tx.mfsAmt : (tx.payment === 'MFS' ? tx.amount : 0));
            
            let change = getInventoryChange(tx);
            if (change !== 0) {
                let normKey = getNormalizedTrackAs(tx.trackAs);
                if (normKey) expectedInv[normKey] = (expectedInv[normKey] || 0) + change;
            }
        });

        expectedClosingStats = { cash: expectedCash, mfs: expectedMfs, inventory: expectedInv };

        let invHTML = '';
        let itemsToCount = Object.keys(expectedInv);
        
        if(itemsToCount.length === 0) invHTML = '<p style="text-align:center; color: var(--text-secondary); font-size: 0.9rem;">No physical inventory tracked today.</p>';
        else {
            itemsToCount.forEach(itemName => {
                let qty = expectedInv[itemName];
                if (qty > 0) {
                    invHTML += `
                        <div style="display:flex; justify-content:space-between; align-items:center; padding: 6px 0; border-bottom:1px dashed var(--border-color); font-size: 0.9rem;">
                            <span style="color:var(--text-secondary); font-weight: 600;">${escapeHtml(itemName)}</span>
                            <span class="tabular-nums" style="color:var(--text-primary); font-weight: 800;">${qty}</span>
                        </div>
                    `;
                }
            });
            if (!invHTML) invHTML = '<p style="text-align:center; color: var(--text-secondary); font-size: 0.9rem;">All tracked stock is at 0.</p>';
        }

        const modalContent = `
            <div style="background-color: var(--surface-color); padding: calc(16px + env(safe-area-inset-top)) 20px 16px 20px; display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); position: sticky; top: 0; z-index: 10;">
                <h3 style="margin: 0; font-size: 1.25rem; font-weight: 800; color: var(--text-primary);">Close Shift</h3>
                <button type="button" style="background: none; border: none; color: var(--danger-text); font-weight: 600; font-size: 1rem; padding: 4px 0; cursor: pointer;" onclick="closeModal('modal-close-desk')">Cancel</button>
            </div>

            <div style="flex: 1; overflow-y: auto; padding: 24px 20px; padding-bottom: calc(24px + env(safe-area-inset-bottom));">
                <p style="color: var(--text-secondary); font-size: 0.9rem; margin-bottom: 24px; line-height: 1.5;">Please hand over the following expected cash and items to your manager. This will permanently seal your shift.</p>
          
                <div class="admin-form-card" style="margin-bottom: 24px; padding: 20px; border: 2px solid var(--success-border); background: var(--success-bg);">
                    <label style="display: block; font-size: 0.8rem; font-weight: 800; color: var(--success-text); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px;">Expected Cash Handover</label>
                    <div class="tabular-nums" style="font-size: 2rem; font-weight: 900; color: var(--success-text);">${expectedCash} Tk</div>
                    <div class="tabular-nums" style="font-size: 0.85rem; font-weight: 600; color: var(--success-text); margin-top: 4px;">Expected MFS: ${expectedMfs} Tk</div>
                </div>

                <div style="font-size: 0.8rem; font-weight: 800; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">Expected Physical Stock</div>
                <div class="admin-form-card" style="padding: 16px; margin-bottom: 32px; background: var(--surface-strong); border: 1px solid var(--border-color);">
                    ${invHTML}
                </div>

                <button type="button" class="btn-primary-full" style="padding: 16px; font-size: 1.1rem; background: #dc2626; display: flex; justify-content: center; align-items: center; gap: 8px; box-shadow: 0 4px 16px rgba(220,38,38,0.3);" onclick="submitClosingReport()">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
                    CONFIRM & SEAL DESK
                </button>
            </div>
        `;
        document.getElementById('close-desk-content').innerHTML = modalContent;
        openModal('modal-close-desk');
    } catch (e) {
        console.error("Could not load desk closing summary:", e);
        showAppAlert("Error", "Could not load desk closing summary. Check connection.");
    }
}

export async function submitClosingReport() {
    if (isClosingDesk) return;
    if (!AppState.currentDeskId || !AppState.currentSessionId) {
        showAppAlert("Error", "You are not assigned to an open desk.");
        return;
    }

    isClosingDesk = true;
    actualClosingStats.cash = expectedClosingStats.cash;
    actualClosingStats.inventory = expectedClosingStats.inventory;

    const closeBtn = document.querySelector('#close-desk-content button[onclick*="submitClosingReport"]');
    if (typeof window.setButtonLoading === 'function') {
        window.setButtonLoading(closeBtn, true, 'Sealing Desk...');
    }

    try {
        await setDoc(doc(collection(db, 'eod_reports')), {
            deskId: AppState.currentDeskId,
            sessionId: AppState.currentSessionId,
            dateStr: getStrictDate(),
            submittedBy: AppState.userNickname || AppState.userDisplayName,
            submittedAt: serverTimestamp(),
            expectedClosing: expectedClosingStats,
            actualClosing: actualClosingStats,
            variance: 0, 
            managerDrop: expectedClosingStats.cash,
            retainedFloat: 0
        });

        await updateDoc(doc(db, 'sessions', AppState.currentSessionId), {
            status: 'closed', closedAt: serverTimestamp()
        });

        await updateDoc(doc(db, 'desks', AppState.currentDeskId), {
            status: 'closed',
            currentSessionId: null,
            lastSessionId: AppState.currentSessionId,
            lastSessionDate: getStrictDate(),
            lastClosingInventory: expectedClosingStats.inventory || {}
        });

        await updateDoc(doc(db, 'users', AppState.currentUser.uid), {
            assignedDeskId: null, assignedDate: null
        });
        invalidateDeskCaches();

        // Only run cleanup if all database writes succeed
        closeModal('modal-close-desk');
        showFlashMessage("Desk Sealed! Shift complete.");
        
        AppState.currentDeskId = null;
        AppState.currentSessionId = null;
        AppState.currentSessionDate = '';
        AppState.viewingDeskId = null;
        document.getElementById('header-title').innerText = 'Floor Map';
        
        if(window.fetchTransactionsForDate) window.fetchTransactionsForDate();
        if(window.switchTab) window.switchTab('floor', 'Live Floor Map');
        loadFloorMap(); 

    } catch (e) { 
        console.error("Failed to close desk:", e);
        if (typeof window.showAppAlert === 'function') {
            window.showAppAlert("Sync Error", "Could not seal the desk. Check your connection to ensure the data is saved safely.");
        }
    } finally {
        isClosingDesk = false;
        if (typeof window.setButtonLoading === 'function') {
            window.setButtonLoading(closeBtn, false);
        }
    }
}