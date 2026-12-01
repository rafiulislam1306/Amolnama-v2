// src/features/transfers.js
import { collection, addDoc, getDocs, query, where, doc, getDoc, serverTimestamp, writeBatch } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { generateReceiptNo, generateTxId, getStrictDate, isViewingHistoricalDate, escapeHtml } from '../utils/helpers.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { showAppAlert, showFlashMessage, openModal, closeModal, setButtonLoading, refreshCustomDropdowns, markInputError, clearInputError } from '../utils/ui-helpers.js';
import { passStockFirewall, getPhysicalItems, getInventoryChange, getNormalizedTrackAs, getAvailableStock } from './inventory.js';
import { ensureFreshTodaySession } from './desk.js';
import { getImpersonationAuditMeta } from '../utils/impersonation.js';
import { ReadCache, CACHE_TTL } from '../utils/read-cache.js';

let isSaving = false;

export function canUserPerformCashActions() {
    if (AppState.currentSessionId) return true;
    if (AppState.currentUserRole === 'admin') return true;
    if (AppState.currentUserRole === 'manager' && AppState.canPerformCashActions) return true;
    return false;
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
        const rawAmount = parseFloat(amtInput?.value);
        if (!Number.isFinite(rawAmount) || rawAmount <= 0) { 
            markInputError(amtInput);
            showAppAlert("Invalid Input", "Enter a valid amount."); 
            return; 
        }
        const amount = Math.round(rawAmount * 100) / 100;
        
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
                if (Math.abs((cashVal + mfsVal) - amount) > 0.01) {
                    markInputError(splitCashEl);
                    markInputError(splitMfsEl);
                    showAppAlert("Invalid Split", "Cash and MFS amounts must sum up to the total amount.");
                    return;
                }
                finalCash = Math.round(cashVal * 100) / 100;
                finalMfs = Math.round(mfsVal * 100) / 100;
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

        const auditMeta = getImpersonationAuditMeta(AppState);
        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'adjustment', name: txName, trackAs: 'Physical Cash', amount: amount, qty: 1,
            payment: paymentLabel, cashAmt: finalCash, mfsAmt: finalMfs, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(),
            deskId: AppState.currentDeskId || null,
            sessionId: AppState.currentSessionId || null,
            agentId: (AppState.currentUser && AppState.currentUser.uid) ? AppState.currentUser.uid : '',
            agentName: AppState.userNickname || AppState.userDisplayName || 'Floor Manager',
            ...(auditMeta || {}),
            timestamp: serverTimestamp()
        };

        if (notes) tx.notes = notes;
        if (handsetModel) tx.handsetModel = handsetModel;

        setButtonLoading(saveBtn, true, 'Saving Action...');
        await addDoc(collection(db, 'transactions'), tx);
        closeModal('modal-manager-cash');
        showFlashMessage(navigator.onLine ? `${txName} Logged!` : "Offline: Action queued");
    } catch(e) {
        showAppAlert("Save Failed", "Could not complete cash action. Please try again.");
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
        let qty = parseInt(qtyEl?.value, 10);
        if (!Number.isFinite(qty) || qty <= 0) { 
            markInputError(qtyEl);
            showAppAlert("Invalid Input", "Enter a valid quantity."); 
            return; 
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Please select a product.");
            return;
        }

        const auditMeta = getImpersonationAuditMeta(AppState);
        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty,
            payment: 'Received from Main Stock', cashAmt: 0, mfsAmt: 0, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(), deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
            ...(auditMeta || {}),
            timestamp: serverTimestamp()
        };

        setButtonLoading(submitBtn, true, 'Adding to Drawer...');
        await addDoc(collection(db, 'transactions'), tx);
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
        let qty = parseInt(qtyEl?.value, 10);
        if (!Number.isFinite(qty) || qty <= 0) { 
            markInputError(qtyEl);
            showAppAlert("Invalid Input", "Enter a valid quantity."); 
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

        const auditMeta = getImpersonationAuditMeta(AppState);
        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty,
            payment: 'Returned to Main Stock', cashAmt: 0, mfsAmt: 0, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(), deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
            ...(auditMeta || {}),
            timestamp: serverTimestamp()
        };

        setButtonLoading(submitReturnBtn, true, 'Returning Stock...');
        await addDoc(collection(db, 'transactions'), tx);
        closeModal('modal-return-stock');
        showFlashMessage(navigator.onLine ? `-${qty}x ${itemName} Returned!` : "Offline: Return queued");
    } catch(e) {
        showAppAlert("Save Failed", "Could not return stock to main inventory.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(submitReturnBtn, false);
    }
}

let cachedDeskStocks = {};

