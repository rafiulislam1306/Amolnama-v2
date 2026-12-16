// src/features/desk.js
import { collection, doc, setDoc, getDoc, getDocs, updateDoc, query, where, limit, serverTimestamp, writeBatch, runTransaction } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { getStrictDate, getBusinessISODate, escapeHtml, escapeJsSingleQuote, generateTxId, roundMoney, num, safeStorageGetJson, safeStorageSet } from '../utils/helpers.js';
import { isSessionForDate, txBelongsToDeskOnDate, findOrphanedDeskTransactions } from '../utils/session-guard.js';
import { showAppAlert, showFlashMessage, openModal, closeModal } from '../utils/ui-helpers.js';
import { getInventoryChange, getNormalizedTrackAs } from './inventory.js';
import { canUserPerformCashActions, openManagerCashModal } from './transfers.js';
import { getImpersonationAuditMeta } from '../utils/impersonation.js';
import { computeLiveCashVariance, formatLiveVarianceLabel } from '../utils/redesign-helpers.js';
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

// Coerce stored (possibly type-confused, audit P0-3) numerics before render/math.
const fmtMoney = (v) => roundMoney(num(v));
const fmtQty = (v) => Math.trunc(num(v));

/**
 * Pure closing math (audit P1-9): real counted cash vs expected.
 * variance = actual - expected (negative = shortage);
 * managerDrop = counted cash handed over after retaining the float.
 */
export function computeClosingVariance({ expectedCash = 0, actualCash = 0, retainedFloat = 0 } = {}) {
    const expected = roundMoney(num(expectedCash));
    const actual = roundMoney(num(actualCash));
    const retained = roundMoney(Math.max(0, num(retainedFloat)));
    return {
        expectedCash: expected,
        actualCash: actual,
        retainedFloat: retained,
        variance: roundMoney(actual - expected),
        managerDrop: roundMoney(Math.max(0, actual - retained))
    };
}

/**
 * Expected closing balances from a session doc + its transactions.
 * Shared by initiateCloseDesk (display) and submitClosingReport (fresh
 * recompute at submit time, so sales during counting are not lost).
 */
