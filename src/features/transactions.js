// src/features/transactions.js
import { collection, doc, updateDoc, serverTimestamp, getDoc, getDocs, query, where, writeBatch, runTransaction, arrayUnion } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { generateReceiptNo, generateTxId, getStrictDate, isViewingHistoricalDate, escapeHtml, escapeJsSingleQuote, safeStorageGetJson, safeStorageSet, roundMoney, num, generateUuid } from '../utils/helpers.js';
import { isSessionForDate, txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { showAppAlert, showFlashMessage, openModal, closeModal, setButtonLoading, refreshCustomDropdowns, markInputError, clearInputError } from '../utils/ui-helpers.js';
import { AppState } from '../core/state.js';
import { passStockFirewall, getInventoryChange, getNormalizedTrackAs, getOpeningStockFor } from './inventory.js';
import { invalidateAfterTxMutation } from '../utils/read-cache.js';
import { ensureFreshTodaySession } from './desk.js';
import { getImpersonationAuditMeta } from '../utils/impersonation.js';
import { isErsSaveDisabled, computeErsTodayTotal } from '../utils/redesign-helpers.js';
import { writeGuardedTransactions, runGuardedMutation, guardGroupForTx, guardEntryForTx, isStockGuardError, createGuardCheck } from './stock-guard-write.js';

const fmt = (value) => num(value).toLocaleString('en-IN');
let isSaving = false;
let isSyncing = false;

// Central validation caps (audit P2-7).
export const MAX_TX_AMOUNT = 999999;
export const MAX_TX_QTY = 10000;
const HISTORICAL_PRIVILEGED_ROLES = ['admin', 'owner', 'center_manager'];

function queuedByUid() {
    return AppState.realUser?.uid || AppState.currentUser?.uid || null;
}

function currentUidSet() {
    return new Set([AppState.realUser?.uid, AppState.currentUser?.uid].filter(Boolean));
}

function isOnline() {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
}

// Only genuine connectivity failures may be queued offline (audit P3-9).
// Permission/quota/invalid rejections must surface, never masquerade as
// "saved offline" pending sync.
function isQueueableOfflineError(e) {
    if (!isOnline()) return true;
    const code = String(e?.code || '').toLowerCase();
    if (code.includes('unavailable')) return true;
    const msg = String(e?.message || '').toLowerCase();
    return msg.includes('network') && (msg.includes('offline') || msg.includes('unavailable') || msg.includes('failed to fetch'));
}

function renderTxViews(deskId = AppState.currentDeskId) {
    updateErsDisplay();
    if (deskId && typeof window !== 'undefined' && typeof window.renderDeskDashboard === 'function') window.renderDeskDashboard(deskId);
    if (typeof window !== 'undefined' && typeof window.renderPersonalReport === 'function') window.renderPersonalReport();
    if (typeof window !== 'undefined' && typeof window.renderAppUI === 'function') window.renderAppUI();
}

function queueOfflineEntry(entry) {
    const parsed = safeStorageGetJson('amolnama_offline_txs', []);
    const queue = Array.isArray(parsed) ? parsed : [];
    const keyOf = (e) => {
        const t = e && e.kind === 'recycle_sale' ? e.tx : e;
        return t && (t.clientTxId || t.docId) ? String(t.clientTxId || t.docId) : null;
    };
    const newKey = keyOf(entry);
    const existingIdx = newKey ? queue.findIndex(e => keyOf(e) === newKey) : -1;
    if (existingIdx > -1) queue[existingIdx] = entry;
    else queue.push(entry);
    // Return -1 when persistence failed so callers never claim "Saved
    // Offline" for money that is not actually stored (review H2).
    return safeStorageSet('amolnama_offline_txs', queue) ? queue.length : -1;
}

function validateSaleInputs(type, amount, qty, payment, cashAmt, mfsAmt) {
    const amountNum = Number(amount);
    const qtyNum = Number(qty);
    if (!Number.isFinite(amountNum) || amountNum < 0 || amountNum > MAX_TX_AMOUNT) {
        return { ok: false, message: `Amount must be between 0 and ${MAX_TX_AMOUNT.toLocaleString('en-IN')} Tk.` };
    }
    const roundedAmount = roundMoney(amountNum);
    if (type === 'ERS' && roundedAmount <= 0) {
        return { ok: false, message: 'ERS Flexiload amount must be greater than 0 Tk.' };
    }
    if (!Number.isFinite(qtyNum) || !Number.isInteger(qtyNum) || qtyNum < 1 || qtyNum > MAX_TX_QTY) {
        return { ok: false, message: `Quantity must be a whole number between 1 and ${MAX_TX_QTY.toLocaleString('en-IN')}.` };
    }
    if (!['Cash', 'MFS', 'Split'].includes(payment)) {
        return { ok: false, message: 'Unknown payment method. Please choose Cash, MFS, or Split.' };
    }
    let finalCash = 0;
    let finalMfs = 0;
    if (payment === 'Cash') {
        finalCash = roundedAmount;
    } else if (payment === 'MFS') {
        finalMfs = roundedAmount;
    } else {
        const cashNum = Number(cashAmt);
        const mfsNum = Number(mfsAmt);
        if (!Number.isFinite(cashNum) || !Number.isFinite(mfsNum) || cashNum < 0 || mfsNum < 0) {
            return { ok: false, message: 'Cash and MFS portions cannot be negative.' };
        }
        if (Math.abs(roundMoney(cashNum) + roundMoney(mfsNum) - roundedAmount) > 0.01) {
            return { ok: false, message: 'Cash + MFS must equal Total Tk.' };
        }
        // Exact split (audit P2-6): derive MFS so cash + mfs === amount.
        finalCash = roundMoney(cashNum);
        finalMfs = roundMoney(roundedAmount - finalCash);
        if (finalMfs < 0) {
            return { ok: false, message: 'Cash portion cannot exceed Total Tk.' };
        }
    }
    return { ok: true, amount: roundedAmount, qty: qtyNum, payment, cashAmt: finalCash, mfsAmt: finalMfs };
}

// ==========================================
//    ERS KEYPAD LOGIC
// ==========================================

export function updateErsDisplay() {
    const ersDisplay = document.getElementById('ers-display');
    if (ersDisplay) {
        ersDisplay.innerText = Number(AppState.ui.currentErsAmount).toLocaleString('en-IN');
        ersDisplay.dataset.digits = String(String(AppState.ui.currentErsAmount).length);
    }
    // Approved redesign: empty amount = save disabled (no invalid-input alert
    // for the most common accidental tap); today's ERS total always visible.
    const disabled = isErsSaveDisabled(AppState.ui.currentErsAmount);
    for (const id of ['ers-save-cash', 'ers-save-mfs']) {
        const btn = document.getElementById(id);
        if (btn) {
            btn.disabled = disabled;
            btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
        }
    }
    const todayEl = document.getElementById('ers-today-total');
    if (todayEl) {
        const total = computeErsTodayTotal(AppState.transactions, {
            dateStr: getStrictDate(),
            agentId: AppState.currentUser?.uid || null
        });
        todayEl.innerText = `${total.toLocaleString('en-IN')} Tk`;
    }
}

export function ersKeyPress(num) {
    if (navigator.vibrate) navigator.vibrate(10);
    if (AppState.ui.currentErsAmount === '0') { 
        if (num !== '00' && num !== '0') AppState.ui.currentErsAmount = num; 
    } else { 
        // Bumped limit to 6 digits to allow up to 999,999 Tk flexiloads safely
        if ((AppState.ui.currentErsAmount + num).length <= 6) AppState.ui.currentErsAmount += num; 
    }
    updateErsDisplay();
}

export function ersBackspace() { 
    if (navigator.vibrate) navigator.vibrate(15);
    AppState.ui.currentErsAmount = AppState.ui.currentErsAmount.length > 1 ? AppState.ui.currentErsAmount.slice(0, -1) : '0'; 
    updateErsDisplay(); 
}

export function ersClear() {
    if (navigator.vibrate) navigator.vibrate(15);
    AppState.ui.currentErsAmount = '0';
    updateErsDisplay();
}

export function ersAddPreset(presetAmount) {
    if (navigator.vibrate) navigator.vibrate(10);
    const addVal = Math.max(0, parseInt(presetAmount, 10) || 0);
    const current = parseInt(AppState.ui.currentErsAmount, 10) || 0;
    const next = Math.min(999999, current + addVal);
    AppState.ui.currentErsAmount = String(next);
    updateErsDisplay();
}

export async function saveErs(paymentMethod) {
    if (isSaving) return { ok: false, reason: 'saving' };
    isSaving = true;
    try {
        const amount = parseInt(AppState.ui.currentErsAmount, 10);
        if (!Number.isFinite(amount) || amount <= 0) {
            showAppAlert("Invalid Input", "Please enter a valid amount.");
            return { ok: false, reason: 'invalid' };
        }
        if (isViewingHistoricalDate()) {
            showAppAlert("Action Blocked", "You cannot process new transactions while viewing a past date. Please return to 'Today'.");
            return { ok: false, reason: 'historical' };
        }
        if (!AppState.currentUser) return { ok: false, reason: 'no-user' };
        if (!AppState.currentSessionId) {
            showAppAlert("Desk Closed", "You must open your desk and verify your float before making transactions.");
            return { ok: false, reason: 'desk-closed' };
        }
        // Hold the lock until the write settles; clear the keypad only when
        // the sale is saved or safely queued offline (audit P3-9).
        const result = await addTransactionToCloud('ERS', 'ERS Flexiload', amount, 1, paymentMethod);
        if (result && result.ok) {
            AppState.ui.currentErsAmount = '0';
            updateErsDisplay();
        }
        return result;
    } finally {
        isSaving = false;
    }
}

function isSimOrMnpSale(nameStr) {
    if (!nameStr) return false;
    const clean = nameStr.trim().toLowerCase();
    
    if (clean.includes('replacement') || clean.includes('foc') || clean.includes('reissue')) return false;
    
    const keywords = ['prime', 'djuice', 'no. 1', 'no.1', 'skitto', 'nishchinto', 'mnp', 'esim', 'my sim', 'recycle sim'];
    return keywords.some(kw => clean.includes(kw));
}

export function canSelectMultiQty(itemName) {
    return Boolean(itemName && itemName !== 'Recycle SIM' && !isSimOrMnpSale(itemName));
}

export function selectItem(itemName, price) {
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === itemName);
    if (catItem?.managerOnly && AppState.currentUserRole !== 'center_manager') {
        showAppAlert("Access Denied", "Center Manager clearance is required to process this service.");
        return;
    }
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot process new transactions while viewing a past date. Please return to 'Today'.");
        return;
    }
    if (!passStockFirewall(itemName, 1)) {
        return;
    }
    
    if (itemName === 'Recycle SIM') {
        document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
        if (typeof window.triggerStoreRecycleSale === 'function') {
            window.triggerStoreRecycleSale();
        } else if (typeof window.Amolnama?.triggerStoreRecycleSale === 'function') {
            window.Amolnama.triggerStoreRecycleSale();
        }
        return;
    }
    
    if (isSimOrMnpSale(itemName)) {
        if (isSaving) return;
        isSaving = true;
        document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
        return Promise.resolve(addTransactionToCloud('Item', itemName, price, 1, (price > 0 && AppState.isMfs) ? "MFS" : "Cash"))
            .finally(() => { isSaving = false; });
    }
    
    document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
    AppState.ui.currentItemName = itemName; AppState.ui.currentItemPrice = price; AppState.ui.currentQty = '1';
    
    const numInput = document.getElementById('qty-number-input');
    const sliderInput = document.getElementById('qty-slider');
    if (numInput) numInput.value = '1';
    if (sliderInput) sliderInput.value = '1';
    
    updateQtyDisplay(); 
    openModal('modal-quantity');
}

