// src/features/transfers.js
import { collection, getDocs, query, where, doc, getDoc, updateDoc, serverTimestamp } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { generateReceiptNo, generateTxId, generateUuid, roundMoney, num, getStrictDate, isViewingHistoricalDate, escapeHtml } from '../utils/helpers.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { selectTodaysOpenSessions, shouldIncludeTransferDestination, resolveDrawerDisplay, isPersonalDrawerId, isAgentLessSession } from '../utils/desk-session.js';
import { showAppAlert, showFlashMessage, openModal, closeModal, setButtonLoading, refreshCustomDropdowns, markInputError, clearInputError } from '../utils/ui-helpers.js';
import { passStockFirewall, getPhysicalItems, getNormalizedTrackAs, getAvailableStock, getDrawerCash, getInventoryChange } from './inventory.js';
import { ensureFreshTodaySession } from './desk.js';
import { getImpersonationAuditMeta } from '../utils/impersonation.js';
import { ReadCache, CACHE_TTL, invalidateDeskCaches } from '../utils/read-cache.js';
import { writeGuardedTransactions, isStockGuardError } from './stock-guard-write.js';

let isSaving = false;

export const PRIVILEGED_ROLES = ['manager', 'center_manager', 'admin', 'owner'];
export const MAX_CASH_AMOUNT = 999999;
export const MAX_TRANSFER_QTY = 10000;

export function isPrivilegedRole(role = AppState.currentUserRole) {
    return PRIVILEGED_ROLES.includes(role);
}

/**
 * Pre-upgrade role rule, restored per owner decision 2026-12-16:
 * anyone with an open desk session can do cash actions (floor agents
 * included); admin always can; a floor manager (observer, no desk)
 * needs the explicit canPerformCashActions permission.
 */
export function canUserPerformCashActions() {
    if (AppState.currentSessionId) return true;
    if (AppState.currentUserRole === 'admin') return true;
    if (AppState.currentUserRole === 'manager' && AppState.canPerformCashActions) return true;
    return false;
}

function realUid() {
    return AppState.realUser?.uid || AppState.currentUser?.uid || '';
}

/**
 * Stamp a new transaction with the deterministic-id convention:
 * clientTxId = UUID, doc id = tx_<clientTxId>, both stored on the doc so a
 * retry/queue replay setDoc()s the same document instead of duplicating
 * money (audit P1-6). createdByUid is the REAL uid (impersonation-safe).
 */
function stampTx(tx) {
    const clientTxId = generateUuid();
    const auditMeta = getImpersonationAuditMeta(AppState);
    return {
        ...tx,
        clientTxId,
        docId: `tx_${clientTxId}`,
        createdByUid: realUid(),
        ...(auditMeta || {})
    };
}

async function writeTx(tx) {
    const stamped = stampTx(tx);
    // Guarded atomic write (P0-4): stock/cash floors enforced against the
    // session guard inside the same Firestore transaction.
    await writeGuardedTransactions([stamped]);
    return stamped;
}

function parseQty(el) {
    const qty = Math.trunc(num(el?.value, NaN));
    if (!Number.isFinite(qty) || qty < 1 || qty > MAX_TRANSFER_QTY) return null;
    return qty;
}

export function openManagerCashModal() {
    if (AppState.currentUserRole === 'manager' && !AppState.canPerformCashActions) {
        showAppAlert("Access Denied", "You do not have cash action permissions. Contact a Center Admin.");
        return;
    }
    if (!canUserPerformCashActions()) {
        showAppAlert("Error", "Desk not open.");
        return;
    }
    document.getElementById('mgr-cash-amount').value = '';
    
    const notesInput = document.getElementById('mgr-cash-notes');
    if (notesInput) notesInput.value = '';
    const notesWrapper = document.getElementById('mgr-cash-notes-wrapper');
    if (notesWrapper) notesWrapper.style.display = 'block';
    
    const handsetModelInput = document.getElementById('mgr-cash-handset-model');
    if (handsetModelInput) handsetModelInput.value = '';
    
    const handsetWrapper = document.getElementById('handset-model-wrapper');
    if (handsetWrapper) handsetWrapper.style.display = 'none';
    
    // Reset payment fields
    const paySelect = document.getElementById('mgr-cash-payment');
    if (paySelect) paySelect.value = '';
    const payWrapper = document.getElementById('mgr-cash-payment-wrapper');
    if (payWrapper) payWrapper.style.display = 'none';
    const splitFields = document.getElementById('mgr-cash-split-fields');
    if (splitFields) splitFields.style.display = 'none';
    document.getElementById('mgr-cash-split-cash').value = '';
    document.getElementById('mgr-cash-split-mfs').value = '';
    
    const actionSelect = document.getElementById('mgr-cash-action');
    clearInputError(document.getElementById('mgr-cash-amount'));
    clearInputError(actionSelect);
    clearInputError(paySelect);
    clearInputError(document.getElementById('mgr-cash-split-cash'));
    clearInputError(document.getElementById('mgr-cash-split-mfs'));
    clearInputError(handsetModelInput);
    if (actionSelect) {
        actionSelect.value = '';
        // Attach change listener if not already done
        if (!actionSelect.dataset.listenerBound) {
            actionSelect.addEventListener('change', (e) => {
                clearInputError(actionSelect);
                const wrapper = document.getElementById('handset-model-wrapper');
                const pWrapper = document.getElementById('mgr-cash-payment-wrapper');
                const nWrapper = document.getElementById('mgr-cash-notes-wrapper');
                if (wrapper) {
                    wrapper.style.display = e.target.value === 'handset_cash' ? 'block' : 'none';
                }
                if (pWrapper) {
                    pWrapper.style.display = e.target.value === 'handset_cash' ? 'block' : 'none';
                    if (e.target.value !== 'handset_cash') {
                        document.getElementById('mgr-cash-split-fields').style.display = 'none';
                    }
                }
                if (nWrapper) {
                    nWrapper.style.display = e.target.value === 'handset_cash' ? 'none' : 'block';
                }
            });
            actionSelect.dataset.listenerBound = 'true';
        }
    }
    
    refreshCustomDropdowns(actionSelect);
    refreshCustomDropdowns(paySelect);
    openModal('modal-manager-cash');
    setTimeout(() => {
        const amtInput = document.getElementById('mgr-cash-amount');
        if (amtInput) { amtInput.focus(); }
    }, 100);
}

