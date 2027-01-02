// src/features/transfers.js
import { collection, getDocs, query, where, doc, getDoc, updateDoc, serverTimestamp } from "firebase/firestore";
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { generateReceiptNo, generateTxId, generateUuid, roundMoney, num, getStrictDate, isViewingHistoricalDate, escapeHtml } from '../utils/helpers.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { selectTodaysOpenSessions, shouldIncludeTransferDestination, resolveDrawerDisplay, isPersonalDrawerId, isAgentLessSession } from '../utils/desk-session.js';
import { showAppAlert, showFlashMessage, openModal, closeModal, setButtonLoading, refreshCustomDropdowns, markInputError, clearInputError } from '../utils/ui-helpers.js';
import { passStockFirewall, getPhysicalItems, getNormalizedTrackAs, getAvailableStock, getDrawerCash, getInventoryChange } from './inventory.js';
import {
    buildCashAction, deviceSaleTotal, normalizeCashAction,
    MAX_CASH_ACTION_AMOUNT
} from './cash-actions.js';
import { DEVICE_MODELS } from '../core/constants.js';
import {
    attachModelCombobox, exactModelMatch, loadCustomDeviceModels,
    mergedDeviceModelGroups, normalizeModelName
} from './device-models.js';
import { ensureFreshTodaySession } from './desk.js';
import { getImpersonationAuditMeta } from '../utils/impersonation.js';
import { ReadCache, CACHE_TTL, invalidateDeskCaches } from '../utils/read-cache.js';
import { writeGuardedTransactions, isStockGuardError } from './stock-guard-write.js';
import { offlineBlock } from '../utils/online-guard.js';
import { isAdminRole, normalizeRole, roleIn } from '../utils/roles.js';

// Eric decision 2026-12-31: offline cash/stock is blocked, never queued.
function blockIfOffline(action) {
    const msg = offlineBlock(action);
    if (!msg) return false;
    showAppAlert("Connection Required", msg);
    return true;
}

let isSaving = false;

export const PRIVILEGED_ROLES = ['manager', 'center_manager', 'admin', 'super_admin', 'owner'];
export const MAX_CASH_AMOUNT = MAX_CASH_ACTION_AMOUNT;
export const MAX_TRANSFER_QTY = 10000;

export function isPrivilegedRole(role = AppState.currentUserRole) {
    return roleIn(role, PRIVILEGED_ROLES);
}

/**
 * Pre-upgrade role rule, restored per owner decision 2026-12-16:
 * anyone with an open desk session can do cash actions (floor agents
 * included); admin always can; a floor manager (observer, no desk)
 * needs the explicit canPerformCashActions permission.
 */