function updateQtyDisplay() {
    document.getElementById('qty-item-name').innerText = AppState.ui.currentItemName;
    document.getElementById('qty-display').innerText = AppState.ui.currentQty;
    let qtyInt = parseInt(AppState.ui.currentQty) || 0;
    document.getElementById('qty-calc-display').innerText = AppState.ui.currentItemPrice === 0 ? `Inventory Update (0 Tk)` : `${qtyInt} x ${fmt(AppState.ui.currentItemPrice)} = ${fmt(qtyInt * AppState.ui.currentItemPrice)} Tk`;
}

export function stepQty(amount) {
    if (navigator.vibrate) navigator.vibrate(10);
    let qtyInt = parseInt(AppState.ui.currentQty) || 1;
    qtyInt = Math.min(100, Math.max(1, qtyInt + amount));
    AppState.ui.currentQty = String(qtyInt);
    
    const numInput = document.getElementById('qty-number-input');
    const sliderInput = document.getElementById('qty-slider');
    if (numInput) numInput.value = qtyInt;
    if (sliderInput) sliderInput.value = Math.min(100, qtyInt);
    
    updateQtyDisplay();
}

export function onQtySliderChange(val) {
    let qtyInt = parseInt(val) || 1;
    AppState.ui.currentQty = String(qtyInt);
    
    const numInput = document.getElementById('qty-number-input');
    if (numInput) numInput.value = qtyInt;
    
    updateQtyDisplay();
}

export function onQtyInputChange(val) {
    let qtyInt = parseInt(val) || 1;
    qtyInt = Math.min(100, Math.max(1, qtyInt));
    AppState.ui.currentQty = String(qtyInt);
    
    const sliderInput = document.getElementById('qty-slider');
    if (sliderInput) sliderInput.value = Math.min(100, qtyInt);
    
    updateQtyDisplay();
}

export async function saveQuantity() {
    if (isSaving) return { ok: false, reason: 'saving' }; // Drop accidental double-taps
    isSaving = true;
    try {
        let qtyInt = parseInt(AppState.ui.currentQty) || 0;
        if (qtyInt <= 0) {
            showAppAlert("Invalid Input", "Please enter a quantity of 1 or more.");
            return { ok: false, reason: 'invalid' };
        }
        if (isViewingHistoricalDate()) {
            showAppAlert("Action Blocked", "You cannot process new transactions while viewing a past date. Please return to 'Today'.");
            return { ok: false, reason: 'historical' };
        }
        if (!passStockFirewall(AppState.ui.currentItemName, qtyInt)) {
            return { ok: false, reason: 'stock' };
        }
        const result = await addTransactionToCloud('Item', AppState.ui.currentItemName, qtyInt * AppState.ui.currentItemPrice, qtyInt, (AppState.ui.currentItemPrice > 0 && AppState.isMfs) ? "MFS" : "Cash");
        if (result && result.ok) closeModal('modal-quantity');
        return result;
    } finally {
        isSaving = false;
    }
}

export async function instantSaveItem(itemName, price) {
  if (isSaving) return { ok: false, reason: 'saving' };
  isSaving = true;
  try {
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === itemName);
    if (catItem?.managerOnly && AppState.currentUserRole !== 'center_manager') {
        showAppAlert("Access Denied", "Center Manager clearance is required to process this service.");
        return { ok: false, reason: 'access' };
    }
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "You cannot process new transactions while viewing a past date. Please return to 'Today'.");
        return { ok: false, reason: 'historical' };
    }
    if (!passStockFirewall(itemName, 1)) {
        return { ok: false, reason: 'stock' };
    }
    if (itemName === 'Recycle SIM') {
        document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
        if (typeof window.triggerStoreRecycleSale === 'function') {
            window.triggerStoreRecycleSale();
        } else if (typeof window.Amolnama?.triggerStoreRecycleSale === 'function') {
            window.Amolnama.triggerStoreRecycleSale();
        }
        return { ok: false, reason: 'recycle' };
    }
    if (isSimOrMnpSale(itemName)) {
        document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
    }
    const result = await addTransactionToCloud('Item', itemName, price, 1, (price > 0 && AppState.isMfs) ? "MFS" : "Cash");
    if (result && result.ok) {
        document.querySelectorAll('.modal-overlay').forEach(modal => modal.classList.remove('active'));
    }
    return result;
  } finally {
    isSaving = false;
  }
}

// ==========================================
//    CORE TRANSACTION SAVER
// ==========================================
/**
 * Best-effort fresh stock check before writing a tracked-item sale
 * (audit P0-4, partial-safe): re-reads today's desk transactions and the
 * session opening from Firestore and recomputes availability, shrinking the
 * two-tab/two-device race window. Residual risk: without a server-side
 * transactional stock counter, two truly simultaneous sales can still both
 * pass; this check only catches sales that have already landed.
 * Returns { ok:true } | { ok:false, insufficient:true, available } |
 *         { ok:false, offline:true, error } | { ok:false, error }
 */
export async function verifyStockBeforeWrite(txLike) {
    const trackAs = getNormalizedTrackAs(txLike?.trackAs || txLike?.name);
    const qty = Math.abs(Math.trunc(num(txLike?.qty)));
    if (!trackAs || qty <= 0 || !(AppState.globalInventoryGroups || []).includes(trackAs)) {
        return { ok: true, tracked: false };
    }
    if (txLike.name === 'Physical Cash' || txLike.name === 'ERS Flexiload') {
        return { ok: true, tracked: false };
    }
    const deskId = txLike.deskId || AppState.currentDeskId;
    const dateStr = txLike.dateStr || getStrictDate();
    const sessionId = txLike.sessionId || AppState.currentSessionId;
    if (!deskId) return { ok: true, tracked: true };
    if (!isOnline()) return { ok: false, offline: true, tracked: true };

    try {
        const [txSnap, sessionSnap] = await Promise.all([
            getDocs(query(collection(db, 'transactions'), where('dateStr', '==', dateStr), where('deskId', '==', deskId))),
            sessionId ? getDoc(doc(db, 'sessions', sessionId)) : Promise.resolve(null)
        ]);
        let openingInv = AppState.currentOpeningInv || {};
        if (sessionSnap && typeof sessionSnap.exists === 'function' && sessionSnap.exists()) {
            const sData = sessionSnap.data() || {};
            if (sData.openingBalances && sData.openingBalances.inventory) {
                openingInv = sData.openingBalances.inventory;
            }
        }
        let available = getOpeningStockFor(openingInv, trackAs, txLike.name);
        const fetchedDocIds = new Set();
        txSnap.forEach(d => {
            fetchedDocIds.add(d.id);
            const data = d.data() || {};
            if (data.isDeleted) return;
            if (getNormalizedTrackAs(data.trackAs || data.name) !== trackAs) return;
            available += getInventoryChange(data);
        });
        // Count this device's not-yet-synced sales too, so a queued sale of
        // the last unit still blocks the next one here.
        (AppState.transactions || []).forEach(localTx => {
            if (!localTx || localTx.isDeleted) return;
            if (!localTx.isPending && !localTx.isOffline) return;
            if (localTx.docId && fetchedDocIds.has(localTx.docId)) return;
            if (txLike.clientTxId && localTx.clientTxId === txLike.clientTxId) return;
            if (!txBelongsToDeskOnDate(localTx, { deskId, sessionId, dateStr })) return;
            if (getNormalizedTrackAs(localTx.trackAs || localTx.name) !== trackAs) return;
            available += getInventoryChange(localTx);
        });
        if (available < qty) {
            return { ok: false, insufficient: true, available, trackAs, tracked: true };
        }
        return { ok: true, available, trackAs, tracked: true };
    } catch (e) {
        if (isQueueableOfflineError(e)) return { ok: false, offline: true, error: e, tracked: true };
        return { ok: false, error: e, tracked: true };
    }
}

export async function addTransactionToCloud(type, name, amount, qty, payment, cashAmt = 0, mfsAmt = 0, onboarding = null) {
    if (!AppState.currentUser) {
        return { ok: false, reason: 'no-user' };
    }
    if (!AppState.currentSessionId) {
        showAppAlert("Desk Closed", "You must open your desk and verify your float before making transactions.");
        return { ok: false, reason: 'desk-closed' };
    }

    const isGPOnboarding = isSimOrMnpSale(name) && !name.toLowerCase().includes('skitto');
    const isSkittoOnboarding = isSimOrMnpSale(name) && name.toLowerCase().includes('skitto');

    if (type === 'Item' && (isGPOnboarding || isSkittoOnboarding) && onboarding === null) {
        return new Promise((resolve) => {
            promptSimOnboarding(name, (firstCall, appReg) => {
                if (firstCall !== null) {
                    resolve(addTransactionToCloud(type, name, amount, qty, payment, cashAmt, mfsAmt, { firstCall, appReg }));
                } else {
                    showFlashMessage("Sale aborted.");
                    resolve({ ok: false, reason: 'aborted' });
                }
            });
        });
    }

    const validated = validateSaleInputs(type, amount, qty, payment, cashAmt, mfsAmt);
    if (!validated.ok) {
        showAppAlert("Invalid Input", validated.message);
        return { ok: false, reason: 'invalid' };
    }
    amount = validated.amount;
    qty = validated.qty;
    payment = validated.payment;
    cashAmt = validated.cashAmt;
    mfsAmt = validated.mfsAmt;

    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === name);
    let trackAs = catItem ? (catItem.trackAs === '' ? '' : (catItem.trackAs || name)) : name;
    let cat = catItem ? catItem.cat : 'unknown';

    // Await a stale-session refresh before stamping (audit P2-8); never
    // swallow its failure and stamp yesterday's session on today's sale.
    let todayStr = getStrictDate();
    if (AppState.currentDeskId && !isSessionForDate(AppState.currentSessionId, AppState.currentSessionDate, todayStr)) {
        try {
            const refreshed = await ensureFreshTodaySession({ silent: true });
            todayStr = getStrictDate();
            if (!refreshed || !AppState.currentSessionId || !isSessionForDate(AppState.currentSessionId, AppState.currentSessionDate, todayStr)) {
                showAppAlert("Session Expired", "Your desk session is not for today and could not be refreshed. Please re-open your desk and try again.");
                return { ok: false, reason: 'stale-session' };
            }
        } catch (e) {
            console.error("Session refresh failed before sale:", e);
            showAppAlert("Session Expired", "Your desk session could not be refreshed. Please re-open your desk and try again.");
            return { ok: false, reason: 'stale-session', error: e };
        }
    }
    const effectiveSessionId = AppState.currentSessionId;

    // Deterministic idempotency key (audit P1-6): retries and offline sync
    // reuse this doc id instead of creating duplicate money.
    const clientTxId = generateUuid();
    const docId = `tx_${clientTxId}`;
    const auditMeta = getImpersonationAuditMeta(AppState);
    const tx = {
        id: generateTxId(), clientTxId, docId, receiptNo: generateReceiptNo(), type: type, name: name, trackAs: trackAs, cat: cat, amount: amount, qty: qty,
        payment: payment, cashAmt: cashAmt, mfsAmt: mfsAmt, isDeleted: false,
        time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
        dateStr: todayStr,
        deskId: AppState.currentDeskId, sessionId: effectiveSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
        ...(auditMeta || {}),
        timestamp: serverTimestamp()
    };
    if (onboarding) tx.onboarding = onboarding;

    let forceQueue = !isOnline();
    if (!forceQueue) {
        const stockCheck = await verifyStockBeforeWrite(tx);
        if (stockCheck.insufficient) {
            showAppAlert("Insufficient Stock", `You only have ${num(stockCheck.available)}x ${stockCheck.trackAs || trackAs} available in your drawer. You cannot complete this transaction.`);
            return { ok: false, reason: 'stock', available: stockCheck.available };
        }
        if (stockCheck.offline) {
            forceQueue = true;
        } else if (!stockCheck.ok && stockCheck.error) {
            // Best-effort check: a read failure (e.g. permissions) should not
            // block the write; setDoc below surfaces any real rejection.
            console.warn("Fresh stock check skipped:", stockCheck.error);
        }
    }

    // --- OPTIMISTIC UI INJECTION ---
    const optimisticTx = { ...tx, isPending: true };
    AppState.transactions.push(optimisticTx);
    renderTxViews();
    // -------------------------------

    const confirmMsg = type === 'ERS' ? `ERS ${amount} Tk Logged!` : `${qty}x ${name} Logged!`;
    const finishQueued = () => {
        optimisticTx.isPending = false;
        optimisticTx.isOffline = true;
        const safeTx = { ...tx, queuedByUid: queuedByUid() };
        delete safeTx.timestamp;
        delete safeTx.isPending;
        delete safeTx.isOffline;
        if (queueOfflineEntry(safeTx) < 0) {
            const idx = AppState.transactions.findIndex(t => t.clientTxId === clientTxId);
            if (idx > -1) AppState.transactions.splice(idx, 1);
            renderTxViews();
            showAppAlert("NOT Saved", "This device could not store the offline sale (storage full or blocked). The sale was NOT saved. Please note it on paper and inform your manager.");
            return { ok: false, reason: 'queue-failed', tx: optimisticTx };
        }
        showFlashMessage("Saved Offline (Pending Sync)");
        renderTxViews();
        if (AppState.isMfs && typeof window !== 'undefined' && typeof window.toggleMFS === 'function') window.toggleMFS();
        return { ok: true, queued: true, tx: optimisticTx };
    };

    if (forceQueue) return finishQueued();

    try {
        // Flaky-link guard (review B1): navigator.onLine can be true while
        // the write never settles, locking the till. On timeout, fall back
        // to the custom offline queue; the deterministic doc id makes the
        // later replay idempotent even if this write eventually lands.
        let writeTimedOut = false;
        await Promise.race([
            writeGuardedTransactions([tx]),
            new Promise(resolve => setTimeout(() => { writeTimedOut = true; resolve(); }, 8000))
        ]);
        if (writeTimedOut) return finishQueued();
        optimisticTx.isPending = false;
        showFlashMessage(confirmMsg);
        renderTxViews();
        if (AppState.isMfs && typeof window !== 'undefined' && typeof window.toggleMFS === 'function') window.toggleMFS();
        return { ok: true, queued: false, tx: optimisticTx };
    } catch (e) {
        if (isStockGuardError(e)) {
            // Authoritative guard rejected the sale (concurrent sale took
            // the last unit): roll back optimistic entry, do not queue.
            const idx = AppState.transactions.findIndex(t => t.clientTxId === clientTxId);
            if (idx > -1) AppState.transactions.splice(idx, 1);
            renderTxViews();
            const v = e.violations?.[0] || {};
            showAppAlert("Insufficient Stock", `You only have ${num(v.availableBefore)}x ${v.trackAs || trackAs} available in your drawer. You cannot complete this transaction.`);
            return { ok: false, reason: 'stock', available: v.availableBefore };
        }
        if (isQueueableOfflineError(e)) {
            console.warn("Offline: queuing transaction locally", e);
            return finishQueued();
        }
        // Permission/quota/invalid: roll back the optimistic entry and tell
        // the agent plainly; do NOT queue a write the server rejected.
        const idx = AppState.transactions.findIndex(t => t.clientTxId === clientTxId);
        if (idx > -1) AppState.transactions.splice(idx, 1);
        renderTxViews();
        console.error("Transaction write rejected:", e);
        const code = String(e?.code || '');
        showAppAlert("Save Failed", code.includes('permission-denied')
            ? "Permission denied. This sale was NOT saved. Please contact your manager."
            : code.includes('resource-exhausted')
                ? "Database quota reached. This sale was NOT saved. Please inform your manager before retrying."
                : "This sale could not be saved and was NOT queued. Please check and try again.");
        return { ok: false, reason: 'write-failed', error: e };
    }
}