export function shouldIncludeTransferTarget({ deskData, currentDeskId, hasSalesActivity, totalStockQty, liveCash }) {
    if (!deskData || !deskData.deskId || deskData.deskId === currentDeskId) {
        return false;
    }
    const isPersonalDrawer = Boolean(deskData.deskId.startsWith('personal_'));
    // Skip ghost desks: No sales, zero stock, zero cash, but retain personal drawers
    if (!isPersonalDrawer && !hasSalesActivity && totalStockQty === 0 && liveCash === 0) {
        return false;
    }
    return true;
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
        const openSessionsList = await ReadCache.getOrFetch(`open_sessions:${todayStr}`, CACHE_TTL.OPEN_SESSIONS_MS, async () => {
            const snap = await getDocs(query(collection(db, 'sessions'), where('status', '==', 'open')));
            return snap.docs.map(d => ({ id: d.id, data: d.data() }));
        });
        let optionsHTML = '';
        
        // Deduplicate sessions (prevent sending to ghost sessions)
        let uniqueDesks = new Map();
        openSessionsList.forEach(entry => {
            const data = entry.data;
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
        
        for (const docSnap of uniqueDesks.values()) {
            let deskData = docSnap.data;
            let sid = docSnap.id;

            // Filter out old sessions from past dates that were left open and not yet rolled over
            if (deskData.dateStr !== todayStr) continue;

            const sessionTxs = AppState.transactions.filter(tx => txBelongsToDeskOnDate(tx, {
                deskId: deskData.deskId,
                sessionId: sid,
                dateStr: todayStr
            }));
            let liveCash = parseFloat(deskData.openingBalances?.cash) || 0;
            let liveInv = {};
            let grossInv = {};
            Object.entries(deskData.openingBalances?.inventory || {}).forEach(([k, v]) => {
                const nk = getNormalizedTrackAs(k);
                liveInv[nk] = (liveInv[nk] || 0) + (parseInt(v) || 0);
                grossInv[nk] = (grossInv[nk] || 0) + (parseInt(v) || 0);
            });
            let hasSalesActivity = false;

            sessionTxs.forEach(tx => {
                let safeCashAmt = tx.cashAmt !== undefined ? tx.cashAmt : (tx.payment === 'Cash' ? tx.amount : 0);
                liveCash += safeCashAmt;
                
                const normTrackAs = getNormalizedTrackAs(tx.trackAs);
                let change = getInventoryChange(tx);
                if (change !== 0) {
                    liveInv[normTrackAs] = (liveInv[normTrackAs] || 0) + change;
                }

                const isAllocationTx = (tx.type === 'transfer_in' || tx.type === 'transfer_out');
                if (isAllocationTx) {
                    if (tx.type === 'transfer_in') {
                        grossInv[normTrackAs] = (grossInv[normTrackAs] || 0) + Math.abs(tx.qty);
                    } else if (tx.type === 'transfer_out') {
                        grossInv[normTrackAs] = (grossInv[normTrackAs] || 0) - Math.abs(tx.qty);
                    }
                }
                
                if (tx.type === 'Item' || tx.type === 'ERS' || tx.type === 'sale') {
                    hasSalesActivity = true;
                }
            });

            let totalStockQty = Object.values(liveInv).reduce((sum, qty) => sum + Math.max(0, qty || 0), 0);

            // Cache Gross Inventory (Opening + Main Stock) for pure math suggestions
            cachedDeskStocks[deskData.deskId] = grossInv;

            if (shouldIncludeTransferTarget({ deskData, currentDeskId: AppState.currentDeskId, hasSalesActivity, totalStockQty, liveCash })) {
                let displayName = deskData.deskName || deskData.deskId.replace('_', ' ').toUpperCase();
                
                if (deskData.deskId.startsWith('personal_')) {
                    const uid = deskData.deskId.replace('personal_', '');
                    try {
                        const userData = await ReadCache.getOrFetch(`user_doc:${uid}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                            const uSnap = await getDoc(doc(db, 'users', uid));
                            return uSnap.exists() ? uSnap.data() : null;
                        });
                        if (userData && userData.nickname) {
                            displayName = `${userData.nickname}'s Drawer`;
                        } else if (userData && userData.displayName) {
                            const firstName = userData.displayName.split(' ')[0];
                            displayName = `${firstName}'s Drawer`;
                        }
                    } catch(e) { console.error(e); }
                } else {
                    try {
                        const deskInfo = await ReadCache.getOrFetch(`desk_doc:${deskData.deskId}`, CACHE_TTL.DOC_LOOKUP_MS, async () => {
                            const dSnap = await getDoc(doc(db, 'desks', deskData.deskId));
                            return dSnap.exists() ? dSnap.data() : null;
                        });
                        if (deskInfo && deskInfo.name) {
                            displayName = deskInfo.name;
                        }
                    } catch(e) { console.error(e); }
                }
                
                optionsHTML += `<option value="${escapeHtml(deskData.deskId)}|${escapeHtml(docSnap.id)}|${escapeHtml(deskData.openedByUid || '')}|${escapeHtml((deskData.openedBy || '').replace(/\|/g, ''))}">${escapeHtml(displayName)}</option>`;
            }
        }
        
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
        let qty = parseInt(qtyEl?.value, 10);
        if (!Number.isFinite(qty) || qty <= 0) { 
            markInputError(qtyEl);
            showAppAlert("Invalid Input", "Enter valid quantity."); 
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
        if (!targetDeskId || !targetSessionId) {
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
        let transferGroupId = 'tr_' + generateTxId();
        const auditMeta = getImpersonationAuditMeta(AppState);
        const senderTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Sent to ${targetDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, transferGroupId: transferGroupId, ...(auditMeta || {}), timestamp: serverTimestamp() };
        const receiverTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Received from ${AppState.currentDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: targetDeskId, sessionId: targetSessionId, agentId: targetAgentId || AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, isRemoteTransfer: true, transferGroupId: transferGroupId, ...(auditMeta || {}), timestamp: serverTimestamp() };
        
        setButtonLoading(deskTransferBtn, true, 'Sending to Desk...');
        const batch = writeBatch(db);
        batch.set(doc(collection(db, 'transactions')), senderTx);
        batch.set(doc(collection(db, 'transactions')), receiverTx);
        
        await batch.commit();
        closeModal('modal-desk-transfer');
        showFlashMessage(navigator.onLine ? `Sent ${qty}x ${itemName} to ${targetDeskName}!` : "Offline: Transfer queued");
    } catch(e) {
        showAppAlert("Transfer Failed", "Could not securely move the stock. No items were transferred.");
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
    if (!targetTransferDeskId) {
        showAppAlert("Error", "No target desk selected.");
        return;
    }
    const qtyEl = document.getElementById('transfer-qty');
    const selectEl = document.getElementById('transfer-item-select');
    clearInputError(qtyEl);
    clearInputError(selectEl);
    let qty = parseInt(qtyEl?.value, 10);
    if (!Number.isFinite(qty) || qty <= 0) { markInputError(qtyEl); showAppAlert("Invalid Input", "Enter valid quantity."); return; }
    let itemName = selectEl ? selectEl.value : '';
    if (!itemName) {
        markInputError(selectEl);
        showAppAlert("Invalid Selection", "Please select a product.");
        return;
    }
    let timeStr = new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'});
    let dateStr = getStrictDate();

    let senderName = AppState.currentDeskName || "Admin";
    let transferGroupId = 'tr_' + generateTxId();

    const senderTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_out', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Sent to ${targetTransferDeskName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: AppState.currentDeskId || "Admin", sessionId: AppState.currentSessionId || "Admin", agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, transferGroupId: transferGroupId, timestamp: serverTimestamp() };
    const receiverTx = { id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty, payment: `Received from ${senderName}`, cashAmt: 0, mfsAmt: 0, isDeleted: false, time: timeStr, dateStr: dateStr, deskId: targetTransferDeskId, sessionId: targetTransferSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName, isRemoteTransfer: true, transferGroupId: transferGroupId, timestamp: serverTimestamp() };

    showAppAlert("Confirm Force Transfer", `You are about to force-transfer ${qty}x ${itemName} to ${targetTransferDeskName}. This bypasses standard stock limits. Proceed?`, true, async () => {
        if (isSaving) return;
        isSaving = true;
        const confirmBtn = document.getElementById('app-alert-confirm');
        setButtonLoading(confirmBtn, true, 'Transferring...');
        try {
            const batch = writeBatch(db);
            batch.set(doc(collection(db, 'transactions')), senderTx);
            batch.set(doc(collection(db, 'transactions')), receiverTx);
            
            await batch.commit();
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
        const totalAmt = parseFloat(document.getElementById('mgr-cash-amount').value) || 0;
        document.getElementById('mgr-cash-split-cash').value = totalAmt;
        document.getElementById('mgr-cash-split-mfs').value = 0;
    }
}

export function validateMgrCashSplit() {
    const totalAmt = parseFloat(document.getElementById('mgr-cash-amount').value) || 0;
    let cashAmt = parseFloat(document.getElementById('mgr-cash-split-cash').value) || 0;
    let mfsAmt = parseFloat(document.getElementById('mgr-cash-split-mfs').value) || 0;

    const activeEl = document.activeElement;
    if (activeEl && activeEl.id === 'mgr-cash-split-cash') {
        mfsAmt = Math.max(0, totalAmt - cashAmt);
        document.getElementById('mgr-cash-split-mfs').value = mfsAmt;
    } else if (activeEl && activeEl.id === 'mgr-cash-split-mfs') {
        cashAmt = Math.max(0, totalAmt - mfsAmt);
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
    
    let totalAgents = AppState.globalTransferAgentsCount || 6;
    let totalSystemStock = 0;
    
    for (const [deskId, inventory] of Object.entries(cachedDeskStocks)) {
        totalSystemStock += Math.max(0, inventory[itemName] || 0);
    }
    
    let targetCurrentStock = Math.max(0, cachedDeskStocks[targetDeskId]?.[itemName] || 0);
    
    let targetPerAgent = Math.floor(totalSystemStock / totalAgents);
    let availableStock = getAvailableStock(itemName);
    let maxSendable = Number.isFinite(availableStock) ? Math.max(0, availableStock) : Infinity;
    let suggestion = Math.min(maxSendable, Math.max(0, targetPerAgent - targetCurrentStock));
    
    if (qtyInput.value === '' && suggestion > 0) {
        qtyInput.value = suggestion;
    }
    qtyInput.placeholder = 'Suggested: ' + suggestion;
}