export async function saveManagerCash() {
    if (AppState.currentUserRole === 'manager' && !AppState.canPerformCashActions) {
        showAppAlert("Access Denied", "You do not have cash action permissions. Contact a Center Admin.");
        return;
    }
    if (!canUserPerformCashActions()) {
        showAppAlert("Error", "Desk not open.");
        return;
    }
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot record cash actions while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!AppState.currentUser) {
        showAppAlert("Session Expired", "Please sign in again before recording cash actions.");
        return;
    }
    if (isSaving) return;
    isSaving = true;
    const saveBtn = document.querySelector('#modal-manager-cash .btn-primary-full');

    try {
        if (AppState.currentDeskId) {
            await ensureFreshTodaySession({ silent: true });
        }
        const amtInput = document.getElementById('mgr-cash-amount');
        clearInputError(amtInput);
        const rawAmount = Number(amtInput?.value);
        if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > MAX_CASH_AMOUNT) {
            markInputError(amtInput);
            showAppAlert("Invalid Input", `Enter a valid amount up to ${MAX_CASH_AMOUNT} Tk.`);
            return;
        }
        const amount = roundMoney(rawAmount);

        const actionEl = document.getElementById('mgr-cash-action');
        clearInputError(actionEl);
        let action = actionEl ? actionEl.value : '';
        const allowedActions = ['drop_manager', 'expense', 'receive_float', 'handset_cash'];
        if (!action || !allowedActions.includes(action)) {
            markInputError(actionEl);
            showAppAlert("Invalid Selection", "Please select an action.");
            return;
        }
        let finalCash = 0;
        let finalMfs = 0;
        let method = 'Cash';
        let txName = 'Cash Adjustment';
        let paymentLabel = '';

        if (action === 'drop_manager') {
            txName = 'Manager Drop';
            paymentLabel = 'Dropped to Manager';
            finalCash = -amount;
        } else if (action === 'expense') {
            txName = 'Expense / Donation';
            paymentLabel = 'Cash Out';
            finalCash = -amount;
        } else if (action === 'receive_float') {
            txName = 'Manager Float';
            paymentLabel = 'Cash In (Float)';
            finalCash = amount;
        } else if (action === 'handset_cash') {
            txName = 'Handset Cash';
            const payEl = document.getElementById('mgr-cash-payment');
            clearInputError(payEl);
            method = payEl ? payEl.value : '';
            if (!method || !['Cash', 'MFS', 'Split'].includes(method)) {
                markInputError(payEl);
                showAppAlert("Invalid Selection", "Please select a payment method.");
                return;
            }

            if (method === 'Split') {
                const splitCashEl = document.getElementById('mgr-cash-split-cash');
                const splitMfsEl = document.getElementById('mgr-cash-split-mfs');
                clearInputError(splitCashEl);
                clearInputError(splitMfsEl);
                const rawCashStr = String(splitCashEl?.value ?? '').trim();
                const rawMfsStr = String(splitMfsEl?.value ?? '').trim();
                let cashVal = rawCashStr === '' ? 0 : Number(rawCashStr);
                let mfsVal = rawMfsStr === '' ? 0 : Number(rawMfsStr);
                if (!Number.isFinite(cashVal) || !Number.isFinite(mfsVal) || cashVal < 0 || mfsVal < 0) {
                    markInputError(!Number.isFinite(cashVal) || cashVal < 0 ? splitCashEl : splitMfsEl);
                    showAppAlert("Invalid Split", "Cash and MFS portions must be valid non-negative amounts.");
                    return;
                }
                // Exact split: rounded parts must sum to the rounded total.
                finalCash = roundMoney(cashVal);
                finalMfs = roundMoney(mfsVal);
                if (roundMoney(finalCash + finalMfs) !== amount) {
                    markInputError(splitCashEl);
                    markInputError(splitMfsEl);
                    showAppAlert("Invalid Split", "Cash and MFS amounts must sum up exactly to the total amount.");
                    return;
                }
                paymentLabel = 'Split';
            } else if (method === 'MFS') {
                finalMfs = amount;
                paymentLabel = 'MFS';
            } else {
                finalCash = amount;
                paymentLabel = 'Cash';
            }
        }

        let notes = '';
        if (action !== 'handset_cash') {
            notes = document.getElementById('mgr-cash-notes') ? document.getElementById('mgr-cash-notes').value.trim() : '';
        }
        let handsetModel = '';
        if (action === 'handset_cash') {
            const modelInput = document.getElementById('mgr-cash-handset-model');
            clearInputError(modelInput);
            if (modelInput) handsetModel = modelInput.value.trim();
            if (!handsetModel) {
                markInputError(modelInput);
                showAppAlert("Missing Input", "Please enter the handset model.");
                return;
            }
        }

        // Drawer-cash floor (P0-4): a drop/expense larger than the cash
        // actually in the drawer needs a recorded manager override reason.
        let overrideReason = '';
        if ((action === 'drop_manager' || action === 'expense') && AppState.currentSessionId) {
            const drawerCash = roundMoney(num(getDrawerCash()));
            if (amount > drawerCash) {
                const reason = (typeof window !== 'undefined' && typeof window.prompt === 'function')
                    ? window.prompt(`This ${txName} (${amount} Tk) is more than the drawer cash (${drawerCash} Tk). Enter the manager override reason to continue:`)
                    : null;
                if (!reason || !String(reason).trim()) {
                    showAppAlert("Insufficient Drawer Cash", `Drawer cash is ${drawerCash} Tk. A ${txName} of ${amount} Tk needs a manager override reason.`);
                    return;
                }
                overrideReason = String(reason).trim();
            }
        }

        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'adjustment', name: txName, trackAs: 'Physical Cash', amount: amount, qty: 1,
            payment: paymentLabel, cashAmt: roundMoney(finalCash), mfsAmt: roundMoney(finalMfs), isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(),
            deskId: AppState.currentDeskId || null,
            sessionId: AppState.currentSessionId || null,
            agentId: AppState.currentUser.uid,
            agentName: AppState.userNickname || AppState.userDisplayName || 'Floor Manager',
            timestamp: serverTimestamp()
        };

        if (notes) tx.notes = notes;
        if (handsetModel) tx.handsetModel = handsetModel;
        if (overrideReason) tx.overrideReason = overrideReason;

        setButtonLoading(saveBtn, true, 'Saving Action...');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-manager-cash');
        showFlashMessage(navigator.onLine ? `${txName} Logged!` : "Offline: Action queued");
    } catch(e) {
        showAppAlert("Save Failed", isStockGuardError(e)
            ? `Insufficient drawer balance: ${e.message} Nothing was saved. Enter a manager override reason if this must go through.`
            : "Could not complete cash action. Please try again.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(saveBtn, false);
    }
}