export function computeExpectedClosing(sessionData = {}, txs = []) {
    let cash = roundMoney(num(sessionData?.openingBalances?.cash));
    let mfs = 0;
    const inventory = {};
    Object.entries(sessionData?.openingBalances?.inventory || {}).forEach(([k, v]) => {
        const normKey = getNormalizedTrackAs(k);
        if (normKey) inventory[normKey] = (inventory[normKey] || 0) + fmtQty(v);
    });
    (Array.isArray(txs) ? txs : []).forEach(tx => {
        if (!tx || tx.isDeleted) return;
        cash += (tx.cashAmt !== undefined && tx.cashAmt !== null) ? num(tx.cashAmt) : (tx.payment === 'Cash' ? num(tx.amount) : 0);
        mfs += (tx.mfsAmt !== undefined && tx.mfsAmt !== null) ? num(tx.mfsAmt) : (tx.payment === 'MFS' ? num(tx.amount) : 0);
        const change = getInventoryChange(tx);
        if (change !== 0) {
            const normKey = getNormalizedTrackAs(tx.trackAs);
            if (normKey) inventory[normKey] = (inventory[normKey] || 0) + fmtQty(change);
        }
    });
    return { cash: roundMoney(cash), mfs: roundMoney(mfs), inventory };
}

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
                if (picker && picker.value !== getBusinessISODate()) {
                    picker.value = getBusinessISODate();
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
        for (let i = 0; i < healable.length; i += 450) {
            const chunk = healable.slice(i, i + 450);
            const batch = writeBatch(db);
            chunk.forEach(tx => {
                batch.update(doc(db, 'transactions', tx.docId), { sessionId: activeSessionId });
            });
            await batch.commit();
            chunk.forEach(tx => { tx.sessionId = activeSessionId; });
        }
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

        // P1-8: atomically CLAIM today's rollover on system_status so two
        // first-logins cannot both run it (double auto-handover cash drops).
        // A claim by someone else younger than 10 minutes aborts; an older
        // claim is treated as crashed and may be taken over. If the claim
        // transaction itself fails (offline), skip rollover gracefully —
        // never run it unclaimed.
        const sysDocRef = doc(db, 'global', 'system_status');
        const claimUid = AppState.currentUser?.uid || 'unknown';
        let claim;
        try {
            claim = await runTransaction(db, async (tx) => {
                const snap = await tx.get(sysDocRef);
                const data = snap.exists() ? snap.data() : {};
                if (data.lastRolloverDate === todayStr) return { claimed: false, done: true };
                const claimAgeMs = Date.now() - num(data.rolloverClaimAt);
                if (data.rolloverClaimDate === todayStr && data.rolloverClaimBy && data.rolloverClaimBy !== claimUid && claimAgeMs < 10 * 60 * 1000) {
                    return { claimed: false, done: false };
                }
                tx.set(sysDocRef, {
                    rolloverClaimDate: todayStr,
                    rolloverClaimBy: claimUid,
                    rolloverClaimAt: Date.now()
                }, { merge: true });
                return { claimed: true, done: false };
            });
        } catch (claimErr) {
            console.warn("Rollover claim failed (offline?), skipping rollover:", claimErr);
            return;
        }
        if (!claim.claimed) {
            if (claim.done) {
                try { if (typeof localStorage !== 'undefined') localStorage.setItem(ROLLOVER_DATE_STORAGE_KEY, todayStr); } catch (_) {}
            }
            return;
        }

        const desksSnap = await getDocs(collection(db, 'desks'));
        let allDesksOk = true;

        for (const deskDoc of desksSnap.docs) {
          try {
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
                } else {
                    // Pointer points at a missing session doc -> repair via rollover
                    needsRollover = true;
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

            if (!needsRollover) continue;

            // 2. Legacy fallback: Find the most recent session from the past ONLY if desk had no stored pointer/snapshot
            if (!lastSession && !fastCarryOverInv) {
                try {
                    const pastSnap = await getDocs(query(collection(db, 'sessions'), where('deskId', '==', deskId)));
                    let maxTime = 0;
                    pastSnap.forEach(docSnap => {
                        let sess = docSnap.data();
                        if (sess.dateStr === todayStr) return; // Ignore any blank ones already created for today

                        let t = 0;
                        if (sess.openedAt) {
                            if (typeof sess.openedAt.toMillis === 'function') t = sess.openedAt.toMillis();
                            else if (sess.openedAt.seconds) t = sess.openedAt.seconds * 1000;
                        }
                        if (t === 0 && sess.dateStr) {
                            let pts = sess.dateStr.split('/');
                            if (pts.length === 3) t = new Date(`${pts[2]}-${pts[1]}-${pts[0]}T00:00:00`).getTime();
                        }

                        if (t > maxTime) {
                            maxTime = t;
                            lastSession = sess;
                            lastSessionId = docSnap.id;
                        }
                    });
                } catch (err) { console.error("History scan failed:", err); }
            }

            let carryOverInv = fastCarryOverInv ? { ...fastCarryOverInv } : {};
            Object.keys(carryOverInv).forEach(k => { carryOverInv[k] = fmtQty(carryOverInv[k]); });
            let carryOverCash = 0;

            // 3. Calculate leftovers from the found history
            const lastWasOpen = Boolean(lastSession && lastSession.status === 'open');
            if (lastSession) {
                if (lastSession.openingBalances?.inventory) {
                    Object.entries(lastSession.openingBalances.inventory).forEach(([k, v]) => {
                        let normKey = getNormalizedTrackAs(k);
                        if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + fmtQty(v);
                    });
                }
                if (lastWasOpen) carryOverCash = roundMoney(num(lastSession.openingBalances?.cash));
                else carryOverCash = roundMoney(num(lastSession.retainedFloat ?? deskData.retainedFloat));

                // Fetch ALL transactions for that session OR matching deskId + lastSession.dateStr
                const rolloverTxs = await fetchDeskTransactionsForRollover(deskId, lastSessionId, lastSession.dateStr);
                rolloverTxs.forEach(tx => {
                    let change = getInventoryChange(tx);
                    let normTrackAs = getNormalizedTrackAs(tx.trackAs);
                    if (change !== 0 && normTrackAs) carryOverInv[normTrackAs] = (carryOverInv[normTrackAs] || 0) + fmtQty(change);
                    if (lastWasOpen) carryOverCash += num(tx.cashAmt);
                });
                carryOverCash = roundMoney(carryOverCash);
            }

            // 4. One atomic batch per desk: deterministic handover (if the old
            // session was left open with cash) + close old session +
            // create/repair today's session + desk pointer. A rerun after a
            // crash re-derives the same deterministic IDs, so no duplicate
            // cash drop can be created.
            const batch = writeBatch(db);
            const deterministicId = `sess_${deskId}_${todayStr.replace(/\//g, '_')}`;
            const sessionDocRef = doc(db, 'sessions', deterministicId);
            let newStatus = lastWasOpen ? 'open' : 'closed';

            if (lastSession && lastWasOpen) {
                const finalCash = carryOverCash;
                if (finalCash > 0) {
                    const handoverId = `handover_${deskId}_${String(lastSession.dateStr || '').replace(/\//g, '_')}`;
                    const handoverRef = doc(db, 'transactions', handoverId);
                    const existingHandover = await getDoc(handoverRef);
                    if (!existingHandover.exists()) {
                        batch.set(handoverRef, {
                            id: generateTxId(),
                            clientTxId: handoverId,
                            docId: handoverId,
                            receiptNo: `SYS-${handoverId.slice(-8)}`,
                            type: 'adjustment', name: 'System Auto-Handover',
                            trackAs: 'Physical Cash', amount: finalCash, qty: 1,
                            payment: 'Auto-Dropped to Manager', cashAmt: -Math.abs(finalCash), mfsAmt: 0,
                            isDeleted: false, time: '11:59 PM', dateStr: lastSession.dateStr,
                            deskId: deskId, sessionId: lastSessionId, agentId: 'system',
                            agentName: 'System Auto-Close', createdByUid: claimUid,
                            timestamp: serverTimestamp()
                        });
                    }
                }
                batch.update(doc(db, 'sessions', lastSessionId), {
                    status: 'closed_by_system', closedAt: serverTimestamp(),
                    expectedClosing: { cash: roundMoney(finalCash), inventory: carryOverInv }
                });
                carryOverCash = 0;
            }

            const sessionSnap = await getDoc(sessionDocRef);
            if (sessionSnap.exists()) {
                const existing = sessionSnap.data();
                newStatus = existing.status === 'open' ? 'open' : newStatus;
                // REPAIR only a truly blank session: no transactions yet AND
                // blank/zero openings. Never overwrite openings of a session
                // that already has activity (P1-8).
                const openings = existing.openingBalances || {};
                const openingsBlank = num(openings.cash) === 0 &&
                    Object.values(openings.inventory || {}).every(v => fmtQty(v) === 0);
                if (openingsBlank) {
                    // Provisional offline-joined sessions (review B2) may be
                    // repaired even after sales sync: opening balances are
                    // additive to transaction math, so fixing them later is
                    // correct and prevents permanent zero openings.
                    let canRepair = existing.provisionalOpening === true;
                    if (!canRepair) {
                        const existingTxSnap = await getDocs(query(
                            collection(db, 'transactions'),
                            where('sessionId', '==', deterministicId),
                            limit(1)
                        ));
                        canRepair = existingTxSnap.empty;
                    }
                    if (canRepair) {
                        batch.update(sessionDocRef, {
                            openingBalances: { cash: carryOverCash, inventory: carryOverInv },
                            provisionalOpening: false
                        });
                    }
                }
            } else {
                batch.set(sessionDocRef, {
                    deskId: deskId, dateStr: todayStr,
                    openedBy: 'System Auto-Rollover', openedByUid: 'system', openedAt: serverTimestamp(),
                    status: newStatus, openingBalances: { cash: carryOverCash, inventory: carryOverInv }
                });
            }

            // Desk pointer (store lastSessionId & closing snapshot so future rollovers cost 0-1 reads)
            batch.set(doc(db, 'desks', deskId), {
                status: newStatus,
                currentSessionId: deterministicId,
                lastSessionId: deterministicId,
                lastSessionDate: todayStr,
                lastClosingInventory: carryOverInv,
                closingSnapshotValid: true
            }, { merge: true });

            await batch.commit();
          } catch (deskErr) {
            allDesksOk = false;
            console.error(`Rollover failed for desk ${deskDoc.id}:`, deskErr);
          }
        }

        // Only stamp completion after EVERY desk succeeded; otherwise the
        // claim expires in 10 minutes and a later login retries (per-desk
        // batches + deterministic handover IDs make the retry idempotent).
        if (allDesksOk) {
            await setDoc(sysDocRef, { lastRolloverDate: todayStr }, { merge: true });
            try { if (typeof localStorage !== 'undefined') localStorage.setItem(ROLLOVER_DATE_STORAGE_KEY, todayStr); } catch (_) {}
            invalidateDeskCaches();
        }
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
            await setDoc(doc(db, 'desks', 'desk_1'), { name: 'Desk 1', status: 'closed', currentSessionId: null }, { merge: true });
            await setDoc(doc(db, 'desks', 'desk_2'), { name: 'Desk 2', status: 'closed', currentSessionId: null }, { merge: true });
            await setDoc(doc(db, 'desks', 'desk_3'), { name: 'Desk 3', status: 'closed', currentSessionId: null }, { merge: true });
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
            try {
                await runTransaction(db, async (tx) => {
                    const ref = doc(db, 'desks', personalDeskId);
                    const snap = await tx.get(ref);
                    if (!snap.exists()) {
                        tx.set(ref, { name: myDrawerName, status: 'closed', currentSessionId: null, isPersonal: true });
                    }
                });
            } catch (_) {
                // Fallback: merge only identity fields, never status/currentSessionId
                await setDoc(doc(db, 'desks', personalDeskId), { name: myDrawerName, isPersonal: true }, { merge: true }).catch(() => {});
            }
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
                                if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + fmtQty(v);
                            });
                            carryOverCash = roundMoney(num(deskDocSnap.data().retainedFloat));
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
                            if (normKey) carryOverInv[normKey] = (carryOverInv[normKey] || 0) + fmtQty(v);
                        });
                    }
                    const rolloverTxs = await fetchDeskTransactionsForRollover(deskId, lastSessionId, lastSession.dateStr);
                    const lastWasOpen = lastSession.status === 'open';
                    if (lastWasOpen) carryOverCash = roundMoney(num(lastSession.openingBalances?.cash));
                    else carryOverCash = roundMoney(num(lastSession.retainedFloat));
                    rolloverTxs.forEach(tx => {
                        let change = getInventoryChange(tx);
                        let normTrackAs = getNormalizedTrackAs(tx.trackAs);
                        if (change !== 0 && normTrackAs) carryOverInv[normTrackAs] = (carryOverInv[normTrackAs] || 0) + change;
                        if (lastWasOpen) carryOverCash += (tx.cashAmt !== undefined && tx.cashAmt !== null) ? num(tx.cashAmt) : (tx.payment === 'Cash' ? num(tx.amount) : 0);
                    });
                    carryOverCash = roundMoney(carryOverCash);
                    if (lastWasOpen && lastSessionId) {
                        // Manual open must close out a left-open prior day the
                        // same way rollover does (review B4), otherwise the
                        // cash vanishes and rollover later skips this desk.
                        const closeBatch = writeBatch(db);
                        if (carryOverCash > 0) {
                            const handoverId = `handover_${deskId}_${String(lastSession.dateStr || '').replace(/\//g, '_')}`;
                            const handoverRef = doc(db, 'transactions', handoverId);
                            const existingHandover = await getDoc(handoverRef);
                            if (!existingHandover.exists()) {
                                closeBatch.set(handoverRef, {
                                    id: generateTxId(), clientTxId: handoverId, docId: handoverId,
                                    receiptNo: `SYS-${handoverId.slice(-8)}`,
                                    type: 'adjustment', name: 'System Auto-Handover',
                                    trackAs: 'Physical Cash', amount: carryOverCash, qty: 1,
                                    payment: 'Auto-Dropped to Manager', cashAmt: -Math.abs(carryOverCash), mfsAmt: 0,
                                    isDeleted: false, time: '11:59 PM', dateStr: lastSession.dateStr,
                                    deskId, sessionId: lastSessionId, agentId: 'system',
                                    agentName: 'System Auto-Close', createdByUid: AppState.currentUser.uid,
                                    timestamp: serverTimestamp()
                                });
                            }
                        }
                        closeBatch.update(doc(db, 'sessions', lastSessionId), {
                            status: 'closed_by_system', closedAt: serverTimestamp(),
                            expectedClosing: { cash: carryOverCash, inventory: carryOverInv }
                        });
                        await closeBatch.commit();
                        carryOverCash = 0;
                    }
                }

                activeSessionId = deterministicId;
                // Create-if-absent: a concurrent join/rollover may have just
                // created today's session; never overwrite its openingBalances.
                await runTransaction(db, async (tx) => {
                    const snap = await tx.get(sessionDocRef);
                    if (!snap.exists()) {
                        tx.set(sessionDocRef, {
                            deskId: deskId,
                            dateStr: todayStr,
                            openedBy: AppState.userNickname || AppState.userDisplayName,
                            openedByUid: AppState.currentUser.uid,
                            openedAt: serverTimestamp(),
                            status: 'open',
                            openingBalances: { cash: roundMoney(num(carryOverCash)), inventory: carryOverInv },
                            deskName: deskName
                        });
                    } else if (snap.data().status !== 'open') {
                        tx.update(sessionDocRef, {
                            status: 'open',
                            openedBy: AppState.userNickname || AppState.userDisplayName,
                            openedByUid: AppState.currentUser.uid,
                            deskName: deskName
                        });
                    }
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
            // P1-10: opening balances are immutable after creation. Carried
            // cash stays in the drawer; remove it only via an explicit
            // adjustment transaction (Manager Drop), never silently here.
            const dbCash = roundMoney(num(sessionSnap.data().openingBalances.cash));
            AppState.currentOpeningCash = dbCash;
            const openingInv = {};
            Object.entries(sessionSnap.data().openingBalances.inventory || {}).forEach(([k, v]) => {
                openingInv[k] = fmtQty(v);
            });
            AppState.currentOpeningInv = openingInv;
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
        const errCode = String(e?.code || '');
        if (errCode.includes('permission-denied')) {
            console.error("Permission denied joining desk:", e);
            if (!silent) showAppAlert("Access Denied", "You do not have permission to join this desk. Please contact your manager.");
            return;
        }
        console.error("Network error joining desk, entering Offline Mode fallback:", e); 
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
            isOfflineGenerated: true,
            provisionalOpening: true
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
                <span class="tabular-nums" style="font-size: 1.35rem; font-weight: 800; color: var(--success-text); letter-spacing: -0.5px;">${fmtMoney(liveCash)} <span style="font-size: 0.9rem; opacity: 0.8;">Tk</span></span>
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

            let liveCash = roundMoney(num(session.openingBalances?.cash));
            let liveInv = {};
            if (session.openingBalances?.inventory) {
                Object.entries(session.openingBalances.inventory).forEach(([k, v]) => {
                    let normKey = getNormalizedTrackAs(k);
                    if (normKey) liveInv[normKey] = (liveInv[normKey] || 0) + fmtQty(v);
                });
            }
            let liveServicesCount = 0;

            sessionTxs.forEach(tx => {
                let safeCashAmt = (tx.cashAmt !== undefined && tx.cashAmt !== null) ? num(tx.cashAmt) : (tx.payment === 'Cash' ? num(tx.amount) : 0);
                liveCash = roundMoney(liveCash + safeCashAmt);
                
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
                        liveServicesCount += Math.abs(fmtQty(tx.qty));
                    }
                }
            });

            // Filter out inactive desks (no sales/product/service transactions today, 0 remaining physical stock, and 0 live cash)
            let totalStockQty = Object.values(liveInv).reduce((sum, qty) => sum + Math.max(0, fmtQty(qty)), 0);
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

            for (const [name, rawQty] of sortedLiveInv) {
                const qty = fmtQty(rawQty);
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
        const closeTxs = await fetchDeskTransactionsForRollover(
            AppState.currentDeskId,
            AppState.currentSessionId,
            sessionData.dateStr || getStrictDate()
        );
        const expected = computeExpectedClosing(sessionData, closeTxs);
        const expectedCash = expected.cash;
        const expectedMfs = expected.mfs;
        const expectedInv = expected.inventory;
        expectedClosingStats = expected;

        // P1-9: real physical count inputs for EVERY tracked item, including
        // zero and negative expected (negative highlighted, never hidden).
        let invHTML = '';
        const itemsToCount = Object.keys(expectedInv).sort((a, b) => {
            const ia = priorityInventorySortOrder.indexOf(a);
            const ib = priorityInventorySortOrder.indexOf(b);
            if (ia !== -1 && ib !== -1) return ia - ib;
            if (ia !== -1) return -1;
            if (ib !== -1) return 1;
            return a.localeCompare(b);
        });
        const hasNegative = itemsToCount.some(name => fmtQty(expectedInv[name]) < 0);

        if (itemsToCount.length === 0) {
            invHTML = '<p style="text-align:center; color: var(--text-secondary); font-size: 0.9rem;">No physical inventory tracked today.</p>';
        } else {
            itemsToCount.forEach(itemName => {
                const qty = fmtQty(expectedInv[itemName]);
                const negative = qty < 0;
                invHTML += `
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:12px; padding: 8px 0; border-bottom:1px dashed var(--border-color); font-size: 0.9rem; ${negative ? 'background: var(--danger-bg); border-radius: 8px; padding-left: 8px; padding-right: 8px;' : ''}">
                        <span style="color:${negative ? 'var(--danger-text)' : 'var(--text-secondary)'}; font-weight: 600;">${escapeHtml(itemName)}${negative ? ' ⚠ negative expected' : ''}<br><span class="tabular-nums" style="font-size:0.75rem; font-weight:700;">Expected: ${qty}</span></span>
                        <input type="number" class="close-count-input" data-item="${escapeHtml(itemName)}" min="0" step="1" inputmode="numeric" placeholder="Counted" aria-label="Counted ${escapeHtml(itemName)}" style="width:110px; padding:10px; border:1px solid ${negative ? 'var(--danger-border)' : 'var(--border-color)'}; border-radius:10px; text-align:right; font-weight:800;">
                    </div>
                `;
            });
        }

        const modalContent = `
            <div style="background-color: var(--surface-color); padding: calc(16px + env(safe-area-inset-top)) 20px 16px 20px; display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); position: sticky; top: 0; z-index: 10;">
                <h3 style="margin: 0; font-size: 1.25rem; font-weight: 800; color: var(--text-primary);">Close Shift</h3>
                <button type="button" style="background: none; border: none; color: var(--danger-text); font-weight: 600; font-size: 1rem; padding: 4px 0; cursor: pointer;" onclick="closeModal('modal-close-desk')">Cancel</button>
            </div>

            <div style="flex: 1; overflow-y: auto; padding: 24px 20px; padding-bottom: calc(24px + env(safe-area-inset-bottom));">
                <p style="color: var(--text-secondary); font-size: 0.9rem; margin-bottom: 24px; line-height: 1.5;">Count the physical cash and stock in the drawer and enter the real numbers. Any difference from expected is recorded as variance. This will permanently seal your shift.</p>
                ${hasNegative ? '<p style="color: var(--danger-text); background: var(--danger-bg); border:1px solid var(--danger-border); border-radius:12px; padding:12px; font-size:0.85rem; font-weight:700; margin-bottom:16px;">⚠ Some items have negative expected stock. Count carefully — sealing will ask you to confirm.</p>' : ''}

                <div class="admin-form-card" style="margin-bottom: 24px; padding: 20px; border: 2px solid var(--success-border); background: var(--success-bg);">
                    <label style="display: block; font-size: 0.8rem; font-weight: 800; color: var(--success-text); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px;">Expected Cash in Drawer</label>
                    <div class="tabular-nums" style="font-size: 2rem; font-weight: 900; color: var(--success-text);">${fmtMoney(expectedCash)} Tk</div>
                    <div class="tabular-nums" style="font-size: 0.85rem; font-weight: 600; color: var(--success-text); margin-top: 4px;">Expected MFS: ${fmtMoney(expectedMfs)} Tk</div>
                    <label for="close-actual-cash" style="display:block; font-size:0.8rem; font-weight:800; color: var(--text-secondary); text-transform:uppercase; letter-spacing:0.5px; margin:16px 0 6px;">Physical Cash Counted (Tk) *</label>
                    <input type="number" id="close-actual-cash" min="0" step="0.01" inputmode="decimal" placeholder="Count the drawer cash" oninput="updateCloseDeskVariance()" style="width:100%; box-sizing:border-box; padding:12px; border:1px solid var(--border-color); border-radius:10px; font-weight:800; font-size:1.05rem;">
                    <label for="close-retained-float" style="display:block; font-size:0.8rem; font-weight:800; color: var(--text-secondary); text-transform:uppercase; letter-spacing:0.5px; margin:14px 0 6px;">Retained Float Left in Drawer (Tk)</label>
                    <input type="number" id="close-retained-float" min="0" step="0.01" inputmode="decimal" placeholder="0" value="0" style="width:100%; box-sizing:border-box; padding:12px; border:1px solid var(--border-color); border-radius:10px; font-weight:800;">
                    <div style="font-size:0.8rem; color: var(--text-secondary); margin-top:8px;">Manager drop = counted cash − retained float.</div>
                    <div id="close-live-variance" class="close-live-variance" role="status" aria-live="polite">Counted cash likhle variance ekhane dekhabe.</div>
                </div>

                <div style="font-size: 0.8rem; font-weight: 800; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">Count Physical Stock</div>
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

/** Approved redesign: live cash variance while counting (display only;
 *  submit still recomputes fresh expected balances). */
export function updateCloseDeskVariance() {
    const input = document.getElementById('close-actual-cash');
    const el = document.getElementById('close-live-variance');
    if (!el) return null;
    const result = computeLiveCashVariance(expectedClosingStats.cash, input ? input.value : '');
    el.innerText = formatLiveVarianceLabel(result);
    el.dataset.state = result ? result.state : 'pending';
    return result;
}

export async function submitClosingReport() {
    if (isClosingDesk) return;
    if (!AppState.currentDeskId || !AppState.currentSessionId || !AppState.currentUser) {
        showAppAlert("Error", "You are not assigned to an open desk.");
        return;
    }

    const deskId = AppState.currentDeskId;
    const sessionId = AppState.currentSessionId;
    const closeBtn = document.querySelector('#close-desk-content button[onclick*="submitClosingReport"]');

    isClosingDesk = true;
    if (typeof window.setButtonLoading === 'function') {
        window.setButtonLoading(closeBtn, true, 'Sealing Desk...');
    }

    try {
        // Recompute expected FRESH at submit: sales recorded while counting
        // must be in the expected figures the variance is measured against.
        const sessionSnap = await getDoc(doc(db, 'sessions', sessionId));
        if (!sessionSnap.exists()) {
            showAppAlert("Error", "Active desk session could not be found.");
            return;
        }
        const sessionData = sessionSnap.data();
        if (sessionData.status && sessionData.status !== 'open') {
            showAppAlert("Already Closed", "This desk session has already been sealed. Refresh the app to see the latest state.");
            return;
        }
        const closeDateStr = sessionData.dateStr || getStrictDate();
        const closeTxs = await fetchDeskTransactionsForRollover(deskId, sessionId, closeDateStr);
        const expected = computeExpectedClosing(sessionData, closeTxs);
        expectedClosingStats = expected;

        // Read the physical count. If the inputs are absent entirely
        // (programmatic/back-compat call without the modal), fall back to
        // expected; if the cash input is present it is REQUIRED.
        const cashInput = document.getElementById('close-actual-cash');
        const floatInput = document.getElementById('close-retained-float');
        const countInputs = Array.from(document.querySelectorAll('.close-count-input'));

        let actualCash;
        if (cashInput) {
            const raw = String(cashInput.value ?? '').trim();
            if (raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) {
                showAppAlert("Count Required", "Enter the physical cash you counted in the drawer before sealing.");
                cashInput.focus?.();
                return;
            }
            actualCash = roundMoney(Number(raw));
        } else {
            actualCash = expected.cash;
        }
        const retainedRaw = floatInput ? String(floatInput.value ?? '').trim() : '';
        const retainedFloat = retainedRaw === '' ? 0 : roundMoney(Math.max(0, num(retainedRaw)));
        if (retainedFloat > actualCash) {
            showAppAlert("Invalid Float", "Retained float cannot be more than the counted cash.");
            return;
        }

        const countedInv = {};
        if (countInputs.length > 0) {
            for (const input of countInputs) {
                const itemName = input.dataset?.item;
                if (!itemName) continue;
                const raw = String(input.value ?? '').trim();
                if (raw === '' || !Number.isFinite(Number(raw)) || Number(raw) < 0) {
                    showAppAlert("Count Required", `Enter the counted quantity for ${itemName} before sealing.`);
                    input.focus?.();
                    return;
                }
                countedInv[itemName] = Math.trunc(Number(raw));
            }
            // Items that appeared in expected after the modal opened (fresh
            // recompute) have no input; carry their expected value.
            Object.entries(expected.inventory).forEach(([k, v]) => {
                if (!(k in countedInv)) countedInv[k] = fmtQty(v);
            });
        } else {
            Object.entries(expected.inventory).forEach(([k, v]) => { countedInv[k] = fmtQty(v); });
        }

        const { variance, managerDrop } = computeClosingVariance({
            expectedCash: expected.cash,
            actualCash,
            retainedFloat
        });
        const itemVariance = {};
        let hasItemVariance = false;
        Object.keys({ ...expected.inventory, ...countedInv }).forEach(k => {
            const diff = fmtQty(countedInv[k]) - fmtQty(expected.inventory[k]);
            if (diff !== 0) { itemVariance[k] = diff; hasItemVariance = true; }
        });
        const negativeItems = Object.entries(expected.inventory)
            .filter(([, v]) => fmtQty(v) < 0)
            .map(([k, v]) => `${k}: ${fmtQty(v)}`);

        if ((variance !== 0 || hasItemVariance || negativeItems.length > 0) &&
            typeof window !== 'undefined' && typeof window.confirm === 'function') {
            const lines = [];
            if (variance !== 0) lines.push(`Cash variance: ${variance} Tk (counted ${actualCash}, expected ${expected.cash}).`);
            if (hasItemVariance) lines.push(`Stock variance: ${Object.entries(itemVariance).map(([k, v]) => `${k} ${v > 0 ? '+' : ''}${v}`).join(', ')}.`);
            if (negativeItems.length > 0) lines.push(`Negative expected stock: ${negativeItems.join(', ')}.`);
            if (!window.confirm(`${lines.join('\n')}\n\nSeal the desk with these counts?`)) {
                return;
            }
        }

        actualClosingStats = { cash: actualCash, mfs: expected.mfs, inventory: countedInv };
        const auditMeta = getImpersonationAuditMeta(AppState);
        const eodId = `eod_${sessionId}`;

        // ONE atomic batch, deterministic EOD id: retry after a partial
        // failure overwrites the same report instead of duplicating it.
        const batch = writeBatch(db);
        batch.set(doc(db, 'eod_reports', eodId), {
            docId: eodId,
            clientTxId: eodId,
            deskId,
            sessionId,
            dateStr: closeDateStr,
            submittedBy: AppState.userNickname || AppState.userDisplayName,
            submittedByUid: AppState.currentUser.uid,
            createdByUid: AppState.realUser?.uid || AppState.currentUser.uid,
            submittedAt: serverTimestamp(),
            expectedClosing: expected,
            actualClosing: actualClosingStats,
            variance,
            itemVariance,
            managerDrop,
            retainedFloat,
            ...(auditMeta || {})
        });
        batch.update(doc(db, 'sessions', sessionId), {
            status: 'closed', closedAt: serverTimestamp(),
            expectedClosing: expected,
            actualClosing: actualClosingStats,
            variance,
            itemVariance,
            managerDrop,
            retainedFloat
        });
        batch.set(doc(db, 'desks', deskId), {
            status: 'closed',
            currentSessionId: null,
            lastSessionId: sessionId,
            lastSessionDate: closeDateStr,
            lastClosingInventory: countedInv,
            closingSnapshotValid: true,
            retainedFloat,
            lastManagerDrop: managerDrop
        }, { merge: true });
        batch.set(doc(db, 'users', AppState.currentUser.uid), {
            assignedDeskId: null, assignedDate: null
        }, { merge: true });
        await batch.commit();
        invalidateDeskCaches();

        // Only run cleanup if the batch succeeds
        closeModal('modal-close-desk');
        showFlashMessage(variance === 0 ? "Desk Sealed! Shift complete." : `Desk Sealed with ${variance} Tk variance.`);
        AppState.currentOpeningCash = retainedFloat;

        AppState.currentDeskId = null;
        AppState.currentSessionId = null;
        AppState.currentSessionDate = '';
        AppState.viewingDeskId = null;
        const headerTitle = document.getElementById('header-title');
        if (headerTitle) headerTitle.innerText = 'Floor Map';

        if (window.fetchTransactionsForDate) window.fetchTransactionsForDate();
        if (window.switchTab) window.switchTab('floor', 'Live Floor Map');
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