// --- Offline queue helpers (audit P1-6/P1-7) ---
function queueEntryTx(entry) {
    if (!entry || typeof entry !== 'object') return null;
    return entry.kind === 'recycle_sale' ? (entry.tx || null) : entry;
}

function deriveClientTxId(tx) {
    if (tx && tx.clientTxId) return String(tx.clientTxId);
    // Legacy entries queued before clientTxId existed: derive a stable id
    // from agentId + numeric id + receiptNo so retries reuse the same doc.
    const raw = `${tx?.agentId || 'unknown'}_${tx?.id ?? ''}_${tx?.receiptNo || ''}`;
    return `legacy_${raw.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function queueEntryKey(entry) {
    const tx = queueEntryTx(entry);
    return tx ? deriveClientTxId(tx) : null;
}

function queueEntryOwnedByCurrentUser(entry) {
    const uids = currentUidSet();
    if (uids.size === 0) return false;
    if (entry && entry.queuedByUid) return uids.has(entry.queuedByUid);
    const tx = queueEntryTx(entry);
    if (tx && tx.queuedByUid) return uids.has(tx.queuedByUid);
    // Legacy entries have no queuedByUid: bind by the creating agent.
    if (tx && tx.agentId) return uids.has(tx.agentId);
    return false;
}

function normalizeTxForSync(tx) {
    const clientTxId = deriveClientTxId(tx);
    const docId = `tx_${clientTxId}`;
    const clean = { ...tx, clientTxId, docId };
    delete clean.timestamp;
    delete clean.isPending;
    delete clean.isOffline;
    delete clean.queuedByUid;
    delete clean.kind;
    if (clean.amount !== undefined) clean.amount = roundMoney(clean.amount);
    if (clean.cashAmt !== undefined) clean.cashAmt = roundMoney(clean.cashAmt);
    if (clean.mfsAmt !== undefined) clean.mfsAmt = roundMoney(clean.mfsAmt);
    if (clean.qty !== undefined) clean.qty = Math.trunc(num(clean.qty));
    if (clean.id !== undefined) clean.id = num(clean.id);
    clean.timestamp = serverTimestamp();
    return clean;
}

function readOfflineQueue() {
    const parsed = safeStorageGetJson('amolnama_offline_txs', []);
    return Array.isArray(parsed) ? parsed : [];
}

function removeQueueEntryByKey(key) {
    const queue = readOfflineQueue();
    const next = queue.filter(entry => !(queueEntryKey(entry) === key && queueEntryOwnedByCurrentUser(entry)));
    safeStorageSet('amolnama_offline_txs', next);
    return next;
}

async function syncGenericQueuedTx(tx) {
    const clean = normalizeTxForSync(tx);
    // Guarded create-if-absent (P0-4): offline sales cannot be rejected at
    // sync time (the goods already left), so an oversell is stamped
    // stockOversell/needsManagerReview for manager review instead.
    const result = await writeGuardedTransactions([clean], { flagOversell: true, reconcile: true });
    if (result.oversell && result.oversell.length > 0) clean.stockOversell = true;
    return clean;
}

async function syncRecycleSaleEntry(entry) {
    const tx = queueEntryTx(entry);
    const simId = entry.simId || tx?.recycleSimId;
    if (!tx) {
        const err = new Error('Recycle sale entry is missing its transaction.');
        err.code = 'recycle-conflict';
        throw err;
    }
    // Untracked recycle sale (no SIM record): plain deterministic tx sync.
    if (!simId) return syncGenericQueuedTx(tx);
    const clean = normalizeTxForSync({ ...tx, recycleSimId: simId });
    const txRef = doc(db, 'transactions', clean.docId);
    const simRef = doc(db, 'recycle_sims', simId);
    const agentName = clean.agentName || AppState.userNickname || AppState.userDisplayName || 'Agent';
    const guardCheck = await createGuardCheck(clean, { flagOversell: true, reconcile: true });
    await runTransaction(db, async (txn) => {
        const [simSnap, txSnap] = await Promise.all([txn.get(simRef), txn.get(txRef)]);
        const guardResult = await guardCheck(txn);
        if (guardResult.oversell) {
            clean.stockOversell = true;
            clean.needsManagerReview = true;
        }
        if (!simSnap.exists()) {
            const err = new Error('Recycle SIM record no longer exists.');
            err.code = 'recycle-conflict';
            throw err;
        }
        const sim = simSnap.data() || {};
        if (sim.status === 'arrived' || sim.status === 'scheduled') {
            if (!txSnap.exists()) txn.set(txRef, clean);
            txn.update(simRef, {
                status: 'completed',
                previousStatus: sim.status,
                completedAt: serverTimestamp(),
                completedBy: agentName,
                soldBy: agentName,
                updatedBy: agentName,
                updatedById: AppState.currentUser?.uid || '',
                updatedAt: serverTimestamp(),
                completedTxClientTxId: clean.clientTxId,
                completedTxDocId: clean.docId,
                history: arrayUnion({
                    status: 'completed',
                    timestamp: new Date().toISOString(),
                    by: agentName,
                    note: 'Completed via offline recycle sale sync.',
                    txClientTxId: clean.clientTxId,
                    txDocId: clean.docId
                })
            });
            return;
        }
        if (sim.status === 'completed') {
            const history = Array.isArray(sim.history) ? sim.history : [];
            const completedByThisTx = txSnap.exists()
                || sim.completedTxClientTxId === clean.clientTxId
                || sim.completedTxDocId === clean.docId
                || history.some(h => h && (h.txClientTxId === clean.clientTxId || h.clientTxId === clean.clientTxId || h.txDocId === clean.docId));
            if (completedByThisTx) {
                if (!txSnap.exists()) txn.set(txRef, clean);
                return;
            }
        }
        const err = new Error(`Recycle SIM is '${sim.status || 'unknown'}', not available for this queued sale.`);
        err.code = 'recycle-conflict';
        throw err;
    });
    return clean;
}

window.syncOfflineTransactions = async function() {
    if (isSyncing) return;
    if (!AppState.currentUser) return;

    // Multi-tab concurrency guard using localStorage
    const syncLockKey = 'amolnama_sync_lock';
    let syncLockTime = 0;
    try { syncLockTime = parseInt(localStorage.getItem(syncLockKey) || '0', 10) || 0; } catch (_) {}
    const now = Date.now();
    if (syncLockTime && (now - syncLockTime < 15000)) {
        return;
    }

    isSyncing = true;
    safeStorageSet(syncLockKey, String(Date.now()));
    const lockUpdater = setInterval(() => {
        safeStorageSet(syncLockKey, String(Date.now()));
    }, 5000);

    try {
        const rawSessions = safeStorageGetJson('amolnama_offline_sessions', []);
        let offlineSessions = Array.isArray(rawSessions) ? rawSessions : [];
        let offlineTxs = readOfflineQueue();

        // Dedupe our own queue by clientTxId before syncing; other users'
        // entries are kept untouched for their next login.
        const seenKeys = new Set();
        const dedupedQueue = [];
        let dedupeChanged = false;
        for (const entry of offlineTxs) {
            const key = queueEntryKey(entry);
            if (key && queueEntryOwnedByCurrentUser(entry)) {
                if (seenKeys.has(key)) { dedupeChanged = true; continue; }
                seenKeys.add(key);
            }
            dedupedQueue.push(entry);
        }
        if (dedupeChanged) {
            offlineTxs = dedupedQueue;
            safeStorageSet('amolnama_offline_txs', offlineTxs);
        }

        const ownedSessions = offlineSessions.filter(sess => {
            const owner = sess?.queuedByUid || sess?.data?.queuedByUid || sess?.data?.openedByUid;
            return !owner || currentUidSet().has(owner);
        });
        const ownedTxs = offlineTxs.filter(entry => queueEntryOwnedByCurrentUser(entry));
        const skippedCount = (offlineSessions.length - ownedSessions.length) + (offlineTxs.length - ownedTxs.length);

        if (ownedSessions.length === 0 && ownedTxs.length === 0) return;

        if (typeof window.showAppAlert === 'function') {
            window.showAppAlert("Syncing", `Attempting to sync ${ownedTxs.length} transactions...`);
        }

        let successCount = 0;
        let failedCount = 0;
        let oversellCount = 0;
        let conflictMessage = '';

        // 1. Sync Sessions First: create-if-absent only. An existing session
        // doc (with real opening balances/status) is never overwritten by a
        // stale offline payload (audit P1-7).
        for (const sess of ownedSessions) {
            if (!sess || !sess.id || !sess.data) continue;
            try {
                const sessRef = doc(db, 'sessions', sess.id);
                const dataToSync = { ...sess.data, openedAt: serverTimestamp() };
                delete dataToSync.queuedByUid;
                await runTransaction(db, async (txn) => {
                    const existing = await txn.get(sessRef);
                    if (!existing.exists()) txn.set(sessRef, dataToSync);
                });
                const latestSessions = safeStorageGetJson('amolnama_offline_sessions', []);
                offlineSessions = Array.isArray(latestSessions) ? latestSessions : [];
                const idx = offlineSessions.findIndex(s => s && s.id === sess.id);
                if (idx > -1) {
                    offlineSessions.splice(idx, 1);
                    safeStorageSet('amolnama_offline_sessions', offlineSessions);
                }
            } catch (e) {
                console.error("Failed to sync session:", e);
                failedCount++;
                break;
            }
        }

        if (failedCount > 0) {
            if (typeof window.showAppAlert === 'function') {
                window.showAppAlert("Sync Paused", "Stopped because the database is still locked or offline.");
            }
            if (window.updateNetworkStatus) window.updateNetworkStatus();
            return;
        }

        // 2. Sync Transactions in queued (chronological) order.
        for (const entry of ownedTxs) {
            const key = queueEntryKey(entry);
            if (!key) continue;
            // Skip if another tab already removed it.
            if (!readOfflineQueue().some(e => queueEntryKey(e) === key && queueEntryOwnedByCurrentUser(e))) continue;
            try {
                const syncedTx = entry.kind === 'recycle_sale'
                    ? await syncRecycleSaleEntry(entry)
                    : await syncGenericQueuedTx(queueEntryTx(entry));
                const remaining = removeQueueEntryByKey(key);
                successCount++;
                if (syncedTx && syncedTx.stockOversell) oversellCount++;
                invalidateAfterTxMutation(syncedTx);
                if (typeof window.renderOfflineBanner === 'function') window.renderOfflineBanner(remaining.length);
            } catch (e) {
                console.error("Failed to sync transaction during bulk sync:", e);
                failedCount++;
                const code = String(e?.code || '');
                const permanent = code.includes('permission-denied')
                    || code.includes('invalid-argument')
                    || code === 'recycle-conflict';
                if (permanent) {
                    // Quarantine poison entries so one bad record cannot
                    // block every later sale forever (review H1). Kept in a
                    // dead-letter list for manager review, never dropped.
                    if (e && e.code === 'recycle-conflict') conflictMessage = e.message;
                    const dead = safeStorageGetJson('amolnama_dead_letter_txs', []);
                    const deadList = Array.isArray(dead) ? dead : [];
                    deadList.push({ entry, errorCode: code, errorMessage: String(e?.message || ''), quarantinedAt: new Date().toISOString() });
                    safeStorageSet('amolnama_dead_letter_txs', deadList);
                    removeQueueEntryByKey(key);
                    continue;
                }
                break; // Transient failure: keep this and later entries queued.
            }
        }

        if (window.updateNetworkStatus) window.updateNetworkStatus();

        const remainingOwned = readOfflineQueue().filter(entry => queueEntryOwnedByCurrentUser(entry)).length;
        if (failedCount > 0) {
            if (typeof window.showAppAlert === 'function') {
                window.showAppAlert("Sync Paused", conflictMessage
                    ? `Synced ${successCount}. A queued recycle sale needs manager review: ${conflictMessage} It has been kept in the offline queue. Remaining: ${remainingOwned}`
                    : `Synced ${successCount}. Stopped because the database is still locked or offline. Remaining: ${remainingOwned}`);
            }
        } else if (oversellCount > 0 && typeof window.showAppAlert === 'function') {
            window.showAppAlert("Sync Complete — Manager Review Needed", `${oversellCount} offline sale(s) sold more stock than the drawer had (marked for manager review in the ledger). Please inform your manager to check stock.`);
        } else if (typeof window.showAppAlert === 'function') {
            window.showAppAlert("Sync Complete", skippedCount > 0
                ? `All your offline transactions have been securely pushed to the database! (${skippedCount} entr${skippedCount === 1 ? 'y' : 'ies'} belonging to another user kept for their login.)`
                : "All offline transactions have been securely pushed to the database!");
        }
    } finally {
        clearInterval(lockUpdater);
        try { localStorage.removeItem(syncLockKey); } catch (_) {}
        isSyncing = false;
    }
}

// ==========================================
//   EDIT, SPLIT PAYMENT, & TRASH
// ==========================================

function findTxById(list, id) {
    if (id === null || id === undefined || id === '') return null;
    const needle = String(id);
    const items = list || [];
    // Prefer globally-unique ids: numeric ids are millisecond timestamps and
    // can collide across devices (review M7).
    return items.find(t => t && ((t.docId && String(t.docId) === needle) || (t.clientTxId && String(t.clientTxId) === needle)))
        || items.find(t => t && String(t.id) === needle)
        || null;
}

function normalizeDocIdParam(docId) {
    if (!docId || docId === 'undefined' || docId === 'null') return '';
    return String(docId);
}

// --- Historical mutation lock (audit P1-12) ---
export function isHistoricalTx(tx) {
    return Boolean(tx && tx.dateStr && tx.dateStr !== getStrictDate());
}

/**
 * Gate for edit/delete/restore/permanent-delete of a transaction.
 * Today's transactions pass. Historical ones: only admin/owner/center_manager
 * (manager is blocked), and at commit time a non-empty reason is required via
 * window.prompt. With { promptForReason:false } this is a silent pre-check
 * (e.g. before opening the edit modal) that never prompts.
 * Returns { ok:true, historical, reason } or { ok:false, historical }.
 */
export function checkHistoricalMutation(tx, actionLabel = 'change', { promptForReason = true } = {}) {
    if (!isHistoricalTx(tx)) return { ok: true, historical: false, reason: null };
    if (!HISTORICAL_PRIVILEGED_ROLES.includes(AppState.currentUserRole)) {
        showAppAlert("Action Blocked", `Transactions from ${tx.dateStr} are locked. Only an Admin, Owner, or Center Manager can ${actionLabel} a historical transaction.`);
        return { ok: false, historical: true };
    }
    if (!promptForReason) return { ok: true, historical: true, reason: null };
    if (typeof window === 'undefined' || typeof window.prompt !== 'function') {
        showAppAlert("Action Blocked", "A reason is required to change a historical transaction, but no prompt is available.");
        return { ok: false, historical: true };
    }
    const reason = window.prompt(`This transaction is from ${tx.dateStr} (historical). Enter the reason for this ${actionLabel}:`);
    if (!reason || !String(reason).trim()) {
        showFlashMessage("Historical change cancelled: reason required.");
        return { ok: false, historical: true };
    }
    return { ok: true, historical: true, reason: String(reason).trim() };
}

function deskSnapshotInvalidationOp(batch, deskId) {
    if (!deskId || deskId === 'Admin' || deskId === 'null') return;
    batch.set(doc(db, 'desks', deskId), {
        closingSnapshotValid: false,
        closingSnapshotInvalidatedAt: serverTimestamp(),
        closingSnapshotInvalidatedByUid: AppState.currentUser?.uid || null
    }, { merge: true });
}

// Guard groups for mutation paths (P0-4): one group per session, entry
// replaced by entryFor(txShape). Historical mutations are privileged +
// reasoned, so floors do not block corrections of past days.
function guardGroupsForTxs(txShapes, entryFor, { historical = false, reconcile = false } = {}) {
    const bySession = new Map();
    for (const shape of txShapes) {
        if (!shape || !shape.sessionId || !shape.docId) continue;
        if (!bySession.has(shape.sessionId)) {
            bySession.set(shape.sessionId, {
                sessionId: shape.sessionId,
                deskId: shape.deskId || null,
                dateStr: shape.dateStr || null,
                newEntries: {},
                reconcile,
                allowNegativeStock: historical,
                allowNegativeCash: historical,
                allowNegativeMfs: historical
            });
        }
        bySession.get(shape.sessionId).newEntries[shape.docId] = entryFor(shape);
    }
    return [...bySession.values()];
}
const zeroGuardEntry = () => ({ t: '', s: 0, c: 0, m: 0 });

function trashAuditTombstone(tx, docId, historicalReason) {
    return {
        docId,
        clientTxId: tx?.clientTxId || null,
        id: num(tx?.id),
        receiptNo: tx?.receiptNo || null,
        name: tx?.name || null,
        type: tx?.type || null,
        amount: num(tx?.amount),
        qty: num(tx?.qty),
        payment: tx?.payment || null,
        dateStr: tx?.dateStr || null,
        deskId: tx?.deskId || null,
        sessionId: tx?.sessionId || null,
        agentId: tx?.agentId || null,
        agentName: tx?.agentName || null,
        recycleSimId: tx?.recycleSimId || null,
        deletedBy: tx?.deletedBy || null,
        deletedAt: tx?.deletedAt || null,
        permanentlyDeletedBy: AppState.userNickname || AppState.userDisplayName || null,
        permanentlyDeletedByUid: AppState.currentUser?.uid || null,
        permanentlyDeletedAt: serverTimestamp(),
        historicalPermanentDeleteReason: historicalReason || null
    };
}

// Best-effort recycle SIM revert for permanent deletion: only when the SIM
// is completed and no other live (non-deleted) sale references it.
async function planRecycleSimRevert(tx, deletingDocIds, plannedSimIds = null) {
    const simId = tx?.recycleSimId;
    if (!simId) return null;
    if (plannedSimIds) {
        if (plannedSimIds.has(simId)) return null;
        plannedSimIds.add(simId);
    }
    try {
        const simRef = doc(db, 'recycle_sims', simId);
        const simSnap = await getDoc(simRef);
        if (!simSnap.exists()) return null;
        const sim = simSnap.data() || {};
        if (sim.status !== 'completed') return null;
        const salesSnap = await getDocs(query(collection(db, 'transactions'), where('recycleSimId', '==', simId)));
        let otherLiveSale = false;
        salesSnap.forEach(d => {
            const data = d.data() || {};
            if (!data.isDeleted && !deletingDocIds.has(d.id)) otherLiveSale = true;
        });
        if (otherLiveSale) return null;
        const revertStatus = sim.previousStatus || 'arrived';
        const agentStr = AppState.userNickname || AppState.userDisplayName || 'Agent';
        return {
            ref: simRef,
            data: {
                status: revertStatus,
                completedAt: null,
                completedBy: null,
                soldBy: null,
                completedTxClientTxId: null,
                completedTxDocId: null,
                updatedBy: agentStr,
                updatedAt: serverTimestamp(),
                history: arrayUnion({
                    status: revertStatus,
                    timestamp: new Date().toISOString(),
                    by: agentStr,
                    note: `Sale transaction permanently deleted; status restored to ${revertStatus}.`,
                    txClientTxId: tx.clientTxId || null,
                    txDocId: tx.docId || null
                })
            }
        };
    } catch (e) {
        console.warn("Could not plan recycle SIM revert:", e);
        return null;
    }
}

export function isTransactionModifiable(tx, action) {
    if (!tx) return false;
    // Historical lock applies to everyone, including admin/owner deletes.
    if (!checkHistoricalMutation(tx, action, { promptForReason: false }).ok) {
        return false;
    }
    if (['admin', 'owner'].includes(AppState.currentUserRole) && action === 'delete') {
        return true;
    }

    if (tx.type === 'transfer_out' || tx.type === 'transfer_in') {
        let msg = action === 'delete' 
            ? "Remote transfers cannot be deleted via the Trash bin to prevent stock duplication. Please issue a reverse transfer from the Desk Actions menu instead." 
            : "Remote stock transfers cannot be edited. Please issue a reverse transfer from the Desk Actions menu instead.";
        showAppAlert("Action Blocked", msg);
        return false;
    }
    if (action === 'edit' && tx.type === 'adjustment') {
        showAppAlert("Action Blocked", "Cash adjustments (Drops, Floats, Expenses) cannot be edited to protect ledger integrity. Please delete the item and log it again.");
        return false;
    }
    if (tx.isOffline) {
        showAppAlert("Action Blocked", "Offline transactions cannot be modified until they are synced to the live database.");
        return false;
    }

    const isPrivileged = ['admin', 'owner', 'manager', 'center_manager'].includes(AppState.currentUserRole);
    if (!isPrivileged && tx.agentId && AppState.currentUser && tx.agentId !== AppState.currentUser.uid) {
        showAppAlert("Action Blocked", `You can only ${action} transactions that you created.`);
        return false;
    }
    return true;
}

export function setEditPaymentMethod(method = 'Cash') {
    const valid = ['Cash', 'MFS', 'Split'].includes(method) ? method : 'Cash';
    const paymentInput = document.getElementById('edit-tx-payment');
    if (paymentInput) {
        paymentInput.value = valid;
    }
    document.querySelectorAll('#modal-edit-tx [data-edit-pay]').forEach(btn => {
        const isActive = btn.getAttribute('data-edit-pay') === valid;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
    toggleEditSplitFields();
}

export function openEditTx(id) {
    let tx = findTxById(AppState.transactions, id);
    if (!tx) return;
    
    // STRICT POS PROTOCOL: Block editing of non-sale items to prevent math corruption
    if (!isTransactionModifiable(tx, 'edit')) return;

    AppState.ui.currentEditTxId = tx.id;
    const qtyEl = document.getElementById('edit-tx-qty');
    const amtEl = document.getElementById('edit-tx-amount');
    const cashEl = document.getElementById('edit-tx-cash');
    const mfsEl = document.getElementById('edit-tx-mfs');
    const notesEl = document.getElementById('edit-tx-notes');
    const metaEl = document.getElementById('edit-tx-meta');
    const nameEl = document.getElementById('edit-tx-name');
    const onboardingSection = document.getElementById('edit-tx-onboarding-section');
    const firstCallChk = document.getElementById('edit-tx-firstcall');
    const appRegChk = document.getElementById('edit-tx-appreg');
    const appRegLabel = document.getElementById('edit-tx-appreg-label');

    clearInputError(qtyEl);
    clearInputError(amtEl);
    clearInputError(cashEl);
    clearInputError(mfsEl);

    if (nameEl) nameEl.innerText = "Edit: " + tx.name;
    if (metaEl) {
        const parts = [];
        if (tx.receiptNo) parts.push(`#${tx.receiptNo}`);
        if (tx.time) parts.push(tx.time);
        if (tx.agentName) parts.push(tx.agentName);
        metaEl.innerText = parts.join(' · ');
        metaEl.style.display = parts.length > 0 ? 'block' : 'none';
    }

    const currentQty = Math.trunc(num(tx.qty)) || 1;
    const lockSingleQty = tx.type === 'ERS' || (!canSelectMultiQty(tx.name) && currentQty === 1);
    if (qtyEl) {
        qtyEl.value = currentQty;
        qtyEl.disabled = lockSingleQty;
    }
    if (amtEl) amtEl.value = num(tx.amount);
    if (notesEl) notesEl.value = tx.notes || '';

    const showOnboarding = Boolean(tx.onboarding || (tx.type === 'Item' && isSimOrMnpSale(tx.name)));
    if (onboardingSection) {
        onboardingSection.style.display = showOnboarding ? 'block' : 'none';
        if (showOnboarding) {
            const isSkitto = (tx.name || '').toLowerCase().includes('skitto');
            if (appRegLabel) appRegLabel.innerText = isSkitto ? 'Skitto App Registration' : 'MyGP Registration';
            if (firstCallChk) firstCallChk.checked = Boolean(tx.onboarding?.firstCall);
            if (appRegChk) appRegChk.checked = Boolean(tx.onboarding?.appReg);
        }
    }

    const paymentSelect = document.getElementById('edit-tx-payment');
    const splitFields = document.getElementById('edit-split-fields');
    const isSplit = tx.payment === 'Split' || (num(tx.cashAmt) > 0 && num(tx.mfsAmt) > 0);
    const resolvedMethod = isSplit ? 'Split' : (tx.payment === 'MFS' ? 'MFS' : 'Cash');

    if (paymentSelect) paymentSelect.value = resolvedMethod;
    document.querySelectorAll('#modal-edit-tx [data-edit-pay]').forEach(btn => {
        const isActive = btn.getAttribute('data-edit-pay') === resolvedMethod;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });

    if (splitFields) {
        if (resolvedMethod === 'Split') {
            splitFields.style.display = 'flex';
            if (cashEl) cashEl.value = num(tx.cashAmt);
            if (mfsEl) mfsEl.value = num(tx.mfsAmt);
        } else {
            splitFields.style.display = 'none';
            if (cashEl) cashEl.value = resolvedMethod === 'Cash' ? num(tx.amount) : 0;
            if (mfsEl) mfsEl.value = resolvedMethod === 'MFS' ? num(tx.amount) : 0;
        }
    }
    if (paymentSelect && paymentSelect.tagName === 'SELECT') {
        refreshCustomDropdowns(paymentSelect);
    }

    openModal('modal-edit-tx');
    
    setTimeout(() => {
        const targetFocusEl = lockSingleQty ? amtEl : qtyEl;
        if (targetFocusEl && !targetFocusEl.disabled) {
            targetFocusEl.focus();
            if (typeof targetFocusEl.select === 'function') targetFocusEl.select();
        }
    }, 100);
}