export function canUserPerformCashActions() {
    if (AppState.currentSessionId) return true;
    if (isAdminRole(AppState.currentUserRole)) return true;
    if (normalizeRole(AppState.currentUserRole) === 'manager' && AppState.canPerformCashActions) return true;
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

const DEVICE_NAME_RE = /^(gdl|benco|zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|infinx|realme|xiaomi|oppo|vivo|redmi|lava|honor|honer|proton|nubia|motorolla|motorola|handset|pocket router|modem)\b/i;

// Exact 157 built-in models + models created through Stock In on this
// device + any extra device names from Catalog / Inventory Groups.
export function deviceModelGroups(state = AppState, {
    customModels = loadCustomDeviceModels()
} = {}) {
    const known = new Set(DEVICE_MODELS.map(m => m.toLowerCase()));
    const extra = [];
    const add = (name, cat) => {
        const model = String(name || '').trim().replace(/\s+/g, ' ');
        if (!model || known.has(model.toLowerCase())) return;
        if (cat !== 'device' && !DEVICE_NAME_RE.test(model)) return;
        known.add(model.toLowerCase());
        extra.push(model);
    };
    Object.values(state.globalCatalog || {}).forEach(item => add(item?.name, item?.cat));
    (state.globalInventoryGroups || []).forEach(name => add(name, ''));
    return mergedDeviceModelGroups({ customModels, extraModels: extra });
}
export function deviceModelOptions(state = AppState, opts = {}) {
    return deviceModelGroups(state, opts).flatMap(g => g.models);
}

// One Device Model field: type to search, tap the exact model.
// Sale is existing models only — a new model enters through
// Stock In (lifting), which auto-adds it.
let deviceSaleOptions = [];

function syncDeviceModelHint() {
    const input = document.getElementById('mgr-cash-handset-model');
    const hint = document.getElementById('mgr-cash-model-hint');
    if (!input || !hint) return;
    const typed = normalizeModelName(input.value);
    hint.textContent = typed && !exactModelMatch(deviceSaleOptions, typed)
        ? 'Select existing model. New model: Stock In first.'
        : '';
}

const CASH_SAVE_LABELS = {
    device_sale: 'Save Device Sale',
    cash_drop: 'Save Cash Drop',
    receive_cash: 'Save Receive Cash'
};

function cashActionValue() {
    return normalizeCashAction(
        document.getElementById('mgr-cash-action')?.value);
}

export function syncManagerCashTotal() {
    const action = cashActionValue();
    const totalWrapper = document.getElementById('mgr-cash-total-wrapper');
    const totalEl = document.getElementById('mgr-cash-total');
    const isDevice = action === 'device_sale';
    if (totalWrapper) totalWrapper.style.display = isDevice ? 'flex' : 'none';
    if (!isDevice || !totalEl) return;
    const total = deviceSaleTotal(
        document.getElementById('mgr-cash-device-qty')?.value,
        document.getElementById('mgr-cash-amount')?.value);
    totalEl.textContent = `৳${total.toLocaleString('en-US', {
        maximumFractionDigits: 2 })}`;
    // Qty/price changed under a Split: keep Cash, MFS is the rest.
    // Save still validates the exact sum; nothing is clamped there.
    if (document.getElementById('mgr-cash-payment')?.value === 'Split') {
        const cashEl = document.getElementById('mgr-cash-split-cash');
        const mfsEl = document.getElementById('mgr-cash-split-mfs');
        if (cashEl && mfsEl && total > 0) {
            if (cashEl.value === '') {
                cashEl.value = total;
                mfsEl.value = 0;
            } else {
                mfsEl.value = roundMoney(
                    Math.max(0, total - num(cashEl.value)));
            }
        }
    }
}

export function syncManagerCashPayment() {
    const isSplit = cashActionValue() === 'device_sale'
        && document.getElementById('mgr-cash-payment')?.value === 'Split';
    const splitWrapper = document.getElementById('mgr-cash-split-wrapper');
    if (splitWrapper) splitWrapper.style.display = isSplit ? 'block' : 'none';
    if (!isSplit) return;
    const total = deviceSaleTotal(
        document.getElementById('mgr-cash-device-qty')?.value,
        document.getElementById('mgr-cash-amount')?.value);
    const cashEl = document.getElementById('mgr-cash-split-cash');
    const mfsEl = document.getElementById('mgr-cash-split-mfs');
    if (cashEl && mfsEl
        && Math.abs(roundMoney(num(cashEl.value) + num(mfsEl.value)) - total) > 0.01) {
        cashEl.value = total || '';
        mfsEl.value = total ? 0 : '';
    }
    syncManagerCashTotal();
}

// Editing one split side sets the other to the remainder of Total.
export function syncManagerCashSplit(changed) {
    const total = deviceSaleTotal(
        document.getElementById('mgr-cash-device-qty')?.value,
        document.getElementById('mgr-cash-amount')?.value);
    const cashEl = document.getElementById('mgr-cash-split-cash');
    const mfsEl = document.getElementById('mgr-cash-split-mfs');
    if (!cashEl || !mfsEl || !(total > 0)) return;
    if (changed === 'mfs') {
        cashEl.value = roundMoney(Math.max(0, total - num(mfsEl.value)));
    } else {
        mfsEl.value = roundMoney(Math.max(0, total - num(cashEl.value)));
    }
}

function syncManagerCashFields(action) {
    const isDevice = action === 'device_sale';
    const isDrop = action === 'cash_drop';
    const isReceive = action === 'receive_cash';
    const show = (id, on, display = 'block') => {
        const el = document.getElementById(id);
        if (el) el.style.display = on ? display : 'none';
    };
    show('mgr-cash-form', Boolean(action));
    show('handset-model-wrapper', isDevice);
    show('device-qty-wrapper', isDevice);
    show('mgr-cash-counterparty-wrapper', isDrop || isReceive);
    show('mgr-cash-payment-wrapper', isDevice);
    const amountWrapper = document.getElementById('mgr-cash-amount-wrapper');
    if (amountWrapper) amountWrapper.style.marginTop = isDevice ? '14px' : '0';
    const amountLabel = document.getElementById('mgr-cash-amount-label');
    if (amountLabel) {
        amountLabel.textContent = isDevice
            ? 'Price / Device (৳) *' : 'Amount (৳) *';
    }
    const counterpartyLabel = document.getElementById(
        'mgr-cash-counterparty-label');
    if (counterpartyLabel) {
        counterpartyLabel.textContent = isDrop ? 'Recipient *' : 'Source *';
    }
    document.getElementById('mgr-cash-counterparty-trigger')
        ?.setAttribute('aria-label', isDrop ? 'Recipient' : 'Source');
    document.querySelectorAll('[data-cash-action]').forEach(btn => {
        btn.setAttribute('aria-pressed',
            btn.dataset.cashAction === action ? 'true' : 'false');
    });
    const saveBtn = document.getElementById('mgr-cash-save');
    if (saveBtn) {
        saveBtn.style.display = action ? '' : 'none';
        saveBtn.textContent = CASH_SAVE_LABELS[action] || 'SAVE';
    }
    syncManagerCashPayment();
    syncManagerCashTotal();
}

// Big-button selection. Switching action clears the money fields so
// a device price can never become a Cash Drop amount by accident.
export function selectManagerCashAction(action) {
    const next = normalizeCashAction(action);
    if (!next) return;
    const actionEl = document.getElementById('mgr-cash-action');
    const previous = cashActionValue();
    if (actionEl) actionEl.value = next;
    if (previous && previous !== next) {
        for (const id of ['mgr-cash-amount', 'mgr-cash-payment',
            'mgr-cash-counterparty', 'mgr-cash-split-cash',
            'mgr-cash-split-mfs']) {
            const el = document.getElementById(id);
            if (el) { el.value = ''; clearInputError(el); }
        }
        refreshCustomDropdowns(document.getElementById('mgr-cash-payment'));
        refreshCustomDropdowns(
            document.getElementById('mgr-cash-counterparty'));
    }
    syncManagerCashFields(next);
    const focusId = next === 'device_sale'
        ? 'mgr-cash-handset-model' : 'mgr-cash-amount';
    setTimeout(() => document.getElementById(focusId)?.focus(), 50);
}

// Cash Handover lives only on the Center card. This link goes
// there and opens that card; it never writes a handover entry.
export function openCashHandoverFromCashActions() {
    closeModal('modal-manager-cash');
    if (typeof window !== 'undefined'
        && typeof window.switchTab === 'function') {
        window.switchTab('report', 'Center Report');
    }
    setTimeout(() => {
        const toggle = document.querySelector(
            '#cash-handover-root [data-ho-card-toggle]');
        if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
            toggle.click();
        }
        document.getElementById('cash-handover-root')
            ?.scrollIntoView?.({ block: 'start' });
    }, 50);
}

