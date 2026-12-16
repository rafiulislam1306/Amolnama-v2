// src/features/inventory.js
import { AppState } from '../core/state.js';
import { getStrictDate, num, roundMoney } from '../utils/helpers.js';
import { txBelongsToDeskOnDate } from '../utils/session-guard.js';
import { showAppAlert, scrollPillIntoView } from '../utils/ui-helpers.js';

export function isTrackingGroup(groupName) {
    if (!groupName) return false;
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === groupName || c.display === groupName);
    if (catItem && catItem.trackAs && catItem.trackAs !== groupName) {
        return false; // It maps to a different tracking group (e.g. eSIM Prepaid maps to eSIM Kit)
    }
    return true;
}

export function getPhysicalItems() { 
    return AppState.globalInventoryGroups.filter(isTrackingGroup); 
}

export function getInventoryChange(tx) {
    if (!tx) return 0;
    let trackAs = getNormalizedTrackAs(tx.trackAs || tx.name);
    if (!trackAs || !(AppState.globalInventoryGroups || []).includes(trackAs)) return 0;
    if (tx.name === 'Physical Cash' || tx.name === 'ERS Flexiload') return 0;

    // Coerce type-confused stored values (audit P0-3) to a safe integer.
    let q = Math.abs(Math.trunc(num(tx.qty)));

    if (tx.type === 'transfer_in') return q;
    if (tx.type === 'transfer_out') return -q;
    if (tx.type === 'adjustment') return Math.trunc(num(tx.qty));

    return -q;
}

// Opening stock for a tracked group (audit P3-8): if the trackAs key is
// present (even when 0) it is authoritative; only fall back to the item-name
// key when trackAs is absent. Summing both double-counts when both exist.
export function getOpeningStockFor(openingInv, trackAs, itemName) {
    const inv = openingInv || {};
    if (trackAs && Object.prototype.hasOwnProperty.call(inv, trackAs)) {
        return num(inv[trackAs]);
    }
    if (itemName && Object.prototype.hasOwnProperty.call(inv, itemName)) {
        return num(inv[itemName]);
    }
    return 0;
}

export function getNormalizedTrackAs(name) {
    if (!name) return '';
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === name || c.display === name);
    if (catItem) {
        return catItem.trackAs === '' ? '' : (catItem.trackAs || catItem.name);
    }
    return name;
}

export function getAvailableStock(itemName) {
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === itemName);
    let trackAs = catItem ? (catItem.trackAs === '' ? '' : (catItem.trackAs || itemName)) : itemName;
    
    if (!AppState.globalInventoryGroups.includes(trackAs)) return Infinity; 

    let stock = getOpeningStockFor(AppState.currentOpeningInv, trackAs, itemName);

    const todayStr = getStrictDate();
    AppState.transactions.forEach(tx => {
        if (txBelongsToDeskOnDate(tx, {
            deskId: AppState.currentDeskId,
            sessionId: AppState.currentSessionId,
            dateStr: todayStr
        })) {
            let txNorm = getNormalizedTrackAs(tx.trackAs);
            if (txNorm === trackAs) {
                stock += getInventoryChange(tx); 
            }
        }
    });
    return stock;
}

/**
 * Computes available stock for all tracked inventory groups in a single O(C + T) pass.
 * Used by renderAppUI() to avoid scanning all transactions repeatedly per catalog item.
 */