export function toggleEditSplitFields() {
    const paymentEl = document.getElementById('edit-tx-payment');
    const splitFields = document.getElementById('edit-split-fields');
    const amtEl = document.getElementById('edit-tx-amount');
    const cashEl = document.getElementById('edit-tx-cash');
    const mfsEl = document.getElementById('edit-tx-mfs');
    if (!paymentEl || !splitFields) return;

    const method = paymentEl.value;
    document.querySelectorAll('#modal-edit-tx [data-edit-pay]').forEach(btn => {
        const isActive = btn.getAttribute('data-edit-pay') === method;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });

    if (method === 'Split') {
        splitFields.style.display = 'flex';
        const total = num(amtEl?.value);
        const curCash = num(cashEl?.value);
        const curMfs = num(mfsEl?.value);
        if (Math.abs((curCash + curMfs) - total) > 0.01 || (curCash === 0 && curMfs === 0 && total > 0)) {
            if (cashEl) cashEl.value = total;
            if (mfsEl) mfsEl.value = 0;
        }
    } else {
        splitFields.style.display = 'none';
    }
}

export function autoCalcEditTotal() {
    let tx = findTxById(AppState.transactions, AppState.ui.currentEditTxId);
    if (!tx) return;
    if (tx.type === 'ERS') return;
         
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === tx.name);
    let unitPrice = catItem ? num(catItem.price) : (num(tx.qty) > 0 ? (num(tx.amount) / num(tx.qty)) : 0);
    let newQty = Math.trunc(num(document.getElementById('edit-tx-qty')?.value));

    const amtEl = document.getElementById('edit-tx-amount');
    if (amtEl) amtEl.value = roundMoney(unitPrice * newQty);
    updateSplitTotal();
}