export function openManagerCashModal() {
    if (normalizeRole(AppState.currentUserRole) === 'manager' && !AppState.canPerformCashActions) {
        showAppAlert("Access Denied", "No cash-action permission. Contact a Center Admin.");
        return;
    }
    if (!canUserPerformCashActions()) {
        showAppAlert("Desk Closed", "Desk not open.");
        return;
    }
    for (const id of ['mgr-cash-action', 'mgr-cash-amount',
        'mgr-cash-notes', 'mgr-cash-payment', 'mgr-cash-counterparty',
        'mgr-cash-split-cash', 'mgr-cash-split-mfs']) {
        const el = document.getElementById(id);
        if (el) { el.value = ''; clearInputError(el); }
    }

    const modelInput = document.getElementById('mgr-cash-handset-model');
    if (modelInput) {
        deviceSaleOptions = deviceModelOptions();
        modelInput.value = '';
        clearInputError(modelInput);
        attachModelCombobox(
            modelInput, document.getElementById('mgr-cash-model-list'), {
                getOptions: () => deviceSaleOptions,
                onInput: () => {
                    clearInputError(modelInput);
                    syncDeviceModelHint();
                }
            });
    }
    syncDeviceModelHint();
    const qtyInput = document.getElementById('mgr-cash-device-qty');
    if (qtyInput) { qtyInput.value = '1'; clearInputError(qtyInput); }

    syncManagerCashFields('');
    refreshCustomDropdowns(document.getElementById('mgr-cash-payment'));
    refreshCustomDropdowns(document.getElementById('mgr-cash-counterparty'));
    openModal('modal-manager-cash');
    setTimeout(() => {
        document.querySelector('[data-cash-action="device_sale"]')?.focus();
    }, 100);
}