export function openMainStockModal() {
    if(!AppState.currentSessionId) { showAppAlert("Error", "Desk not open."); return; }
    const qtyInput = document.getElementById('main-stock-qty');
    let selectEl = document.getElementById('main-stock-item');
    clearInputError(qtyInput);
    clearInputError(selectEl);
    qtyInput.value = '';
    selectEl.innerHTML = '<option value="" disabled selected>Select a product...</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        selectEl.appendChild(opt);
    });
    refreshCustomDropdowns(selectEl);
    openModal('modal-main-stock');
    setTimeout(() => {
        if (qtyInput) { qtyInput.focus(); }
    }, 150);
}

export async function saveMainStock() {
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot add main stock while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Error", "Desk not open.");
        return;
    }
    if (isSaving) return;
    isSaving = true;
    const submitBtn = document.querySelector('#modal-main-stock .btn-primary-full');

    try {
        if (AppState.currentDeskId) {
            await ensureFreshTodaySession({ silent: true });
        }

        const qtyEl = document.getElementById('main-stock-qty');
        const itemEl = document.getElementById('main-stock-item');
        clearInputError(qtyEl);
        clearInputError(itemEl);
        const qty = parseQty(qtyEl);
        if (qty === null) {
            markInputError(qtyEl);
            showAppAlert("Invalid Input", `Enter a valid quantity (1-${MAX_TRANSFER_QTY}).`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Please select a product.");
            return;
        }

        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty,
            payment: 'Received from Main Stock', cashAmt: 0, mfsAmt: 0, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(), deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
            timestamp: serverTimestamp()
        };

        setButtonLoading(submitBtn, true, 'Adding to Drawer...');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-main-stock');
        showFlashMessage(navigator.onLine ? `+${qty}x ${itemName} Added!` : "Offline: Stock queued");
    } catch(e) {
        showAppAlert("Save Failed", "Could not add stock from main inventory.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(submitBtn, false);
    }
}