export function updateSplitTotal() {
    const paymentVal = document.getElementById('edit-tx-payment')?.value;
    if (paymentVal !== 'Split') return;

    let totalAmount = num(document.getElementById('edit-tx-amount')?.value);
    let cashInput = document.getElementById('edit-tx-cash');
    let mfsInput = document.getElementById('edit-tx-mfs');
    if (!cashInput || !mfsInput) return;

    if (typeof document !== 'undefined' && document.activeElement === mfsInput) {
        let mfsAmt = num(mfsInput.value);
        cashInput.value = roundMoney(Math.max(0, totalAmount - mfsAmt));
    } else {
        let cashAmt = num(cashInput.value);
        mfsInput.value = roundMoney(Math.max(0, totalAmount - cashAmt));
    }
}

export function cancelTxEdit() {
    AppState.ui.currentEditTxId = null;
    closeModal('modal-edit-tx');
}

export async function saveTxEdit() {
    if (!AppState.currentUser) return;
    if (isSaving) return;
    isSaving = true;

    const submitBtn = document.querySelector('#modal-edit-tx .btn-primary-full');
    let tx = null;
    let prevSnapshot = null;

    try {
        tx = findTxById(AppState.transactions, AppState.ui.currentEditTxId);
        if (!tx) return;
        // Re-check modifiability + historical lock at commit time (P1-12).
        if (!isTransactionModifiable(tx, 'edit')) return;
        const historicalCheck = checkHistoricalMutation(tx, 'edit');
        if (!historicalCheck.ok) return;

        const qtyEl = document.getElementById('edit-tx-qty');
        const amtEl = document.getElementById('edit-tx-amount');
        const cashEl = document.getElementById('edit-tx-cash');
        const mfsEl = document.getElementById('edit-tx-mfs');
        const notesEl = document.getElementById('edit-tx-notes');
        const onboardingSection = document.getElementById('edit-tx-onboarding-section');
        const firstCallChk = document.getElementById('edit-tx-firstcall');
        const appRegChk = document.getElementById('edit-tx-appreg');

        clearInputError(qtyEl);
        clearInputError(amtEl);
        clearInputError(cashEl);
        clearInputError(mfsEl);

        const rawQty = String(qtyEl?.value ?? '').trim();
        const newQty = rawQty === '' ? NaN : Number(rawQty);
        const rawAmt = String(amtEl?.value ?? '').trim();
        const newAmountRaw = rawAmt === '' ? NaN : Number(rawAmt);
        const newAmount = !Number.isFinite(newAmountRaw) ? NaN : roundMoney(newAmountRaw);
             
        if (!Number.isFinite(newQty) || !Number.isInteger(newQty) || newQty < 1 || newQty > MAX_TX_QTY) {
            markInputError(qtyEl);
            showAppAlert("Invalid Edit", `Quantity must be a whole number between 1 and ${MAX_TX_QTY.toLocaleString('en-IN')}.`);
            return;
        }
        if (!Number.isFinite(newAmount) || newAmount < 0 || newAmount > MAX_TX_AMOUNT) {
            markInputError(amtEl);
            showAppAlert("Invalid Edit", `Total Tk must be between 0 and ${MAX_TX_AMOUNT.toLocaleString('en-IN')}.`);
            return;
        }
        if (tx.type === 'ERS' && newAmount <= 0) {
            markInputError(amtEl);
            showAppAlert("Invalid Edit", "ERS Flexiload amount must be greater than 0 Tk.");
            return;
        }

        // Sanity-confirm amounts that diverge from catalog price x qty (P2-7).
        if (tx.type !== 'ERS') {
            const catItemForPrice = Object.values(AppState.globalCatalog).find(c => c.name === tx.name);
            const catalogPrice = catItemForPrice ? Number(catItemForPrice.price) : NaN;
            if (Number.isFinite(catalogPrice) && catalogPrice > 0) {
                const expectedAmount = roundMoney(catalogPrice * newQty);
                if (Math.abs(newAmount - expectedAmount) > 0.01
                    && typeof window !== 'undefined' && typeof window.confirm === 'function'
                    && !window.confirm(`Total ${newAmount} Tk differs from catalog price ${catalogPrice} Tk x ${newQty} = ${expectedAmount} Tk. Save anyway?`)) {
                    return;
                }
            }
        }

        let method = document.getElementById('edit-tx-payment')?.value || 'Cash';
        if (!['Cash', 'MFS', 'Split'].includes(method)) method = 'Cash';

        let finalCash = 0, finalMfs = 0;
        let diff = newQty - (Math.trunc(num(tx.qty)) || 1);
         
        const affectsMyDrawerStock = !tx.sessionId || txBelongsToDeskOnDate(tx, {
            deskId: AppState.currentDeskId,
            sessionId: AppState.currentSessionId,
            dateStr: getStrictDate()
        });
        if (diff > 0 && affectsMyDrawerStock && !passStockFirewall(tx.name, diff)) {
            return;
        }
        
        if (method === 'Cash') {
            finalCash = newAmount;
        } else if (method === 'MFS') {
            finalMfs = newAmount;
        } else if (method === 'Split') {
            const rawCash = String(cashEl?.value ?? '').trim();
            const rawMfs = String(mfsEl?.value ?? '').trim();
            finalCash = rawCash === '' ? 0 : Number(rawCash);
            finalMfs = rawMfs === '' ? 0 : Number(rawMfs);
            if (!Number.isFinite(finalCash) || !Number.isFinite(finalMfs) || finalCash < 0 || finalMfs < 0) {
                markInputError(!Number.isFinite(finalCash) || finalCash < 0 ? cashEl : mfsEl);
                showAppAlert("Invalid Split", "Cash and MFS portions cannot be negative.");
                return;
            }
            if (Math.abs((roundMoney(finalCash) + roundMoney(finalMfs)) - newAmount) > 0.01) {
                markInputError(cashEl);
                markInputError(mfsEl);
                showAppAlert("Error", "Cash + MFS must equal Total Tk.");
                return;
            }
            // Exact split (P2-6): cash + mfs === amount after rounding.
            finalCash = roundMoney(finalCash);
            finalMfs = roundMoney(newAmount - finalCash);
            if (finalMfs < 0) {
                markInputError(cashEl);
                showAppAlert("Invalid Split", "Cash portion cannot exceed Total Tk.");
                return;
            }
        }

        const nextNotes = notesEl ? notesEl.value.trim() : (tx.notes || '');
        const hasOnboardingEditor = Boolean(
            onboardingSection && onboardingSection.style.display !== 'none' && firstCallChk && appRegChk
        );
        const nextOnboarding = hasOnboardingEditor
            ? { firstCall: Boolean(firstCallChk.checked), appReg: Boolean(appRegChk.checked) }
            : tx.onboarding;

        // Resolve Firestore docId if optimistic entry was just written
        if (!tx.docId) {
            try {
                const lookupSnap = await getDocs(query(collection(db, 'transactions'), where('id', '==', tx.id)));
                if (!lookupSnap.empty) {
                    tx.docId = lookupSnap.docs[0].id;
                    tx.isPending = false;
                }
            } catch (_) {}
        }

        if (!tx.docId) {
            showAppAlert("Sync Pending", "This transaction is still syncing to the cloud. Please try again in a moment.");
            return;
        }
        
        let prevTxState = {
            editId: generateUuid(),
            qty: num(tx.qty), amount: num(tx.amount), payment: tx.payment, cashAmt: num(tx.cashAmt), mfsAmt: num(tx.mfsAmt),
            notes: tx.notes || '',
            newValues: {
                qty: newQty, amount: newAmount, payment: method, cashAmt: finalCash, mfsAmt: finalMfs, notes: nextNotes,
                ...(nextOnboarding !== undefined ? { onboarding: nextOnboarding } : {})
            },
            ...(historicalCheck.historical ? { historicalEditReason: historicalCheck.reason } : {}),
            editedAt: new Date().toISOString(), editedBy: AppState.userNickname || AppState.userDisplayName, editedByUid: AppState.currentUser.uid
        };
        let updatedEditHistory = Array.isArray(tx.editHistory) ? [...tx.editHistory, prevTxState] : [prevTxState];
        
        prevSnapshot = {
            qty: tx.qty,
            amount: tx.amount,
            payment: tx.payment,
            cashAmt: tx.cashAmt,
            mfsAmt: tx.mfsAmt,
            notes: tx.notes,
            onboarding: tx.onboarding ? { ...tx.onboarding } : undefined,
            isEdited: tx.isEdited,
            editHistory: Array.isArray(tx.editHistory) ? [...tx.editHistory] : undefined,
            historicalEditReason: tx.historicalEditReason
        };

        setButtonLoading(submitBtn, true, 'Updating...');

        // --- OPTIMISTIC LOCAL UPDATE ---
        tx.qty = newQty;
        tx.amount = newAmount;
        tx.payment = method;
        tx.cashAmt = finalCash;
        tx.mfsAmt = finalMfs;
        tx.notes = nextNotes;
        if (nextOnboarding !== undefined) tx.onboarding = nextOnboarding;
        tx.isEdited = true;
        tx.editHistory = updatedEditHistory;
        if (historicalCheck.historical) tx.historicalEditReason = historicalCheck.reason;

        const targetDeskId = tx.deskId || AppState.currentDeskId;
        if (targetDeskId && typeof window.renderDeskDashboard === 'function') window.renderDeskDashboard(targetDeskId);
        if (typeof window.renderPersonalReport === 'function') window.renderPersonalReport();
        if (typeof window.renderAppUI === 'function') window.renderAppUI();

        const updatePayload = {
            qty: newQty,
            amount: newAmount,
            payment: method,
            cashAmt: finalCash,
            mfsAmt: finalMfs,
            notes: nextNotes,
            isEdited: true,
            // arrayUnion (P2-9): concurrent editors append, never clobber.
            editHistory: arrayUnion(prevTxState),
            ...(historicalCheck.historical ? {
                historicalEditReason: historicalCheck.reason,
                historicalEditedByUid: AppState.currentUser.uid,
                historicalEditedAt: serverTimestamp()
            } : {})
        };
        if (nextOnboarding !== undefined) {
            updatePayload.onboarding = nextOnboarding;
        }

        // --- FIRESTORE UPDATE (guarded, P0-4) ---
        // Entry replacement is checked against the session guard so an
        // edit cannot quietly oversell or overdraw the drawer.
        const editedTxShape = { ...tx, qty: newQty, amount: newAmount, payment: method, cashAmt: finalCash, mfsAmt: finalMfs, isDeleted: false };
        const editGroup = guardGroupForTx(
            { ...tx, docId: tx.docId },
            guardEntryForTx(editedTxShape),
            { reconcile: true, allowNegativeStock: historicalCheck.historical, allowNegativeCash: historicalCheck.historical, allowNegativeMfs: historicalCheck.historical }
        );
        await runGuardedMutation({
            groups: editGroup ? [editGroup] : [],
            write: (txn) => {
                txn.update(doc(db, 'transactions', tx.docId), updatePayload);
                if (historicalCheck.historical && tx.deskId) {
                    if (tx.deskId !== 'Admin' && tx.deskId !== 'null') {
                        txn.set(doc(db, 'desks', tx.deskId), {
                            closingSnapshotValid: false,
                            closingSnapshotInvalidatedAt: serverTimestamp(),
                            closingSnapshotInvalidatedByUid: AppState.currentUser?.uid || null
                        }, { merge: true });
                    }
                }
            }
        });
        invalidateAfterTxMutation(tx);
        AppState.needsRender.floor = true;
        if (typeof document !== 'undefined' && document.getElementById('tab-floor')?.classList.contains('active') && typeof window.renderLiveFloorTab === 'function') {
            window.renderLiveFloorTab();
        }
        showFlashMessage(navigator.onLine ? `${tx.name} Updated!` : "Offline: Edit queued");
        closeModal('modal-edit-tx');
        AppState.ui.currentEditTxId = null;
    } catch (e) {
        if (tx && prevSnapshot) {
            tx.qty = prevSnapshot.qty;
            tx.amount = prevSnapshot.amount;
            tx.payment = prevSnapshot.payment;
            tx.cashAmt = prevSnapshot.cashAmt;
            tx.mfsAmt = prevSnapshot.mfsAmt;
            tx.notes = prevSnapshot.notes;
            if (prevSnapshot.onboarding !== undefined) tx.onboarding = prevSnapshot.onboarding;
            else delete tx.onboarding;
            tx.isEdited = prevSnapshot.isEdited;
            if (prevSnapshot.editHistory !== undefined) tx.editHistory = prevSnapshot.editHistory;
            else delete tx.editHistory;
            if (prevSnapshot.historicalEditReason !== undefined) tx.historicalEditReason = prevSnapshot.historicalEditReason;
            else delete tx.historicalEditReason;

            const targetDeskId = tx.deskId || AppState.currentDeskId;
            if (targetDeskId && typeof window.renderDeskDashboard === 'function') window.renderDeskDashboard(targetDeskId);
            if (typeof window.renderPersonalReport === 'function') window.renderPersonalReport();
            if (typeof window.renderAppUI === 'function') window.renderAppUI();
        }
        const errMsg = isStockGuardError(e)
            ? `Insufficient stock/cash for this edit: ${e.message} The edit was NOT saved.`
            : e?.code === 'permission-denied'
            ? "Permission Denied: Only managers, admins, or the agent who logged this transaction can edit it."
            : "Could not save edit to database. Please check your connection and try again.";
        showAppAlert("Save Failed", errMsg);
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(submitBtn, false);
    }
}