const CASH_FIELD_IDS = {
    action: null,
    amount: 'mgr-cash-amount',
    model: 'mgr-cash-handset-model',
    qty: 'mgr-cash-device-qty',
    payment: 'mgr-cash-payment',
    split: 'mgr-cash-split-cash',
    counterparty: 'mgr-cash-counterparty'
};

export async function saveManagerCash() {
    if (blockIfOffline('Cash actions')) return;
    if (normalizeRole(AppState.currentUserRole) === 'manager' && !AppState.canPerformCashActions) {
        showAppAlert("Access Denied", "No cash-action permission. Contact a Center Admin.");
        return;
    }
    if (!canUserPerformCashActions()) {
        showAppAlert("Desk Closed", "Desk not open.");
        return;
    }
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "Past date is read-only. Return to Today.");
        return;
    }
    if (!AppState.currentUser) {
        showAppAlert("Session Expired", "Sign in again.");
        return;
    }
    if (isSaving) return;
    isSaving = true;
    const saveBtn = document.querySelector('#modal-manager-cash .btn-primary-full');

    try {
        if (AppState.currentDeskId) {
            await ensureFreshTodaySession({ silent: true });
        }
        const rawAction = document.getElementById('mgr-cash-action')?.value || '';
        const action = normalizeCashAction(rawAction);
        const counterparty = document.getElementById(
            'mgr-cash-counterparty')?.value || '';
        // Device model must be an exact existing model; the pure
        // builder then validates qty / price / payment / split.
        let model = '';
        if (action === 'device_sale') {
            model = exactModelMatch(
                deviceModelOptions(),
                document.getElementById('mgr-cash-handset-model')?.value);
        }
        const built = buildCashAction({
            action: rawAction,
            amount: document.getElementById('mgr-cash-amount')?.value,
            model,
            qty: document.getElementById('mgr-cash-device-qty')?.value,
            payment: document.getElementById('mgr-cash-payment')?.value,
            splitCash: document.getElementById('mgr-cash-split-cash')?.value,
            splitMfs: document.getElementById('mgr-cash-split-mfs')?.value,
            recipient: counterparty,
            source: counterparty
        });
        if (!built.ok) {
            const fieldEl = CASH_FIELD_IDS[built.field]
                ? document.getElementById(CASH_FIELD_IDS[built.field])
                : null;
            if (fieldEl) markInputError(fieldEl);
            showAppAlert(built.field === 'action'
                ? "Invalid Selection" : "Invalid Input", built.error);
            return;
        }
        const fields = built.fields;

        const notes = document.getElementById('mgr-cash-notes')
            ? document.getElementById('mgr-cash-notes').value.trim() : '';

        // Drawer floor: a Cash Drop above the recorded drawer cash
        // needs a recorded manager override reason (same rule the
        // old cash-out handover entry had).
        let overrideReason = '';
        if (built.action === 'cash_drop' && AppState.currentSessionId) {
            const balance = roundMoney(num(getDrawerCash()));
            if (fields.amount > balance) {
                const reason = (typeof window !== 'undefined' && typeof window.prompt === 'function')
                    ? window.prompt(`This Cash Drop (৳${fields.amount}) is over drawer cash (৳${balance}). Manager override reason:`)
                    : null;
                if (!reason || !String(reason).trim()) {
                    showAppAlert("Insufficient Drawer Cash",
                        `Drawer cash is ৳${balance}. Cash Drop ৳${fields.amount} needs a manager override reason.`);
                    return;
                }
                overrideReason = String(reason).trim();
            }
        }

        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(),
            ...fields,
            isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(),
            deskId: AppState.currentDeskId || null,
            sessionId: AppState.currentSessionId || null,
            agentId: AppState.currentUser.uid,
            agentName: AppState.userNickname || AppState.userDisplayName || 'Floor Manager',
            timestamp: serverTimestamp()
        };
        if (notes) tx.notes = notes;
        if (overrideReason) tx.overrideReason = overrideReason;

        setButtonLoading(saveBtn, true, 'Saving…');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-manager-cash');
        showFlashMessage(navigator.onLine ? `${fields.name} saved.` : "Offline · Action queued");
    } catch(e) {
        showAppAlert("Save Failed", isStockGuardError(e)
            ? `Insufficient balance: ${e.message} Nothing saved. Manager override reason needed.`
            : "Could not complete cash action. Try again.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(saveBtn, false);
    }
}