export function openReturnStockModal() {
    if(!AppState.currentSessionId) { showAppAlert("Error", "Desk not open."); return; }
    const qtyInput = document.getElementById('return-stock-qty');
    let selectEl = document.getElementById('return-stock-item');
    clearInputError(qtyInput);
    clearInputError(selectEl);
    qtyInput.value = '';
    selectEl.innerHTML = '<option value="" disabled selected>Select a product...</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        selectEl.appendChild(opt);
    });
    refreshCustomDropdowns(selectEl);
    openModal('modal-return-stock');
    setTimeout(() => {
        if (qtyInput) { qtyInput.focus(); }
    }, 150);
}

export async function saveReturnStock() {
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot return stock while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Error", "Desk not open.");
        return;
    }
    if (isSaving) return;
    isSaving = true;
    const submitReturnBtn = document.querySelector('#modal-return-stock .btn-primary-full');

    try {
        if (AppState.currentDeskId) {
            await ensureFreshTodaySession({ silent: true });
        }

        const qtyEl = document.getElementById('return-stock-qty');
        const itemEl = document.getElementById('return-stock-item');
        clearInputError(qtyEl);
        clearInputError(itemEl);
        const qty = parseQty(qtyEl);
        if (qty === null) {
            markInputError(qtyEl);
            showAppAlert("Invalid Input", `Enter a valid quantity (1-${MAX_TRANSFER_QTY}).`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Please select a product.");
            return;
        }

        if (!passStockFirewall(itemName, qty)) {
            return;
        }

        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty,
            payment: 'Returned to Main Stock', cashAmt: 0, mfsAmt: 0, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(), deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
            timestamp: serverTimestamp()
        };

        setButtonLoading(submitReturnBtn, true, 'Returning Stock...');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-return-stock');
        showFlashMessage(navigator.onLine ? `-${qty}x ${itemName} Returned!` : "Offline: Return queued");
    } catch(e) {
        showAppAlert("Save Failed", isStockGuardError(e)
            ? `Insufficient stock: ${e.message} Nothing was returned.`
            : "Could not return stock to main inventory.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(submitReturnBtn, false);
    }
}

let cachedDeskStocks = {};

export function shouldIncludeTransferTarget({ deskData, sessionId = null, currentDeskId, currentSessionId = null, isAgentLess = false, hasSalesActivity = false, totalStockQty = 0, liveCash = 0, txCount = null }) {
    // Every real agent's desk open today is a destination — no
    // activity filter. An agent who just opened a desk has no sales,
    // stock or cash yet, and the transfer is how they receive stock.
    // Only an empty agent-less ghost (no user account behind it, e.g.
    // "Rangpur") is excluded: nobody is there to receive anything.
    return shouldIncludeTransferDestination({
        session: deskData,
        sessionId,
        currentDeskId,
        currentSessionId,
        isAgentLess,
        hasSalesActivity,
        totalStockQty,
        liveCash,
        txCount
    });
}