export function deleteTransaction(docId, localId) {
    if (!AppState.currentUser) return;

    const resolvedDocId = normalizeDocIdParam(docId);
    let tx = (resolvedDocId && AppState.transactions.find(t => t.docId === resolvedDocId)) || findTxById(AppState.transactions, localId);
    if (tx && !isTransactionModifiable(tx, 'delete')) return;
    const finalDocId = resolvedDocId || tx?.docId || '';

    showAppAlert("Delete Item", tx && tx.transferGroupId ? "This is a transfer. Deleting it will delete both sending and receiving sides. Proceed?" : "Are you sure you want to move this transaction to the trash?", true, async () => {
        if (isSaving) return;
        // Historical lock re-checked at commit time, with reason (P1-12).
        const historicalCheck = tx ? checkHistoricalMutation(tx, 'delete') : { ok: true, historical: false, reason: null };
        if (!historicalCheck.ok) return;
        isSaving = true;

        let nowStr = new Date().toString();
        let agentStr = AppState.userNickname || AppState.userDisplayName;
        const deletePayload = {
            isDeleted: true, deletedBy: agentStr, deletedByUid: AppState.currentUser.uid, deletedAt: nowStr,
            ...(historicalCheck.historical ? { historicalDeleteReason: historicalCheck.reason } : {})
        };

        if (tx) {
            tx.isDeleted = true;
            if (historicalCheck.historical) tx.historicalDeleteReason = historicalCheck.reason;
        }
        const targetDeskId = tx?.deskId || AppState.currentDeskId;
        renderTxViews(targetDeskId);

        let resolvedFinalDocId = finalDocId;
        if (!resolvedFinalDocId && tx) {
            try {
                const lookupSnap = await getDocs(query(collection(db, 'transactions'), where('id', '==', tx.id)));
                if (!lookupSnap.empty) {
                    resolvedFinalDocId = lookupSnap.docs[0].id;
                    tx.docId = resolvedFinalDocId;
                    tx.isPending = false;
                }
            } catch (_) {}
        }

        if (resolvedFinalDocId) {
            try {
                if (tx && tx.transferGroupId) {
                    const groupSnap = await getDocs(query(collection(db, 'transactions'), where('transferGroupId', '==', tx.transferGroupId)));
                    const deskIds = new Set();
                    const shapes = [];
                    groupSnap.forEach(tDoc => {
                        const data = { ...(tDoc.data() || {}), docId: tDoc.id };
                        shapes.push(data);
                        if (data.deskId) deskIds.add(data.deskId);
                        let localTx = AppState.transactions.find(t => t.docId === tDoc.id);
                        if (localTx) localTx.isDeleted = true;
                    });
                    await runGuardedMutation({
                        groups: guardGroupsForTxs(shapes, zeroGuardEntry, { historical: historicalCheck.historical }),
                        write: (txn) => {
                            shapes.forEach(shape => txn.update(doc(db, 'transactions', shape.docId), deletePayload));
                            if (historicalCheck.historical) deskIds.forEach(d => deskSnapshotInvalidationOp(txn, d));
                        }
                    });
                } else {
                    const shape = { ...(tx || {}), docId: resolvedFinalDocId };
                    await runGuardedMutation({
                        groups: guardGroupsForTxs([shape], zeroGuardEntry, { historical: historicalCheck.historical }),
                        write: (txn) => {
                            txn.update(doc(db, 'transactions', resolvedFinalDocId), deletePayload);
                            if (historicalCheck.historical && tx?.deskId) deskSnapshotInvalidationOp(txn, tx.deskId);
                        }
                    });
                }
                if (tx) invalidateAfterTxMutation(tx);

                // Recycle SIM sale trashed: revert SIM to previous status
                // (unless another live sale still references it).
                if (tx && (tx.recycleSimId || tx.isRecycleSale || tx.name === 'Recycle SIM' || tx.notes?.includes('Recycle SIM:'))) {
                    try {
                        let targetSimId = tx.recycleSimId;
                        if (!targetSimId && tx.notes) {
                            const match = tx.notes.match(/Recycle SIM:\s*(01[3-9]\d{8})/);
                            if (match && match[1]) {
                                const qSnap = await getDocs(query(collection(db, 'recycle_sims'), where('recycledNumber', '==', match[1])));
                                if (!qSnap.empty) targetSimId = qSnap.docs[0].id;
                            }
                        }
                        if (targetSimId) {
                            const simRef = doc(db, 'recycle_sims', targetSimId);
                            const simSnap = await getDoc(simRef);
                            if (simSnap.exists()) {
                                const simData = simSnap.data() || {};
                                if (simData.status === 'completed') {
                                    let otherLiveSale = false;
                                    if (tx.recycleSimId) {
                                        const salesSnap = await getDocs(query(collection(db, 'transactions'), where('recycleSimId', '==', targetSimId)));
                                        salesSnap.forEach(d => {
                                            const data = d.data() || {};
                                            if (!data.isDeleted && d.id !== resolvedFinalDocId) otherLiveSale = true;
                                        });
                                    }
                                    if (!otherLiveSale) {
                                        const revertStatus = simData.previousStatus || 'arrived';
                                        await updateDoc(simRef, {
                                            status: revertStatus,
                                            completedAt: null,
                                            completedBy: null,
                                            soldBy: null,
                                            completedTxClientTxId: null,
                                            completedTxDocId: null,
                                            updatedBy: agentStr,
                                            updatedAt: serverTimestamp(),
                                            history: arrayUnion({
                                                status: revertStatus,
                                                timestamp: new Date().toISOString(),
                                                by: agentStr,
                                                note: `Sale transaction deleted from ledger; status restored to ${revertStatus}.`,
                                                txClientTxId: tx.clientTxId || null,
                                                txDocId: resolvedFinalDocId
                                            })
                                        });
                                    }
                                }
                            }
                        }
                    } catch (revertErr) {
                        console.warn("Could not revert recycle SIM status on tx deletion:", revertErr);
                    }
                }

                showFlashMessage(isOnline() ? "Moved to Trash!" : "Offline: Trash queued");
            } catch(e) {
                if (tx) tx.isDeleted = false;
                renderTxViews(targetDeskId);
                showAppAlert("Delete Failed", "Could not move to trash.");
                console.error(e);
            } finally {
                isSaving = false;
            }
        } else {
            if (tx) tx.isDeleted = false;
            renderTxViews(targetDeskId);
            showAppAlert("Sync Pending", "This transaction is still syncing to the cloud. Please try again in a moment.");
            isSaving = false;
        }
    }, "Move to Trash");
}