export function buildAvailableStockMap() {
    const groupsSet = new Set(AppState.globalInventoryGroups || []);
    const normMap = new Map();
    const catalogValues = Object.values(AppState.globalCatalog || {});

    for (let i = 0; i < catalogValues.length; i++) {
        const c = catalogValues[i];
        if (!c) continue;
        const resolved = c.trackAs === '' ? '' : (c.trackAs || c.name);
        if (c.name && !normMap.has(c.name)) normMap.set(c.name, resolved);
        if (c.display && !normMap.has(c.display)) normMap.set(c.display, resolved);
    }

    const resolveNorm = (name) => {
        if (!name) return '';
        return normMap.has(name) ? normMap.get(name) : name;
    };

    const deltaByTrackAs = new Map();
    const todayStr = getStrictDate();
    const deskId = AppState.currentDeskId;
    const sessionId = AppState.currentSessionId;
    const txs = AppState.transactions || [];

    for (let i = 0; i < txs.length; i++) {
        const tx = txs[i];
        if (!txBelongsToDeskOnDate(tx, { deskId, sessionId, dateStr: todayStr })) continue;
        if (tx.name === 'Physical Cash' || tx.name === 'ERS Flexiload') continue;

        const txTrackNorm = resolveNorm(tx.trackAs);
        const txInvNorm = resolveNorm(tx.trackAs || tx.name);
        if (!txInvNorm || !groupsSet.has(txInvNorm)) continue;
        if (txTrackNorm !== txInvNorm) continue;

        let delta = 0;
        const q = Math.abs(Math.trunc(num(tx.qty)));
        if (tx.type === 'transfer_in') delta = q;
        else if (tx.type === 'transfer_out') delta = -q;
        else if (tx.type === 'adjustment') delta = Math.trunc(num(tx.qty));
        else delta = -q;

        if (delta !== 0) {
            deltaByTrackAs.set(txInvNorm, (deltaByTrackAs.get(txInvNorm) || 0) + delta);
        }
    }

    const openingInv = AppState.currentOpeningInv || {};
    return {
        get(itemName) {
            const trackAs = resolveNorm(itemName);
            if (!groupsSet.has(trackAs)) return Infinity;
            const stock = getOpeningStockFor(openingInv, trackAs, itemName);
            return stock + (deltaByTrackAs.get(trackAs) || 0);
        }
    };
}

export function passStockFirewall(itemName, requestedQty) {
    let safeQty = Math.abs(Math.trunc(num(requestedQty))); // Guard against negatives or NaN
    
    let catItem = Object.values(AppState.globalCatalog).find(c => c.name === itemName);
    let trackAs = catItem ? (catItem.trackAs === '' ? '' : (catItem.trackAs || itemName)) : itemName;
    
    if (!AppState.globalInventoryGroups.includes(trackAs)) return true; 

    let available = getAvailableStock(itemName);
    if (available < safeQty) {
        showAppAlert("Insufficient Stock", `You only have ${available}x ${trackAs} available in your drawer. You cannot complete this transaction.`);
        return false; 
    }
    return true; 
}

// Drawer cash/MFS (audit P0-4 partial): opening balance + signed cashAmt /
// mfsAmt of non-deleted transactions belonging to this desk on this date.
// Cash-out adjustments carry negative cashAmt and therefore subtract.
// Options allow callers/tests to compute for another desk/date/session.
function computeDrawerAmount(kind, opts = {}) {
    const deskId = opts.deskId !== undefined ? opts.deskId : AppState.currentDeskId;
    const sessionId = opts.sessionId !== undefined ? opts.sessionId : AppState.currentSessionId;
    const dateStr = opts.dateStr || getStrictDate();
    const txs = Array.isArray(opts.transactions) ? opts.transactions : (AppState.transactions || []);
    let total = num(kind === 'cash'
        ? (opts.openingCash !== undefined ? opts.openingCash : AppState.currentOpeningCash)
        : (opts.openingMfs !== undefined ? opts.openingMfs : AppState.currentOpeningMfs));
    for (const tx of txs) {
        if (!tx || tx.isDeleted) continue;
        if (!txBelongsToDeskOnDate(tx, { deskId, sessionId, dateStr })) continue;
        if (kind === 'cash') {
            total += (tx.cashAmt !== undefined && tx.cashAmt !== null)
                ? num(tx.cashAmt)
                : (tx.payment === 'Cash' ? num(tx.amount) : 0);
        } else {
            total += (tx.mfsAmt !== undefined && tx.mfsAmt !== null)
                ? num(tx.mfsAmt)
                : (tx.payment === 'MFS' ? num(tx.amount) : 0);
        }
    }
    return roundMoney(total);
}

export function getDrawerCash(opts = {}) {
    return computeDrawerAmount('cash', opts || {});
}

export function getDrawerMfs(opts = {}) {
    return computeDrawerAmount('mfs', opts || {});
}

export function switchStoreCategory(catId, btn) {
    document.querySelectorAll('#store-pills-container .store-pill').forEach(p => {
        const isActive = btn ? (p === btn) : p.getAttribute('data-store-cat') === catId;
        p.classList.toggle('active', isActive);
        p.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    });
    if (btn) scrollPillIntoView(btn);

    const activeCatEl = document.getElementById('store-active-category');
    if (activeCatEl) activeCatEl.value = catId || 'cat-new-sim';

    if (typeof window.filterStoreCatalog === 'function') {
        window.filterStoreCatalog(catId);
        return;
    }

    document.querySelectorAll('.store-cat-group').forEach(c => {
        c.style.display = (catId === 'cat-all' || c.id === catId) ? 'block' : 'none';
    });
}