export async function openDeskTransfer() {
    if(!AppState.currentSessionId) { showAppAlert("Error", "Desk not open."); return; }
    const qtyInput = document.getElementById('desk-transfer-qty');
    let itemSelect = document.getElementById('desk-transfer-item');
    let targetSelect = document.getElementById('desk-transfer-target');
    clearInputError(qtyInput);
    clearInputError(itemSelect);
    clearInputError(targetSelect);
    qtyInput.value = '';
    
    itemSelect.innerHTML = '<option value="" disabled selected>Select a product...</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        itemSelect.appendChild(opt);
    });

    targetSelect.innerHTML = '<option value="">Loading active desks...</option>';

    if (!itemSelect.dataset.listenerBound) {
        itemSelect.addEventListener('change', updateTransferSuggestion);
        targetSelect.addEventListener('change', updateTransferSuggestion);
        itemSelect.dataset.listenerBound = 'true';
    }

    refreshCustomDropdowns(itemSelect);
    refreshCustomDropdowns(targetSelect);
    openModal('modal-desk-transfer');
    setTimeout(() => {
        const qtyInput = document.getElementById('desk-transfer-qty');
        if (qtyInput) { qtyInput.focus(); }
    }, 150);

    cachedDeskStocks = {};

    try {
        const todayStr = getStrictDate();
        // Force a fresh fetch: the 45s open_sessions cache could hide a
        // desk an agent opened seconds ago from the destination list.
        const openSessionsList = await ReadCache.getOrFetch(`open_sessions:${todayStr}`, CACHE_TTL.OPEN_SESSIONS_MS, async () => {
            const snap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
            return snap.docs.map(d => ({ id: d.id, data: d.data() }));
        }, { forceRefresh: true });
        const destinationOptions = [];
        
        // Same selection as the Floor map: filter to today FIRST, then
        // dedupe by deskId keeping the newest. Deduping first let a stale
        // previous-day session shadow today's and hide the drawer here.
        const uniqueDesks = selectTodaysOpenSessions(openSessionsList, todayStr);

        for (const docSnap of uniqueDesks) {
            let deskData = docSnap.data;
            let sid = docSnap.id;

            const sessionTxs = AppState.transactions.filter(tx => txBelongsToDeskOnDate(tx, {
                deskId: deskData.deskId,
                sessionId: sid,
                dateStr: todayStr
            }));
            let grossInv = {};
            let liveInv = {};
            let liveCash = roundMoney(num(deskData.openingBalances?.cash));
            Object.entries(deskData.openingBalances?.inventory || {}).forEach(([k, v]) => {
                const nk = getNormalizedTrackAs(k);
                grossInv[nk] = (grossInv[nk] || 0) + Math.trunc(num(v));
                liveInv[nk] = (liveInv[nk] || 0) + Math.trunc(num(v));
            });

            let hasSalesActivity = false;
            sessionTxs.forEach(tx => {
                const normTrackAs = getNormalizedTrackAs(tx.trackAs);
                if (tx.type === 'transfer_in') {
                    grossInv[normTrackAs] = (grossInv[normTrackAs] || 0) + Math.abs(Math.trunc(num(tx.qty)));
                } else if (tx.type === 'transfer_out') {
                    grossInv[normTrackAs] = (grossInv[normTrackAs] || 0) - Math.abs(Math.trunc(num(tx.qty)));
                }
                const safeCashAmt = (tx.cashAmt !== undefined && tx.cashAmt !== null) ? num(tx.cashAmt) : (tx.payment === 'Cash' ? num(tx.amount) : 0);
                liveCash = roundMoney(liveCash + safeCashAmt);
                const change = getInventoryChange(tx);
                if (change !== 0) liveInv[normTrackAs] = (liveInv[normTrackAs] || 0) + change;
                if (tx.type === 'Item' || tx.type === 'ERS' || tx.type === 'sale') hasSalesActivity = true;
            });
            const totalStockQty = Object.values(liveInv).reduce((sum, qty) => sum + Math.max(0, Math.trunc(num(qty))), 0);

            // Cache Gross Inventory (Opening + Main Stock) for pure math suggestions
            cachedDeskStocks[deskData.deskId] = grossInv;

            // Same name resolution as Floor: nickname first, even over
            // a generic/stale deskName like "Personal Drawer". The user
            // lookup also decides agent-less ghosts ("Rangpur").
            let userData = undefined;
            let deskInfo = null;
            try {
                const ownerUid = isPersonalDrawerId(deskData.deskId)
                    ? deskData.deskId.slice('personal_'.length)
                    : (deskData.openedByUid || null);
                if (ownerUid) {
                    userData = await ReadCache.getOrFetch(`user_doc:${ownerUid}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                        const uSnap = await getDoc(doc(db, 'users', ownerUid));
                        return uSnap.exists() ? uSnap.data() : null;
                    });
                }
                if (!isPersonalDrawerId(deskData.deskId)) {
                    deskInfo = await ReadCache.getOrFetch(`desk_doc:${deskData.deskId}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                        const dSnap = await getDoc(doc(db, 'desks', deskData.deskId));
                        return dSnap.exists() ? dSnap.data() : null;
                    });
                }
            } catch (e) { userData = undefined; console.error(e); }

            const isAgentLess = isAgentLessSession({ session: deskData, userData });
            if (shouldIncludeTransferTarget({ deskData, sessionId: sid, currentDeskId: AppState.currentDeskId, currentSessionId: AppState.currentSessionId, isAgentLess, hasSalesActivity, totalStockQty, liveCash, txCount: sessionTxs.length })) {
                const resolvedName = resolveDrawerDisplay({ session: deskData, userData: userData || null, deskDocData: deskInfo, isAgentLess });
                const displayName = resolvedName.displayDeskName;
                const agentName = resolvedName.agentName;

                // Heal the session doc when the resolved name differs.
                const healFields = {};
                if (resolvedName.isPersonalDrawer && agentName !== 'Agent' && agentName !== 'None') {
                    if (deskData.deskName !== displayName) healFields.deskName = displayName;
                    if (deskData.openedBy !== agentName) healFields.openedBy = agentName;
                } else if (!resolvedName.isPersonalDrawer && deskInfo?.name && deskData.deskName !== displayName) {
                    healFields.deskName = displayName;
                }
                if (Object.keys(healFields).length > 0) {
                    Object.assign(deskData, healFields);
                    updateDoc(doc(db, 'sessions', sid), healFields).catch(() => {});
                }

                // Shared desks show the agent sitting there too, so the
                // sender can find a floor agent by name, not just desk name.
                const optionLabel = (!resolvedName.isPersonalDrawer && agentName && agentName !== 'Agent' && agentName !== 'None')
                    ? `${displayName} — ${agentName}`
                    : displayName;
                destinationOptions.push({
                    label: optionLabel,
                    html: `<option value="${escapeHtml(deskData.deskId)}|${escapeHtml(docSnap.id)}|${escapeHtml(deskData.openedByUid || '')}|${escapeHtml((agentName || '').replace(/\|/g, ''))}">${escapeHtml(optionLabel)}</option>`
                });
            }
        }
        
        destinationOptions.sort((a, b) => a.label.localeCompare(b.label));
        const optionsHTML = destinationOptions.map(o => o.html).join('');
        targetSelect.innerHTML = (optionsHTML ? '<option value="" disabled selected>Select an agent drawer...</option>' + optionsHTML : '<option value="">No other desks open</option>');
        refreshCustomDropdowns(targetSelect);
    } catch(e) {
        targetSelect.innerHTML = '<option value="">Offline: Cannot fetch desks</option>';
        refreshCustomDropdowns(targetSelect);
    }
}
export async function executeDeskTransfer() {
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot transfer stock while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!navigator.onLine) {
        showAppAlert("Connection Required", "Desk-to-desk transfers require an active internet connection so the receiving desk gets the stock immediately. Please connect and try again.");
        return;
    }
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Error", "Desk not open.");
        return;
    }

    if (isSaving) return;
    isSaving = true;
    const deskTransferBtn = document.getElementById('desk-transfer-btn');

    try {
        if (AppState.currentDeskId) {
            await ensureFreshTodaySession({ silent: true });
        }

        const qtyEl = document.getElementById('desk-transfer-qty');
        const itemEl = document.getElementById('desk-transfer-item');
        const targetSelect = document.getElementById('desk-transfer-target');
        clearInputError(qtyEl);
        clearInputError(itemEl);
        clearInputError(targetSelect);
        const qty = parseQty(qtyEl);
        if (qty === null) {
            markInputError(qtyEl);
            showAppAlert("Invalid Input", `Enter a valid quantity (1-${MAX_TRANSFER_QTY}).`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Please select a product.");
            return;
        }

        let targetVal = targetSelect ? targetSelect.value : '';
        if (!targetVal) {
            markInputError(targetSelect);
            showAppAlert("Error", "Please select a desk.");
            return;
        }

        let [targetDeskId, targetSessionId, targetAgentId, targetAgentName] = targetVal.split('|');
        if (!targetDeskId || !targetSessionId || targetDeskId === AppState.currentDeskId) {
            markInputError(targetSelect);
            showAppAlert("Error", "Selected desk is invalid or no longer active.");
            return;
        }
        const selectedOption = (targetSelect.options && targetSelect.selectedIndex >= 0) ? targetSelect.options[targetSelect.selectedIndex] : null;
        let targetDeskName = selectedOption?.text || targetAgentName || targetDeskId;
        let timeStr = new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'});
        let dateStr = getStrictDate();

        if (!passStockFirewall(itemName, qty)) {
            return;
        }

        // Revalidate the target session FRESH (the dropdown list can be up
        // to 45s stale): it must still exist, be open, be today's, and
        // belong to the selected desk (audit P1-13).
        const targetSnap = await getDoc(doc(db, 'sessions', targetSessionId));
        const targetData = targetSnap.exists() ? targetSnap.data() : null;
        if (!targetData || targetData.status !== 'open' || targetData.dateStr !== dateStr || targetData.deskId !== targetDeskId) {
            invalidateDeskCaches();
            showAppAlert("Desk No Longer Open", "The receiving desk session is closed or changed. Reopen the transfer list and pick an active desk.");
            return;
        }
        if (!targetAgentId && targetData.openedByUid && targetData.openedByUid !== 'system') {
            targetAgentId = targetData.openedByUid;
        }
        // Receiver attribution: the TARGET agent's name, not the sender's.
        let receiverName = targetAgentName || targetData.openedBy || '';
        if ((!receiverName || receiverName === 'System') && targetAgentId) {
            try {
                const uSnap = await getDoc(doc(db, 'users', targetAgentId));
                if (uSnap.exists()) {
                    const u = uSnap.data();
                    receiverName = u.nickname || (u.displayName ? u.displayName.split(' ')[0] : '');
                }
            } catch (_) {}
        }
        if (!receiverName || receiverName === 'System') receiverName = targetDeskName;

        const transferGroupId = generateUuid();
        const senderName = AppState.userNickname || AppState.userDisplayName || 'Agent';
        const senderTx = stampTx({ id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Sent to ${targetDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: senderName, sentByUid: realUid(), sentByName: senderName, transferGroupId: transferGroupId, timestamp: serverTimestamp() });
        const receiverTx = stampTx({ id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Received from ${AppState.currentDeskName || senderName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: targetDeskId, sessionId: targetSessionId, agentId: targetAgentId || AppState.currentUser.uid, agentName: receiverName, sentByUid: realUid(), sentByName: senderName, isRemoteTransfer: true, transferGroupId: transferGroupId, timestamp: serverTimestamp() });

        setButtonLoading(deskTransferBtn, true, 'Sending to Desk...');
        await writeGuardedTransactions([senderTx, receiverTx]);
        invalidateDeskCaches();
        closeModal('modal-desk-transfer');
        showFlashMessage(`Sent ${qty}x ${itemName} to ${targetDeskName}!`);
    } catch(e) {
        showAppAlert("Transfer Failed", isStockGuardError(e)
            ? `Insufficient stock: ${e.message} No items were transferred.`
            : "Could not securely move the stock. No items were transferred.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(deskTransferBtn, false);
    }
}

let targetTransferDeskId = null; 
let targetTransferSessionId = null;
let targetTransferDeskName = ''; 

export function openTransferModal(targetDesk, targetSession, targetName) {
    targetTransferDeskId = targetDesk;
    targetTransferSessionId = targetSession;
    targetTransferDeskName = targetDesk.startsWith('personal_') ? (targetName || "Personal Drawer") : targetDesk.replace('_', ' ').toUpperCase();
    
    document.getElementById('transfer-target-name').innerText = targetTransferDeskName;
    const transferQtyEl = document.getElementById('transfer-qty');
    let selectEl = document.getElementById('transfer-item-select');
    clearInputError(transferQtyEl);
    clearInputError(selectEl);
    transferQtyEl.value = '';
    selectEl.innerHTML = '<option value="" disabled selected>Select a product...</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        selectEl.appendChild(opt);
    });
    refreshCustomDropdowns(selectEl);
    openModal('modal-transfer');
}

export function executeTransfer() {
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot force-transfer stock while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!AppState.currentUser) {
        showAppAlert("Session Expired", "Please sign in again.");
        return;
    }
    if (!targetTransferDeskId || !targetTransferSessionId) {
        showAppAlert("Error", "No target desk selected.");
        return;
    }
    const qtyEl = document.getElementById('transfer-qty');
    const selectEl = document.getElementById('transfer-item-select');
    clearInputError(qtyEl);
    clearInputError(selectEl);
    const qty = parseQty(qtyEl);
    if (qty === null) { markInputError(qtyEl); showAppAlert("Invalid Input", `Enter a valid quantity (1-${MAX_TRANSFER_QTY}).`); return; }
    let itemName = selectEl ? selectEl.value : '';
    if (!itemName) {
        markInputError(selectEl);
        showAppAlert("Invalid Selection", "Please select a product.");
        return;
    }

    // A recorded reason is mandatory; it is also the stock-firewall
    // override justification when the sender drawer is short.
    const reason = (typeof window !== 'undefined' && typeof window.prompt === 'function')
        ? window.prompt(`Reason for force-transferring ${qty}x ${itemName} to ${targetTransferDeskName} (required):`)
        : null;
    if (!reason || !String(reason).trim()) {
        showAppAlert("Reason Required", "Force transfer needs a recorded reason. Nothing was transferred.");
        return;
    }
    const overrideReason = String(reason).trim();
    const available = getAvailableStock(itemName);
    const stockOverride = Number.isFinite(available) && available < qty;

    let timeStr = new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'});
    let dateStr = getStrictDate();
    const senderName = AppState.userNickname || AppState.userDisplayName || 'Manager';
    const senderDeskName = AppState.currentDeskName || senderName;
    const transferGroupId = generateUuid();
    // Receiver agent: personal drawer uid when known, else the sender.
    const targetUid = targetTransferDeskId.startsWith('personal_')
        ? targetTransferDeskId.slice('personal_'.length)
        : '';
    const receiverAgentId = targetUid || AppState.currentUser.uid;
    const receiverAgentName = targetUid ? targetTransferDeskName : senderName;

    const senderTx = stampTx({ id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Sent to ${targetTransferDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: AppState.currentDeskId || null, sessionId: AppState.currentSessionId || null, agentId: AppState.currentUser.uid, agentName: senderName, sentByUid: realUid(), sentByName: senderName, forceTransfer: true, stockOverride, overrideReason, transferGroupId: transferGroupId, timestamp: serverTimestamp() });
    const receiverTx = stampTx({ id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Received from ${senderDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: targetTransferDeskId, sessionId: targetTransferSessionId, agentId: receiverAgentId, agentName: receiverAgentName, sentByUid: realUid(), sentByName: senderName, isRemoteTransfer: true, forceTransfer: true, stockOverride, overrideReason, transferGroupId: transferGroupId, timestamp: serverTimestamp() });

    showAppAlert("Confirm Force Transfer", `You are about to force-transfer ${qty}x ${itemName} to ${targetTransferDeskName}. Reason: ${overrideReason}. Proceed?`, true, async () => {
        if (isSaving) return;
        isSaving = true;
        const confirmBtn = document.getElementById('app-alert-confirm');
        setButtonLoading(confirmBtn, true, 'Transferring...');
        try {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                showAppAlert("Offline", "Force transfer needs a connection so the target desk can be verified. Nothing was transferred.");
                return;
            }
            // Revalidate target session is still open today (review H7).
            const targetSnap = await getDoc(doc(db, 'sessions', targetTransferSessionId));
            if (!targetSnap.exists() || targetSnap.data().status !== 'open' || targetSnap.data().dateStr !== dateStr) {
                showAppAlert("Target Desk Not Open", "The target desk session is not open today. Nothing was transferred.");
                return;
            }
            await writeGuardedTransactions([senderTx, receiverTx], { allowNegativeStock: true });
            invalidateDeskCaches();
            closeModal('modal-transfer');
            showFlashMessage(navigator.onLine ? `Sent to ${targetTransferDeskName}!` : "Offline: Queued for sync.");
        } catch(e) {
            showAppAlert("Transfer Failed", "Could not complete admin transfer.");
            console.error(e);
        } finally {
            isSaving = false;
            setButtonLoading(confirmBtn, false);
        }
    }, "Force Transfer");
}

export function toggleMgrCashPaymentFields() {
    const payVal = document.getElementById('mgr-cash-payment').value;
    const splitFields = document.getElementById('mgr-cash-split-fields');
    if (splitFields) {
        splitFields.style.display = payVal === 'Split' ? 'flex' : 'none';
    }
    if (payVal === 'Split') {
        const totalAmt = roundMoney(num(document.getElementById('mgr-cash-amount').value));
        document.getElementById('mgr-cash-split-cash').value = totalAmt;
        document.getElementById('mgr-cash-split-mfs').value = 0;
    }
}

export function validateMgrCashSplit() {
    const totalAmt = roundMoney(num(document.getElementById('mgr-cash-amount').value));
    let cashAmt = roundMoney(num(document.getElementById('mgr-cash-split-cash').value));
    let mfsAmt = roundMoney(num(document.getElementById('mgr-cash-split-mfs').value));

    const activeEl = document.activeElement;
    if (activeEl && activeEl.id === 'mgr-cash-split-cash') {
        mfsAmt = roundMoney(Math.max(0, totalAmt - cashAmt));
        document.getElementById('mgr-cash-split-mfs').value = mfsAmt;
    } else if (activeEl && activeEl.id === 'mgr-cash-split-mfs') {
        cashAmt = roundMoney(Math.max(0, totalAmt - mfsAmt));
        document.getElementById('mgr-cash-split-cash').value = cashAmt;
    }
}

export function updateTransferSuggestion() {
    let itemSelect = document.getElementById('desk-transfer-item');
    let targetSelect = document.getElementById('desk-transfer-target');
    let qtyInput = document.getElementById('desk-transfer-qty');
    
    if (!itemSelect || !targetSelect || !qtyInput) return;
    
    let itemName = itemSelect.value;
    let targetVal = targetSelect.value;
    
    if (!itemName || !targetVal) {
        qtyInput.placeholder = "0";
        return;
    }
    
    let parts = targetVal.split('|');
    let targetDeskId = parts[0];
    
    let totalAgents = Math.max(1, Math.trunc(num(AppState.globalTransferAgentsCount, 6)) || 6);
    let totalSystemStock = 0;
    
    for (const [deskId, inventory] of Object.entries(cachedDeskStocks)) {
        totalSystemStock += Math.max(0, Math.trunc(num(inventory[itemName])));
    }
    
    let targetCurrentStock = Math.max(0, Math.trunc(num(cachedDeskStocks[targetDeskId]?.[itemName])));
    
    let targetPerAgent = Math.floor(totalSystemStock / totalAgents);
    let availableStock = getAvailableStock(itemName);
    let maxSendable = Number.isFinite(availableStock) ? Math.max(0, availableStock) : Infinity;
    let suggestion = Math.min(maxSendable, Math.max(0, targetPerAgent - targetCurrentStock));
    
    if (qtyInput.value === '' && suggestion > 0) {
        qtyInput.value = suggestion;
    }
    qtyInput.placeholder = 'Suggested: ' + suggestion;
}