export function openTrash() { renderTrash(); openModal('modal-trash'); }

export function renderTrash() {
    const canPermanentlyDelete = ['admin', 'owner'].includes(AppState.currentUserRole);
    const visibleTrash = AppState.trashTransactions || [];
    const emptyTrashBtn = document.getElementById('btn-empty-trash');
    if (emptyTrashBtn) {
        emptyTrashBtn.style.display = canPermanentlyDelete ? '' : 'none';
        emptyTrashBtn.textContent = `Empty All (${visibleTrash.length})`;
    }

    let html = '';
    if (visibleTrash.length === 0) html = '<div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg><p>Trash is empty</p><span>Deleted transactions stay here until an admin permanently deletes them.</span></div>';
    else {
        [...visibleTrash].sort((a, b) => num(b?.id) - num(a?.id)).forEach(tx => {
            let safeDocId = tx.docId ? `'${escapeJsSingleQuote(tx.docId)}'` : `null`;
            let safeLocalId = `'${escapeJsSingleQuote(String(tx.id ?? ''))}'`;
            const permDeleteBtnHtml = canPermanentlyDelete ? `
                            <button type="button" class="btn-outline" style="padding:6px 12px; font-size:0.85rem; height:auto; color: var(--danger-text); border-color: var(--danger-border); gap: 6px; background: var(--danger-bg);" onclick="permanentlyDeleteTx(${safeDocId}, ${safeLocalId})">
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg> Delete
                            </button>` : '';
            html += `
                <div style="border:1px solid var(--border-color); padding:12px; margin-bottom:8px; border-radius:8px; background: var(--surface-color);">
                    <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                        <strong style="color: var(--text-primary); text-decoration: line-through;">${num(tx.qty)}x ${escapeHtml(tx.name)}</strong>
                        <span class="tabular-nums" style="font-weight:bold; color: var(--danger-text);">${num(tx.amount)} Tk</span>
                    </div>
                    <div style="font-size:0.8rem; color:var(--text-secondary); margin-bottom:4px;">${escapeHtml(tx.dateStr || '')} ${escapeHtml(tx.time || '')} | ${escapeHtml(tx.agentName || 'Unknown agent')}${tx.deletedBy ? ` | Deleted by ${escapeHtml(tx.deletedBy)}` : ''}</div>
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <span style="font-size:0.8rem; color:var(--text-secondary);">${escapeHtml(tx.payment || '')}</span>
                        <div style="display:flex; gap: 8px;">
                            <button type="button" class="btn-outline" style="padding:6px 12px; font-size:0.85rem; height:auto; color: var(--success-text); border-color: var(--success-border); gap: 6px;" onclick="restoreTx(${safeDocId}, ${safeLocalId})">
                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg> Restore
                            </button>
                            ${permDeleteBtnHtml}
                        </div>
                    </div>
                </div>
            `;
        });
    }
    const trashLogEl = document.getElementById('trash-log');
    if (trashLogEl) trashLogEl.innerHTML = html;
}

export async function restoreTx(docId, localId) {
    if (!AppState.currentUser) return;
    if (isSaving) return;

    const resolvedDocId = normalizeDocIdParam(docId);
    let tx = (resolvedDocId && AppState.trashTransactions.find(t => t.docId === resolvedDocId)) || findTxById(AppState.trashTransactions, localId);
    const finalDocId = resolvedDocId || tx?.docId || '';
    if (!finalDocId || !tx) return;

    // Ownership + historical lock re-checked at commit time (P1-12).
    // (Not isTransactionModifiable: restoring a transfer pair is allowed.)
    const isPrivilegedRestore = ['admin', 'owner', 'manager', 'center_manager'].includes(AppState.currentUserRole);
    if (!isPrivilegedRestore && tx.transferGroupId) {
        showAppAlert("Action Blocked", "Transfer pairs can only be restored by a manager or admin. Please ask your manager.");
        return;
    }
    if (!isPrivilegedRestore && tx.agentId && tx.agentId !== AppState.currentUser.uid) {
        showAppAlert("Action Blocked", "You can only restore transactions that you created.");
        return;
    }
    if (tx.isOffline) {
        showAppAlert("Action Blocked", "Offline transactions cannot be modified until they are synced to the live database.");
        return;
    }
    if (!tx.transferGroupId && !passStockFirewall(tx.name, num(tx.qty))) return;
    const historicalCheck = checkHistoricalMutation(tx, 'restore');
    if (!historicalCheck.ok) return;

    isSaving = true;
    let nowStr = new Date().toString();
    let agentStr = AppState.userNickname || AppState.userDisplayName;
    const restorePayload = {
        isDeleted: false, isRestored: true, restoredBy: agentStr, restoredByUid: AppState.currentUser.uid, restoredAt: nowStr,
        ...(historicalCheck.historical ? { historicalRestoreReason: historicalCheck.reason } : {})
    };

    try {
        if (tx.transferGroupId) {
            const groupSnap = await getDocs(query(collection(db, 'transactions'), where('transferGroupId', '==', tx.transferGroupId)));
            for (const tDoc of groupSnap.docs) {
                const tData = tDoc.data();
                if (tData.type === 'transfer_out' && !passStockFirewall(tData.name, num(tData.qty))) {
                    return;
                }
            }
            const deskIds = new Set();
            const shapes = [];
            groupSnap.forEach(tDoc => {
                const data = { ...(tDoc.data() || {}), docId: tDoc.id, isDeleted: false };
                shapes.push(data);
                if (data.deskId) deskIds.add(data.deskId);
                let localTx = AppState.trashTransactions.find(t => t.docId === tDoc.id);
                if (localTx) localTx.isDeleted = false;
            });
            await runGuardedMutation({
                groups: guardGroupsForTxs(shapes, (shape) => guardEntryForTx(shape), { historical: historicalCheck.historical, reconcile: true }),
                write: (txn) => {
                    shapes.forEach(shape => txn.update(doc(db, 'transactions', shape.docId), restorePayload));
                    if (historicalCheck.historical) deskIds.forEach(d => deskSnapshotInvalidationOp(txn, d));
                }
            });
            showFlashMessage(isOnline() ? "Transfer Restored!" : "Offline: Restore queued");
        } else {
            if (!passStockFirewall(tx.name, num(tx.qty))) {
                return;
            }
            let simRestoreUpdate = null;

            // Mirror recycle SIM: restoring the sale re-completes the SIM
            // when it is back in arrived/scheduled (audit P1-11).
            if (tx.recycleSimId) {
                try {
                    const simRef = doc(db, 'recycle_sims', tx.recycleSimId);
                    const simSnap = await getDoc(simRef);
                    if (simSnap.exists()) {
                        const sim = simSnap.data() || {};
                        if (sim.status === 'arrived' || sim.status === 'scheduled') {
                            simRestoreUpdate = { ref: simRef, data: {
                                status: 'completed',
                                previousStatus: sim.status,
                                completedAt: serverTimestamp(),
                                completedBy: agentStr,
                                soldBy: agentStr,
                                updatedBy: agentStr,
                                updatedById: AppState.currentUser.uid,
                                updatedAt: serverTimestamp(),
                                completedTxClientTxId: tx.clientTxId || null,
                                completedTxDocId: finalDocId,
                                history: arrayUnion({
                                    status: 'completed',
                                    timestamp: new Date().toISOString(),
                                    by: agentStr,
                                    note: 'Sale transaction restored from trash; SIM re-completed.',
                                    txClientTxId: tx.clientTxId || null,
                                    txDocId: finalDocId
                                })
                            } };
                        }
                    }
                } catch (simErr) {
                    console.warn("Could not mirror recycle SIM on restore:", simErr);
                }
            }
            const restoreShape = { ...tx, docId: finalDocId, isDeleted: false };
            await runGuardedMutation({
                groups: guardGroupsForTxs([restoreShape], (shape) => guardEntryForTx(shape), { historical: historicalCheck.historical, reconcile: true }),
                write: (txn) => {
                    txn.update(doc(db, 'transactions', finalDocId), restorePayload);
                    if (historicalCheck.historical) deskSnapshotInvalidationOp(txn, tx.deskId);
                    if (simRestoreUpdate) txn.update(simRestoreUpdate.ref, simRestoreUpdate.data);
                }
            });
            tx.isDeleted = false;
            showFlashMessage(isOnline() ? `${tx.name} Restored!` : "Offline: Restore queued");
        }
        invalidateAfterTxMutation(tx);
        setTimeout(() => { renderTrash(); if (AppState.trashTransactions.length === 0) closeModal('modal-trash'); }, 500);
    } catch (e) {
        showAppAlert("Restore Failed", isStockGuardError(e)
            ? `Insufficient stock/cash to restore: ${e.message}`
            : "Could not restore. Please check your connection.");
        console.error("Restore error:", e);
    } finally {
        isSaving = false;
    }
}