export function openMainStockModal() {
    if(!AppState.currentSessionId) { showAppAlert("Desk Closed", "Desk not open."); return; }
    const qtyInput = document.getElementById('main-stock-qty');
    let selectEl = document.getElementById('main-stock-item');
    clearInputError(qtyInput);
    clearInputError(selectEl);
    qtyInput.value = '';
    selectEl.innerHTML = '<option value="" disabled selected>Select product</option>';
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
    if (blockIfOffline('Main stock entry')) return;
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "Past date is read-only. Return to Today.");
        return;
    }
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Desk Closed", "Desk not open.");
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
            showAppAlert("Invalid Input", `Enter qty 1–${MAX_TRANSFER_QTY}.`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Select a product.");
            return;
        }

        const tx = {
            id: generateTxId(), receiptNo: generateReceiptNo(), type: 'transfer_in', name: itemName, trackAs: itemName, amount: 0, qty: qty,
            payment: 'Received from Main Stock', cashAmt: 0, mfsAmt: 0, isDeleted: false,
            time: new Date().toLocaleTimeString('en-GB', {hour: '2-digit', minute:'2-digit'}),
            dateStr: getStrictDate(), deskId: AppState.currentDeskId, sessionId: AppState.currentSessionId, agentId: AppState.currentUser.uid, agentName: AppState.userNickname || AppState.userDisplayName,
            timestamp: serverTimestamp()
        };

        setButtonLoading(submitBtn, true, 'Adding…');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-main-stock');
        showFlashMessage(navigator.onLine ? `+${qty}× ${itemName} added.` : "Offline · Stock queued");
    } catch(e) {
        showAppAlert("Save Failed", "Could not add main stock.");
        console.error(e);
    } finally {
        isSaving = false;
        setButtonLoading(submitBtn, false);
    }
}

export function openReturnStockModal() {
    if(!AppState.currentSessionId) { showAppAlert("Desk Closed", "Desk not open."); return; }
    const qtyInput = document.getElementById('return-stock-qty');
    let selectEl = document.getElementById('return-stock-item');
    clearInputError(qtyInput);
    clearInputError(selectEl);
    qtyInput.value = '';
    selectEl.innerHTML = '<option value="" disabled selected>Select product</option>';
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
    if (blockIfOffline('Stock return')) return;
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "Past date is read-only. Return to Today.");
        return;
    }
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Desk Closed", "Desk not open.");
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
            showAppAlert("Invalid Input", `Enter qty 1–${MAX_TRANSFER_QTY}.`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Select a product.");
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

        setButtonLoading(submitReturnBtn, true, 'Returning…');
        await writeTx(tx);
        invalidateDeskCaches();
        closeModal('modal-return-stock');
        showFlashMessage(navigator.onLine ? `-${qty}× ${itemName} returned.` : "Offline · Return queued");
    } catch(e) {
        showAppAlert("Save Failed", isStockGuardError(e)
            ? `Insufficient stock: ${e.message} Nothing was returned.`
            : "Could not return stock.");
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
    if(!AppState.currentSessionId) { showAppAlert("Desk Closed", "Desk not open."); return; }
    const qtyInput = document.getElementById('desk-transfer-qty');
    let itemSelect = document.getElementById('desk-transfer-item');
    let targetSelect = document.getElementById('desk-transfer-target');
    clearInputError(qtyInput);
    clearInputError(itemSelect);
    clearInputError(targetSelect);
    qtyInput.value = '';
    
    itemSelect.innerHTML = '<option value="" disabled selected>Select product</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        itemSelect.appendChild(opt);
    });

    targetSelect.innerHTML = '<option value="">Loading desks…</option>';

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
            let liveCash = 0;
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
        targetSelect.innerHTML = (optionsHTML ? '<option value="" disabled selected>Select drawer</option>' + optionsHTML : '<option value="">No other desks open</option>');
        refreshCustomDropdowns(targetSelect);
    } catch(e) {
        targetSelect.innerHTML = '<option value="">Offline · No desks</option>';
        refreshCustomDropdowns(targetSelect);
    }
}
export async function executeDeskTransfer() {
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "Past date is read-only. Return to Today.");
        return;
    }
    if (blockIfOffline('Desk-to-desk transfer')) return;
    if (!AppState.currentUser || !AppState.currentSessionId) {
        showAppAlert("Desk Closed", "Desk not open.");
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
            showAppAlert("Invalid Input", `Enter qty 1–${MAX_TRANSFER_QTY}.`);
            return;
        }
        let itemName = itemEl ? itemEl.value : '';
        if (!itemName) {
            markInputError(itemEl);
            showAppAlert("Invalid Selection", "Select a product.");
            return;
        }

        let targetVal = targetSelect ? targetSelect.value : '';
        if (!targetVal) {
            markInputError(targetSelect);
            showAppAlert("Invalid Selection", "Select a desk.");
            return;
        }

        let [targetDeskId, targetSessionId, targetAgentId, targetAgentName] = targetVal.split('|');
        if (!targetDeskId || !targetSessionId || targetDeskId === AppState.currentDeskId) {
            markInputError(targetSelect);
            showAppAlert("Invalid Desk", "Desk invalid or no longer active.");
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
            showAppAlert("Desk Closed", "Receiving desk closed or changed. Pick an active desk.");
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

        setButtonLoading(deskTransferBtn, true, 'Sending…');
        await writeGuardedTransactions([senderTx, receiverTx]);
        invalidateDeskCaches();
        closeModal('modal-desk-transfer');
        showFlashMessage(`Sent ${qty}× ${itemName} to ${targetDeskName}.`);
    } catch(e) {
        showAppAlert("Transfer Failed", isStockGuardError(e)
            ? `Insufficient stock: ${e.message} No items were transferred.`
            : "Could not move stock. Nothing transferred.");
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
    selectEl.innerHTML = '<option value="" disabled selected>Select product</option>';
    getPhysicalItems().forEach(itemName => {
        let opt = document.createElement('option'); opt.value = itemName; opt.innerText = itemName;
        selectEl.appendChild(opt);
    });
    refreshCustomDropdowns(selectEl);
    openModal('modal-transfer');
}

