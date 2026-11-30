// src/features/inventory.js
import { AppState } from '../core/state.js';
import { getStrictDate } from '../utils/helpers.js';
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
    let trackAs = getNormalizedTrackAs(tx.trackAs || tx.name);
    if (!trackAs || !AppState.globalInventoryGroups.includes(trackAs)) return 0;
    if (tx.name === 'Physical Cash' || tx.name === 'ERS Flexiload') return 0;
    
    let q = Math.abs(parseInt(tx.qty) || 0); 
    
    if (tx.type === 'transfer_in') return q;           
    if (tx.type === 'transfer_out') return -q;         
    if (tx.type === 'adjustment') return parseInt(tx.qty) || 0; 
    
    return -q; 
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

    // Sum opening balances for both trackAs and itemName (handles transfers/stock set up under either name)
    let stock = AppState.currentOpeningInv[trackAs] || 0; 
    if (itemName !== trackAs && AppState.currentOpeningInv[itemName]) {
        stock += AppState.currentOpeningInv[itemName];
    }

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
        const q = Math.abs(parseInt(tx.qty) || 0);
        if (tx.type === 'transfer_in') delta = q;
        else if (tx.type === 'transfer_out') delta = -q;
        else if (tx.type === 'adjustment') delta = parseInt(tx.qty) || 0;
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
            let stock = openingInv[trackAs] || 0;
            if (itemName !== trackAs && openingInv[itemName]) {
                stock += openingInv[itemName];
            }
            return stock + (deltaByTrackAs.get(trackAs) || 0);
        }
    };
}

export function passStockFirewall(itemName, requestedQty) {
    let safeQty = Math.abs(parseInt(requestedQty) || 0); // Guard against negatives or NaN
    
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