export function permanentlyDeleteTx(docId, localId) {
    if (!['admin', 'owner'].includes(AppState.currentUserRole)) {
        showAppAlert("Access Denied", "Only an Admin or System Owner can permanently delete transactions.");
        return;
    }
    const resolvedDocId = normalizeDocIdParam(docId);
    let tx = (resolvedDocId && AppState.trashTransactions.find(t => t.docId === resolvedDocId)) || findTxById(AppState.trashTransactions, localId);
    const finalDocId = resolvedDocId || tx?.docId || '';
    if (tx && !checkHistoricalMutation(tx, 'permanently delete', { promptForReason: false }).ok) return;
    showAppAlert("Permanent Delete", tx && tx.transferGroupId ? "This is a transfer. Permanently deleting it will erase both sides forever. Proceed?" : "This transaction will be permanently erased. This cannot be undone.", true, async () => {
        if (isSaving) return;
        const historicalCheck = tx ? checkHistoricalMutation(tx, 'permanently delete') : { ok: true, historical: false, reason: null };
        if (!historicalCheck.ok) return;
        if (!finalDocId) return;
        isSaving = true;
        try {
            const deletingDocIds = new Set();
            const deskIds = new Set();
            const txsToDelete = [];
            if (tx && tx.transferGroupId) {
                const groupSnap = await getDocs(query(collection(db, 'transactions'), where('transferGroupId', '==', tx.transferGroupId)));
                groupSnap.forEach(tDoc => {
                    deletingDocIds.add(tDoc.id);
                    const data = { ...(tDoc.data() || {}), docId: tDoc.id };
                    txsToDelete.push(data);
                    if (data.deskId) deskIds.add(data.deskId);
                });
            } else {
                deletingDocIds.add(finalDocId);
                txsToDelete.push(tx || { docId: finalDocId });
                if (tx?.deskId) deskIds.add(tx.deskId);
            }
            const plannedSimIds = new Set();
            const simReverts = [];
            for (const delTx of txsToDelete) {
                const simRevert = await planRecycleSimRevert(delTx, deletingDocIds, plannedSimIds);
                if (simRevert) simReverts.push(simRevert);
            }
            await runGuardedMutation({
                groups: guardGroupsForTxs(txsToDelete, zeroGuardEntry, { historical: true }),
                write: (txn) => {
                    for (const delTx of txsToDelete) {
                        txn.delete(doc(db, 'transactions', delTx.docId));
                        txn.set(doc(db, 'trash_audit', delTx.docId), trashAuditTombstone(delTx, delTx.docId, historicalCheck.reason));
                    }
                    simReverts.forEach(r => txn.update(r.ref, r.data));
                    if (historicalCheck.historical) deskIds.forEach(d => deskSnapshotInvalidationOp(txn, d));
                }
            });
            if (tx) invalidateAfterTxMutation(tx);
            AppState.trashTransactions = AppState.trashTransactions.filter(t => !deletingDocIds.has(t.docId));
            renderTrash();
            showFlashMessage(isOnline() ? "Permanently Deleted!" : "Offline: Delete queued");
        } catch (e) {
            showAppAlert("Delete Failed", "Could not permanently delete.");
            console.error(e);
        } finally {
            isSaving = false;
        }
    }, "Delete Forever");
}

export async function emptyTrash() {
    if (!['admin', 'owner'].includes(AppState.currentUserRole)) {
        showAppAlert("Access Denied", "Only an Admin or System Owner can permanently empty the trash.");
        return;
    }
    // Only the visible trash items are emptied, and the count is labelled.
    const visibleItems = (AppState.trashTransactions || []).filter(t => t && t.docId);
    if (visibleItems.length === 0) return;
    const hasHistorical = visibleItems.some(t => isHistoricalTx(t));
    if (hasHistorical && !HISTORICAL_PRIVILEGED_ROLES.includes(AppState.currentUserRole)) {
        showAppAlert("Action Blocked", "Trash contains historical transactions that your role cannot permanently delete.");
        return;
    }
    showAppAlert("Empty Trash", `Are you sure you want to permanently delete ${visibleItems.length} visible item${visibleItems.length === 1 ? '' : 's'} in the trash?`, true, async () => {
        if (isSaving) return;
        // One reason covers the whole historical empty (P1-12).
        let historicalReason = null;
        if (hasHistorical) {
            const check = checkHistoricalMutation(visibleItems.find(t => isHistoricalTx(t)), 'empty trash');
            if (!check.ok) return;
            historicalReason = check.reason;
        }
        isSaving = true;
        try {
            const deletingDocIds = new Set(visibleItems.map(t => t.docId));
            const ops = [];
            const deskIds = new Set();
            const plannedSimIds = new Set();
            for (const tx of visibleItems) {
                ops.push(batch => batch.delete(doc(db, 'transactions', tx.docId)));
                ops.push(batch => batch.set(doc(db, 'trash_audit', tx.docId), trashAuditTombstone(tx, tx.docId, historicalReason)));
                if (isHistoricalTx(tx) && tx.deskId) deskIds.add(tx.deskId);
                const simRevert = await planRecycleSimRevert(tx, deletingDocIds, plannedSimIds);
                if (simRevert) ops.push(batch => batch.update(simRevert.ref, simRevert.data));
            }
            if (hasHistorical) {
                deskIds.forEach(d => ops.push(batch => deskSnapshotInvalidationOp(batch, d)));
            }
            // Chunked batches of at most 400 operations (Firestore limit 500).
            for (let start = 0; start < ops.length; start += 400) {
                const batch = writeBatch(db);
                ops.slice(start, start + 400).forEach(op => op(batch));
                await batch.commit();
            }
            try {
                await runGuardedMutation({
                    groups: guardGroupsForTxs(visibleItems, zeroGuardEntry, { historical: true }),
                    write: () => {}
                });
            } catch (guardErr) {
                console.warn('Guard cleanup after empty trash failed (entries already zero for trashed txs):', guardErr);
            }
            visibleItems.forEach(tx => invalidateAfterTxMutation(tx));
            AppState.trashTransactions = AppState.trashTransactions.filter(t => !deletingDocIds.has(t.docId));
            renderTrash();
            closeModal('modal-trash');
            showFlashMessage(`Trash Emptied (${visibleItems.length})!`);
        } catch (e) {
            showAppAlert("Error", "Failed to empty trash completely. Check connection.");
            console.error("Error emptying trash:", e);
        } finally {
            isSaving = false;
        }
    }, `Empty Trash (${visibleItems.length})`);
}

export function showAuditTrail(txId) {
    let tx = findTxById(AppState.transactions, txId) || findTxById(AppState.trashTransactions, txId);
    if (!tx) return;
    
    let msg = `Receipt: ${tx.receiptNo || tx.id}\nCreated by: ${tx.agentName} at ${tx.time}\n`;
    if (tx.actedByAdminName) {
        msg += `Logged by Admin: ${tx.actedByAdminName}\n`;
    }
    msg += `\n`;
    
    if (tx.editHistory && tx.editHistory.length > 0) {
        msg += `--- EDIT HISTORY ---\n`;
        tx.editHistory.forEach((edit, idx) => {
            let d = new Date(edit.editedAt).toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'});
            msg += `[${idx+1}] Changed by ${edit.editedBy} at ${d}.\nPrevious State: ${num(edit.qty)}x, ${num(edit.amount)} Tk (${edit.payment})${edit.historicalEditReason ? `\nHistorical reason: ${edit.historicalEditReason}` : ''}\n\n`;
        });
    }
    
    if (tx.onboarding) {
        const fc = tx.onboarding.firstCall ? 'Completed' : 'Not Done';
        const appLabel = (tx.name || '').toLowerCase().includes('skitto') ? 'Skitto App' : 'MyGP';
        const app = tx.onboarding.appReg ? 'Completed' : 'Not Done';
        
        msg += `--- ONBOARDING STATUS ---\n`;
        msg += `First Call: ${fc}\n`;
        msg += `${appLabel} Registration: ${app}\n\n`;
    }

    if (tx.isRestored) {
        let rd = tx.restoredAt ? new Date(tx.restoredAt).toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}) : 'Unknown';
        msg += `--- RESTORED ---\nRestored by ${tx.restoredBy || 'Unknown'} at ${rd}\n\n`;
    }
    
    if (tx.isDeleted) {
        let dd = tx.deletedAt ? new Date(tx.deletedAt).toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}) : 'Unknown';
        msg += `--- DELETED ---\nDeleted by ${tx.deletedBy || 'Unknown'} at ${dd}${tx.historicalDeleteReason ? `\nHistorical reason: ${tx.historicalDeleteReason}` : ''}\n\n`;
    }
    if (tx.historicalRestoreReason) {
        msg += `--- HISTORICAL RESTORE ---\nReason: ${tx.historicalRestoreReason}\n\n`;
    }
    
    showAppAlert("Transaction Audit Trail", msg);
}

let currentOnboardingCallback = null;

export function promptSimOnboarding(simName, onConfirm) {
    const isGP = isSimOrMnpSale(simName) && !simName.toLowerCase().includes('skitto');
    const isSkitto = isSimOrMnpSale(simName) && simName.toLowerCase().includes('skitto');
    
    if (!isGP && !isSkitto) {
        onConfirm(null, null);
        return;
    }
    
    // Configure modal texts
    document.getElementById('onboarding-sim-title').innerText = `${simName} Onboarding`;
    
    const appLabel = document.getElementById('onboarding-app-label');
    if (isSkitto) {
        appLabel.innerText = "Skitto App Registration";
    } else {
        appLabel.innerText = "MyGP Registration";
    }
    
    // Reset inputs to unchecked
    document.getElementById('onboarding-chk-call').checked = false;
    document.getElementById('onboarding-chk-app').checked = false;
    
    // Visually reset active classes and styles
    const rowCall = document.getElementById('onboarding-row-call');
    const rowApp = document.getElementById('onboarding-row-app');
    
    if (rowCall) {
        rowCall.style.borderColor = 'var(--border-color)';
        rowCall.style.backgroundColor = 'var(--surface-color)';
    }
    if (rowApp) {
        rowApp.style.borderColor = 'var(--border-color)';
        rowApp.style.backgroundColor = 'var(--surface-color)';
    }
    
    currentOnboardingCallback = onConfirm;
    
    openModal('modal-sim-onboarding');
}

export function confirmSimOnboarding() {
    const firstCall = document.getElementById('onboarding-chk-call').checked;
    const appReg = document.getElementById('onboarding-chk-app').checked;
    
    closeModal('modal-sim-onboarding');
    
    if (currentOnboardingCallback) {
        currentOnboardingCallback(firstCall, appReg);
        currentOnboardingCallback = null;
    }
}

export function cancelSimOnboarding() {
    closeModal('modal-sim-onboarding');
    
    if (currentOnboardingCallback) {
        currentOnboardingCallback(null, null);
        currentOnboardingCallback = null;
    }
}

export function toggleOnboardingRow(checkboxId, rowEl, activeColor) {
    const chk = document.getElementById(checkboxId);
    if (chk) {
        chk.checked = !chk.checked;
        rowEl.style.borderColor = chk.checked ? activeColor : 'var(--border-color)';
        rowEl.style.backgroundColor = chk.checked ? `${activeColor}0c` : 'var(--surface-color)';
    }
}

export function syncOnboardingCheck(checkboxId, rowId, activeColor) {
    const chk = document.getElementById(checkboxId);
    const rowEl = document.getElementById(rowId);
    if (chk && rowEl) {
        rowEl.style.borderColor = chk.checked ? activeColor : 'var(--border-color)';
        rowEl.style.backgroundColor = chk.checked ? `${activeColor}0c` : 'var(--surface-color)';
    }
}