export function executeTransfer() {
    if (blockIfOffline('Force transfer')) return;
    if (isViewingHistoricalDate()) {
        showAppAlert("Action Blocked", "Past date is read-only. Return to Today.");
        return;
    }
    if (!AppState.currentUser) {
        showAppAlert("Session Expired", "Sign in again.");
        return;
    }
    if (!targetTransferDeskId || !targetTransferSessionId) {
        showAppAlert("Invalid Selection", "Select a target desk.");
        return;
    }
    const qtyEl = document.getElementById('transfer-qty');
    const selectEl = document.getElementById('transfer-item-select');
    clearInputError(qtyEl);
    clearInputError(selectEl);
    const qty = parseQty(qtyEl);
    if (qty === null) { markInputError(qtyEl); showAppAlert("Invalid Input", `Enter qty 1–${MAX_TRANSFER_QTY}.`); return; }
    let itemName = selectEl ? selectEl.value : '';
    if (!itemName) {
        markInputError(selectEl);
        showAppAlert("Invalid Selection", "Select a product.");
        return;
    }

    // A recorded reason is mandatory; it is also the stock-firewall
    // override justification when the sender drawer is short.
    const reason = (typeof window !== 'undefined' && typeof window.prompt === 'function')
        ? window.prompt(`Force-transfer ${qty}× ${itemName} to ${targetTransferDeskName}. Reason (required):`)
        : null;
    if (!reason || !String(reason).trim()) {
        showAppAlert("Reason Required", "Force transfer needs a reason. Nothing transferred.");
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

    showAppAlert("Confirm Force Transfer", `Force-transfer ${qty}× ${itemName} to ${targetTransferDeskName}. Reason: ${overrideReason}. Continue?`, true, async () => {
        if (isSaving) return;
        isSaving = true;
        const confirmBtn = document.getElementById('app-alert-confirm');
        setButtonLoading(confirmBtn, true, 'Transferring…');
        try {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                showAppAlert("Offline", "Force transfer needs internet. Nothing transferred.");
                return;
            }
            // Revalidate target session is still open today (review H7).
            const targetSnap = await getDoc(doc(db, 'sessions', targetTransferSessionId));
            if (!targetSnap.exists() || targetSnap.data().status !== 'open' || targetSnap.data().dateStr !== dateStr) {
                showAppAlert("Desk Closed", "Target desk not open today. Nothing transferred.");
                return;
            }
            await writeGuardedTransactions([senderTx, receiverTx], { allowNegativeStock: true });
            invalidateDeskCaches();
            closeModal('modal-transfer');
            showFlashMessage(navigator.onLine ? `Sent to ${targetTransferDeskName}.` : "Offline · Pending sync");
        } catch(e) {
            showAppAlert("Transfer Failed", "Could not complete transfer.");
            console.error(e);
        } finally {
            isSaving = false;
            setButtonLoading(confirmBtn, false);
        }
    }, "Force Transfer");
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
