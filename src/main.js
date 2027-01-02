// src/main.js
// ==========================================
//    1. IMPORTS & CONFIGURATION
// ==========================================
import { showAppAlert, executeAlertConfirm, showFlashMessage, openModal, closeModal, requestCloseModal, getTopModalId, initDatePickerLabels, showTooltip, initNetworkStatus, setupBottomSheetDrag, initCustomDropdowns, markInputError, clearInputError, scrollPillIntoView } from './utils/ui-helpers.js';
import { initPWA, installPWA } from './features/pwa.js';
import { initAuth, signInWithGoogle, logout, openProfileHub, copyActiveSessionId, showPhoneLoginView, hidePhoneLoginView, resetPhoneLoginView, signInWithPhoneAndPin, openLinkPhoneModal, linkPhoneAndPin, togglePinVisibility, initTheme, toggleDarkMode, applyTheme, isDarkModeActive, impersonateUser, exitImpersonation, syncImpersonationBanner } from './features/auth.js';
import { AppState } from './core/state.js';
import { ersKeyPress, ersBackspace, ersClear, ersAddPreset, saveErs, selectItem, stepQty, onQtySliderChange, onQtyInputChange, saveQuantity, openEditTx, saveTxEdit, setEditPaymentMethod, toggleEditSplitFields, updateSplitTotal, cancelTxEdit, autoCalcEditTotal, deleteTransaction, openTrash, restoreTx, permanentlyDeleteTx, emptyTrash, showAuditTrail, promptSimOnboarding, confirmSimOnboarding, cancelSimOnboarding, toggleOnboardingRow, syncOnboardingCheck } from './features/transactions.js';
import { getPhysicalItems, getInventoryChange, passStockFirewall, switchStoreCategory } from './features/inventory.js';
import { loadFloorMap, handleDeskSelect, executeHandleDeskSelect, ensureFreshTodaySession, renderLiveFloorTab, openMyDeskDashboard, peekAtDesk, handleMyDrawerNav, initiateCloseDesk, submitClosingReport, updateCloseDeskVariance } from './features/desk.js';
import { canUserPerformCashActions, openManagerCashModal, saveManagerCash, selectManagerCashAction, openCashHandoverFromCashActions, syncManagerCashTotal, syncManagerCashPayment, syncManagerCashSplit, openMainStockModal, saveMainStock, openReturnStockModal, saveReturnStock, openDeskTransfer, executeDeskTransfer, openTransferModal, executeTransfer } from './features/transfers.js';
import { filterAdminCatalog, filterAdminCatalogByCategory, resetAdminCatalogFilters, clearAdminSearch, toggleAddForm, addInventoryGroup, removeInventoryGroup, openSettings, removeRow, addNewItem, saveSettings, openNicknameManager, filterUsersList, clearUsersSearch, filterUsersByRole, resetUsersFilters, saveAdminNickname, saveUserConfig, deleteUser, kickAgent, nukeAgent, resetMyDeskLock, forceCloseAllDesks, nukeTodaysLedger, fixPastManagerDrops, openAuditModal, fetchAuditLogs, healTodaysOpeningStock, runLedgerDiagnostic, healDeskTransfers, executeAdminDrawerTransfer, deleteAgentDateData, healDuplicateSessions } from './features/admin.js';
import { renderAppUI, filterStoreCatalog, clearStoreSearch, toggleStoreInStockFilter, resetStoreFilters } from './features/catalog.js';
import { initUserData } from './core/app-init.js';
import { renderPersonalReport, renderDeskDashboard, fetchTransactionsForDate, getTxListenerUnsubscribe, setTxListenerUnsubscribe, downloadReportAsPDF, toggleCenterCashActions, toggleCenterCashCategory, syncHistoricalDateBanner, returnToToday, setLedgerFilterField, clearSingleLedgerFilter, resetLedgerFilters } from './features/reports.js';
import { openRecycleTracker, filterRecycleList, clearRecycleSearch, filterRecycleByStatus, resetRecycleFilters, openAddRecycleModal, submitRecycleApplication, openUpdateRecycleStatusModal, onRecycleStatusChangeSelect, onAddRecycleStatusChange, saveRecycleStatusUpdate, deleteRecycleSimEntry, triggerStoreRecycleSale, populateStoreRecycleSaleOptions, onSelectRecycleSaleNumberChange, confirmRecycleSimSale, setRecycleContactTimeToNow, onRecycleContactTimeClick, onRecycleContactTimeManualChange, onRecycleAgentChange, resetRecycleContactTimeToPrevious } from './features/recycle.js';
import { initEodCard } from './features/eod/eod-ui.js';
import { initHandoverCard } from './features/eod/handover-ui.js';
import { initMonthSetupCard } from './features/month-setup-ui.js';
import { initCenterMenu } from './features/center-menu.js';
import { openStockInModal, saveStockIn, syncStockInBar } from './features/stock-in.js';
import { showUpdateNotices } from './utils/update-notices.js';
import { roleIn } from './utils/roles.js';
import { openCallRates, closeCallRates, filterRatesList, filterRatesByType, resetRatesFilters, clearRatesSearch, openManageRates, closeManageRates, renderManageRatesDashboard, clearManageRatesSearch, openPackageForm, closePackageForm, addRateRow, savePackageData, deletePackage, autoCalcRateTax } from './features/rates.js';

// ==========================================
//    TEMPORARY REFACTORING BRIDGE
// ==========================================
Object.defineProperties(window, {
    currentUser: { get: () => AppState.currentUser, set: (v) => AppState.currentUser = v },
    userDisplayName: { get: () => AppState.userDisplayName, set: (v) => AppState.userDisplayName = v },
    userNickname: { get: () => AppState.userNickname, set: (v) => AppState.userNickname = v },
    currentUserRole: { get: () => AppState.currentUserRole, set: (v) => AppState.currentUserRole = v },
    canPerformCashActions: { get: () => AppState.canPerformCashActions, set: (v) => AppState.canPerformCashActions = v },
    realUser: { get: () => AppState.realUser, set: (v) => AppState.realUser = v },
    realUserRole: { get: () => AppState.realUserRole, set: (v) => AppState.realUserRole = v },
    isImpersonating: { get: () => AppState.isImpersonating, set: (v) => AppState.isImpersonating = v },
    currentDeskId: { get: () => AppState.currentDeskId, set: (v) => AppState.currentDeskId = v },
    currentSessionId: { get: () => AppState.currentSessionId, set: (v) => AppState.currentSessionId = v },
    currentSessionDate: { get: () => AppState.currentSessionDate, set: (v) => AppState.currentSessionDate = v },
    viewingDeskId: { get: () => AppState.viewingDeskId, set: (v) => AppState.viewingDeskId = v },
    currentDeskName: { get: () => AppState.currentDeskName, set: (v) => AppState.currentDeskName = v },
    currentOpeningInv: { get: () => AppState.currentOpeningInv, set: (v) => AppState.currentOpeningInv = v },
    globalCatalog: { get: () => AppState.globalCatalog, set: (v) => AppState.globalCatalog = v },
    globalInventoryGroups: { get: () => AppState.globalInventoryGroups, set: (v) => AppState.globalInventoryGroups = v },
    globalLowStockThreshold: { get: () => AppState.globalLowStockThreshold, set: (v) => AppState.globalLowStockThreshold = v },
    transactions: { get: () => AppState.transactions, set: (v) => AppState.transactions = v },
    trashTransactions: { get: () => AppState.trashTransactions, set: (v) => AppState.trashTransactions = v },
    isMfs: { get: () => AppState.isMfs, set: (v) => AppState.isMfs = v }
});

// Global error safety net (P3-6): recoverable, throttled user feedback.
// Never auto-reloads — unsaved POS input must survive a stray exception.
let lastGlobalErrorAt = 0;
function reportGlobalError(kind, err) {
    const message = (err && err.message) || String(err || '');
    if (/ResizeObserver loop/i.test(message)) return;
    console.error(`[Amolnama] ${kind}:`, err);
    const now = Date.now();
    if (now - lastGlobalErrorAt < 10000) return;
    lastGlobalErrorAt = now;
    try {
        showFlashMessage('Something went wrong. Saved data is safe — try again.');
    } catch (_) {}
}
window.addEventListener('error', (event) => {
    reportGlobalError('window.onerror', event.error || event.message);
});
window.addEventListener('unhandledrejection', (event) => {
    reportGlobalError('unhandledrejection', event.reason);
});

initTheme();
initPWA();

// ==========================================
//   GLOBAL NAMESPACE & UI BINDINGS
// ==========================================
window.Amolnama = {
    signInWithGoogle, logout, openProfileHub, copyActiveSessionId, toggleDarkMode, applyTheme, isDarkModeActive, impersonateUser, exitImpersonation, syncImpersonationBanner, executeAlertConfirm, showTooltip,
    openModal, closeModal, requestCloseModal, showAppAlert, showFlashMessage, switchTab, markInputError, clearInputError,
    handleMyDrawerNav, ersKeyPress, ersBackspace, ersClear, ersAddPreset, saveErs, selectItem,
    stepQty, onQtySliderChange, onQtyInputChange, saveQuantity, toggleMFS, getPhysicalItems,
    getInventoryChange, passStockFirewall, switchStoreCategory, loadFloorMap,
    handleDeskSelect, executeHandleDeskSelect, ensureFreshTodaySession, renderPersonalReport,
    renderDeskDashboard, applyDeskFilter, resetDeskFilter, applyPersonalFilter, resetPersonalFilter, syncHistoricalDateBanner, returnToToday,
    setLedgerSearch, clearLedgerSearch, toggleLedgerFilters, setLedgerPaymentFilter, setLedgerStatusFilter, setLedgerAgentFilter, setLedgerSortFilter, clearLedgerFacet,
    canUserPerformCashActions, openManagerCashModal, saveManagerCash, selectManagerCashAction, openCashHandoverFromCashActions, syncManagerCashTotal, syncManagerCashPayment, syncManagerCashSplit, openMainStockModal, openStockInModal, saveStockIn,
    saveMainStock, openReturnStockModal, saveReturnStock, openDeskTransfer,
    executeDeskTransfer, openTransferModal, executeTransfer, filterAdminCatalog, filterAdminCatalogByCategory, resetAdminCatalogFilters, clearAdminSearch,
    toggleAddForm, addInventoryGroup, removeInventoryGroup, openSettings,
    removeRow, addNewItem, saveSettings, openNicknameManager, filterUsersList, clearUsersSearch, filterUsersByRole, resetUsersFilters, saveAdminNickname, saveUserConfig, deleteUser,
    kickAgent, nukeAgent, resetMyDeskLock, forceCloseAllDesks, nukeTodaysLedger,
    fixPastManagerDrops, openAuditModal, fetchAuditLogs,
    renderLiveFloorTab, openMyDeskDashboard, peekAtDesk, initiateCloseDesk,
    installPWA, submitClosingReport, updateCloseDeskVariance, renderAppUI, filterStoreCatalog, clearStoreSearch, toggleStoreInStockFilter, resetStoreFilters, fetchTransactionsForDate,
    openEditTx, saveTxEdit, setEditPaymentMethod, toggleEditSplitFields, updateSplitTotal, cancelTxEdit,
    autoCalcEditTotal, deleteTransaction, openTrash, restoreTx, permanentlyDeleteTx,
    emptyTrash, showAuditTrail, healTodaysOpeningStock,
    runLedgerDiagnostic, downloadReportAsPDF, initCustomDropdowns, healDeskTransfers, executeAdminDrawerTransfer, deleteAgentDateData, healDuplicateSessions,
    openRecycleTracker, filterRecycleList, clearRecycleSearch, filterRecycleByStatus, resetRecycleFilters, openAddRecycleModal, submitRecycleApplication, openUpdateRecycleStatusModal, onRecycleStatusChangeSelect, onAddRecycleStatusChange, saveRecycleStatusUpdate, deleteRecycleSimEntry, triggerStoreRecycleSale, populateStoreRecycleSaleOptions, onSelectRecycleSaleNumberChange, confirmRecycleSimSale, setRecycleContactTimeToNow, onRecycleContactTimeClick, onRecycleContactTimeManualChange, onRecycleAgentChange, resetRecycleContactTimeToPrevious,
    promptSimOnboarding, confirmSimOnboarding, cancelSimOnboarding, toggleOnboardingRow, syncOnboardingCheck,
    openCallRates, closeCallRates, filterRatesList, filterRatesByType, resetRatesFilters, clearRatesSearch, openManageRates, closeManageRates, renderManageRatesDashboard, clearManageRatesSearch, openPackageForm, closePackageForm, addRateRow, savePackageData, deletePackage, autoCalcRateTax,
    showPhoneLoginView, hidePhoneLoginView, resetPhoneLoginView, signInWithPhoneAndPin, openLinkPhoneModal, linkPhoneAndPin, togglePinVisibility,
    toggleCenterCashActions, toggleCenterCashCategory
};

// Dynamically bind all Amolnama functions to the global window object.
// This natively replaces the 80+ manual assignments while keeping legacy HTML onclicks working flawlessly.
// RESIDUAL (P2-22): this bridge + CSP 'unsafe-inline' remain until inline
// onclick handlers migrate to addEventListener/delegation tab by tab.
// approveUser is attached to window by admin itself,
// so they are deliberately not imported here (a missing export would break boot).
Object.keys(window.Amolnama).forEach(key => {
    window[key] = window.Amolnama[key];
});

Object.defineProperty(window, 'txListenerUnsubscribe', {
    get: () => getTxListenerUnsubscribe(),
    set: (v) => setTxListenerUnsubscribe(v)
});

// --- AUTHENTICATION LOGIC ---
let isInitialLoad = true;

// Splash watchdog (P3-12): a hung Firebase init must not spin forever —
// after 12s tell staff what to do and offer a retry.
setTimeout(() => {
    const splash = document.getElementById('splash-screen');
    if (splash && splash.classList.contains('active')) {
        const status = document.getElementById('splash-status');
        if (status) status.textContent = 'Still loading… Check internet, then tap Retry.';
        const retry = document.getElementById('splash-retry');
        if (retry) retry.style.display = '';
    }
}, 12000);

initAuth(
    (user) => {
        AppState.realUser = user;
        AppState.currentUser = user;
        AppState.userDisplayName = user.displayName || 'User';
        initUserData(() => {
            if (isInitialLoad) { 
                document.getElementById('splash-screen').classList.remove('active'); 
                isInitialLoad = false; 
            }
            initEodCard();
            initHandoverCard({ embedded: true, startClosed: true });
            initMonthSetupCard({ embedded: true });
            syncStockInBar();
            initCenterMenu();
            // Sales/entry change notices: once per user/device, approved
            // staff only. Dismiss tap only — never blocks the sale flow.
            if (AppState.isApproved !== false && !document.getElementById('modal-pending-approval')) {
                try { showUpdateNotices((AppState.realUser || user).uid); } catch (_) {}
            }
            if (navigator.onLine && window.syncOfflineTransactions) {
                window.syncOfflineTransactions();
            }
        });
    },
    () => {
        AppState.realUser = null;
        AppState.currentUser = null;
        AppState.isImpersonating = false;
        AppState.impersonatingUid = null;
        syncImpersonationBanner();
        if (isInitialLoad) { 
            document.getElementById('splash-screen').classList.remove('active'); 
            isInitialLoad = false; 
        }
    }
);

// ==========================================
//    UI NAVIGATION & CORE APP LOGIC
// ==========================================
export function switchTab(tabId, title) {
    if (document.getElementById('modal-auth')?.classList.contains('active') || document.getElementById('splash-screen')?.classList.contains('active')
        || document.getElementById('pending-approval-screen')?.classList.contains('active')
        || document.getElementById('modal-pending-approval')?.classList.contains('active')) {
        return;
    }
    document.querySelectorAll('.modal-overlay').forEach(m => {
        if (!['modal-auth', 'splash-screen', 'modal-desk-select', 'pending-approval-screen', 'modal-pending-approval'].includes(m.id)) {
            m.classList.remove('active');
        }
    });
    document.querySelectorAll('.tab-content').forEach(tab => tab.classList.remove('active'));
    
    const targetTab = document.getElementById('tab-' + tabId);
    if (targetTab) {
        targetTab.classList.add('active');
        // Force scroll to top, wait for next frame to ensure display:block has applied
        requestAnimationFrame(() => {
            targetTab.scrollTop = 0;
        });
    }
    
    document.querySelectorAll('.nav-item').forEach(btn => {
        btn.classList.remove('active');
        btn.removeAttribute('aria-current');
    });
    const navBtns = document.querySelectorAll('.nav-item');
    const navIndex = { ers: 0, store: 1, desk: 2, floor: 3, report: 4 }[tabId];
    if (navBtns.length >= 5 && navIndex !== undefined) {
        navBtns[navIndex].classList.add('active');
        navBtns[navIndex].setAttribute('aria-current', 'page');
    }
    
    const activeDeskName = (AppState.currentDeskName && AppState.currentDeskName !== 'undefined') ? AppState.currentDeskName : '';
    document.getElementById('header-title').innerText = tabId === 'ers' ? (activeDeskName || AppState.userNickname || AppState.userDisplayName) : title;
    syncHistoricalDateBanner();
    
    // Switch to floor ensures the live floor map renders fresh data reliably
    if (tabId === 'floor') {
        if (typeof window.renderLiveFloorTab === 'function') {
            window.renderLiveFloorTab();
            AppState.needsRender.floor = false; // Clear the flag
        }
    } else if (tabId === 'desk') {
        if (AppState.needsRender.desk && typeof window.renderDeskDashboard === 'function') {
            window.renderDeskDashboard();
            AppState.needsRender.desk = false; // Clear the flag
        }
    } else if (tabId === 'report') {
        initEodCard();
        initHandoverCard({ embedded: true, startClosed: true });
        initMonthSetupCard({ embedded: true });
        syncStockInBar();
        initCenterMenu();
        if (AppState.needsRender.report && typeof window.renderPersonalReport === 'function') {
            window.renderPersonalReport();
            AppState.needsRender.report = false; // Clear the flag
        }
    } else if (tabId === 'store') {
        if (typeof window.renderAppUI === 'function') window.renderAppUI();
    }
}

function toggleMFS() {
    AppState.isMfs = !AppState.isMfs;
    document.querySelectorAll('.sync-cash').forEach(el => el.classList.toggle('active', !AppState.isMfs));
    document.querySelectorAll('.sync-mfs').forEach(el => el.classList.toggle('active', AppState.isMfs));
    document.getElementById('tab-store')?.classList.toggle('is-mfs-active', AppState.isMfs);
    document.querySelector('#tab-store .toggle-switch')?.setAttribute('aria-checked', AppState.isMfs ? 'true' : 'false');
}

function rerenderLedgerScope(scope) {
    if (scope === 'desk') {
        if (typeof window.renderDeskDashboard === 'function') window.renderDeskDashboard();
    } else {
        if (typeof window.renderPersonalReport === 'function') window.renderPersonalReport();
    }
}

function applyDeskFilter(pill, value) {
    setLedgerFilterField('desk', 'category', value || 'all');
    if (pill && pill.parentNode) {
        pill.parentNode.querySelectorAll('.desk-filter-pill').forEach(p => {
            const isMatch = p === pill;
            p.classList.toggle('active', isMatch);
            p.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
        });
        scrollPillIntoView(pill);
    }
    rerenderLedgerScope('desk');
}
window.applyDeskFilter = applyDeskFilter;

function resetDeskFilter() {
    resetLedgerFilters('desk');
    rerenderLedgerScope('desk');
}
window.resetDeskFilter = resetDeskFilter;

function applyPersonalFilter(pill, value) {
    setLedgerFilterField('personal', 'category', value || 'all');
    if (pill && pill.parentNode) {
        pill.parentNode.querySelectorAll('.desk-filter-pill').forEach(p => {
            const isMatch = p === pill;
            p.classList.toggle('active', isMatch);
            p.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
        });
        scrollPillIntoView(pill);
    }
    rerenderLedgerScope('personal');
}
window.applyPersonalFilter = applyPersonalFilter;

function resetPersonalFilter() {
    resetLedgerFilters('personal');
    rerenderLedgerScope('personal');
}
window.resetPersonalFilter = resetPersonalFilter;

function setLedgerSearch(scope, value) {
    setLedgerFilterField(scope, 'search', value || '');
    rerenderLedgerScope(scope);
}
window.setLedgerSearch = setLedgerSearch;

function clearLedgerSearch(scope) {
    const key = scope === 'desk' ? 'desk' : 'personal';
    const input = document.getElementById(`${key}-ledger-search`);
    if (input) {
        input.value = '';
        if (typeof input.focus === 'function') input.focus();
    }
    setLedgerFilterField(key, 'search', '');
    rerenderLedgerScope(key);
}
window.clearLedgerSearch = clearLedgerSearch;

function toggleLedgerFilters(scope) {
    const key = scope === 'desk' ? 'desk' : 'personal';
    const panel = document.getElementById(`${key}-advanced-filters`);
    const btn = document.getElementById(`${key}-filter-toggle`);
    if (!panel) return;
    const isHidden = panel.style.display === 'none' || !panel.style.display;
    panel.style.display = isHidden ? 'block' : 'none';
    if (btn) {
        btn.setAttribute('aria-expanded', isHidden ? 'true' : 'false');
        btn.classList.toggle('is-open', isHidden);
    }
}
window.toggleLedgerFilters = toggleLedgerFilters;

function setLedgerPaymentFilter(scope, payment, btn = null) {
    setLedgerFilterField(scope, 'payment', payment || 'all');
    if (btn && btn.parentNode) {
        btn.parentNode.querySelectorAll('[data-pay-filter]').forEach(el => {
            const isMatch = el === btn;
            el.classList.toggle('active', isMatch);
            el.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
        });
    }
    rerenderLedgerScope(scope);
}
window.setLedgerPaymentFilter = setLedgerPaymentFilter;

function setLedgerStatusFilter(scope, status, btn = null) {
    setLedgerFilterField(scope, 'status', status || 'all');
    if (btn && btn.parentNode) {
        btn.parentNode.querySelectorAll('[data-status-filter]').forEach(el => {
            const isMatch = el === btn;
            el.classList.toggle('active', isMatch);
            el.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
        });
    }
    rerenderLedgerScope(scope);
}
window.setLedgerStatusFilter = setLedgerStatusFilter;

function setLedgerAgentFilter(scope, agent) {
    setLedgerFilterField(scope, 'agent', agent || 'all');
    rerenderLedgerScope(scope);
}
window.setLedgerAgentFilter = setLedgerAgentFilter;

function setLedgerSortFilter(scope, sort) {
    setLedgerFilterField(scope, 'sort', sort || 'newest');
    rerenderLedgerScope(scope);
}
window.setLedgerSortFilter = setLedgerSortFilter;

function clearLedgerFacet(scope, field) {
    clearSingleLedgerFilter(scope, field);
    rerenderLedgerScope(scope);
}
window.clearLedgerFacet = clearLedgerFacet;

window.addEventListener('click', (event) => {
    if (event.target.classList.contains('modal-overlay') && !['modal-auth', 'splash-screen', 'modal-desk-select', 'pending-approval-screen', 'modal-pending-approval', 'modal-nicknames', 'modal-app-alert', 'modal-close-desk', 'modal-edit-tx', 'modal-sim-onboarding', 'modal-select-recycle-sim'].includes(event.target.id)) {
        requestCloseModal(event.target.id);
    }
});

// Nuclear escape hatch: if a modal-overlay is "active" but its content is
// invisible (ghost overlay after a failed animation), force-close it on next touch
// so the app never stays frozen.
window.addEventListener('touchstart', () => {
    document.querySelectorAll('.modal-overlay.active').forEach(overlay => {
        const content = overlay.querySelector('.modal-content, .bottom-sheet');
        if (content) {
            const rect = content.getBoundingClientRect();
            const isInvisible = rect.height === 0 || parseFloat(getComputedStyle(content).opacity) < 0.05;
            if (isInvisible) closeModal(overlay.id);
        }
    });
}, { passive: true });

// Global Keyboard Shortcuts for Desktop Power-Users
document.addEventListener('keydown', (event) => {
    // 1. ESC key: Close top-most active bottom-sheet modal
    if (event.key === 'Escape') {
        const topModalId = getTopModalId();
        const topModal = topModalId ? document.getElementById(topModalId) : null;
        if (topModal) {
            if (!['splash-screen', 'modal-auth', 'modal-desk-select', 'pending-approval-screen', 'modal-pending-approval'].includes(topModal.id)) {
                if (topModal.id === 'modal-sim-onboarding') {
                    cancelSimOnboarding();
                } else if (topModal.id === 'modal-edit-tx') {
                    cancelTxEdit();
                } else if (typeof requestCloseModal === 'function') {
                    requestCloseModal(topModal.id);
                } else if (typeof window.closeModal === 'function') {
                    window.closeModal(topModal.id);
                } else {
                    topModal.classList.remove('active');
                }
                event.preventDefault();
            }
        }
    }
    
    const activeEl = document.activeElement;
    const activeTag = activeEl?.tagName || '';
    const activeRole = activeEl?.getAttribute?.('role');
    const isInputFocused = ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag) || activeRole === 'combobox' || activeEl?.isContentEditable === true;
    const hasActiveModal = document.querySelectorAll('.modal-overlay.active').length > 0;

    // Block all workspace shortcuts while unauthenticated or while any modal is active
    if (!AppState.currentUser || hasActiveModal) return;

    // 2. '/' key: Focus global product search (Ctrl+F stays the browser's find)
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !isInputFocused &&
        !roleIn(AppState.currentUserRole, ['manager', 'owner'])) {
        const searchInput = document.getElementById('store-search');
        if (searchInput) {
            // Switch to storefront tab if not active
            const storeTab = document.getElementById('tab-store');
            if (storeTab && !storeTab.classList.contains('active')) {
                const storePill = document.querySelector('[onclick*="switchTab"][onclick*="store"]');
                if (storePill) storePill.click();
            }
            searchInput.focus();
            searchInput.select();
            event.preventDefault();
        }
    }
    
    // 3. '?' key: discoverable shortcut help
    if (event.key === '?' && !isInputFocused && !event.ctrlKey && !event.metaKey) {
        showFlashMessage('Shortcuts · / Search · Ctrl+M Cash/MFS · Digits ERS · C Clear · Ctrl+Enter Cash');
        event.preventDefault();
        return;
    }

    // 4. 'Ctrl+M' key: Toggle Cash vs MFS mode instantly (not while typing)
    if (event.ctrlKey && !event.metaKey && !isInputFocused && event.key.toLowerCase() === 'm') {
        if (typeof toggleMFS === 'function') {
            toggleMFS();
        } else if (typeof window.toggleMFS === 'function') {
            window.toggleMFS();
        }
        if (typeof showFlashMessage === 'function') {
            showFlashMessage(`Mode: ${AppState.isMfs ? 'MFS' : 'Cash'}`);
        }
        event.preventDefault();
        return;
    }

    // 5. Desktop numeric keypad shortcuts for active ERS tab (with no modal or input focused).
    // Plain Enter deliberately does NOT save (asymmetric Cash default, P2-20):
    // Ctrl+Enter = Cash, Ctrl+Shift+Enter = MFS. C/Delete clear only here, never while typing.
    const isErsActive = document.getElementById('tab-ers')?.classList.contains('active');

    if (isErsActive && !hasActiveModal && !isInputFocused && event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Enter') {
        if ((parseInt(AppState.ui.currentErsAmount, 10) || 0) > 0) {
            event.preventDefault();
            saveErs(event.shiftKey ? 'MFS' : 'Cash');
        }
        return;
    }

    if (isErsActive && !hasActiveModal && !isInputFocused && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (/^[0-9]$/.test(event.key)) {
            event.preventDefault();
            ersKeyPress(event.key);
        } else if (event.key === 'Backspace') {
            event.preventDefault();
            ersBackspace();
        } else if (event.key === 'Delete' || event.key.toLowerCase() === 'c') {
            event.preventDefault();
            ersClear();
        }
    }
});

if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
        setupBottomSheetDrag();
        initCustomDropdowns();
        initDatePickerLabels();
        initErsDigitObserver();
    });

    const handleSessionFreshnessCheck = () => {
        if (document.visibilityState === 'hidden') return;
        if (AppState.currentUser && AppState.currentDeskId) {
            ensureFreshTodaySession({ silent: true }).catch(() => {});
        }
    };

    document.addEventListener('visibilitychange', handleSessionFreshnessCheck);
    window.addEventListener('focus', handleSessionFreshnessCheck);
}
initNetworkStatus();

// Keep .ers-display[data-digits] in sync so CSS can auto-shrink long amounts
// instead of truncating them (P1-21). Covers ERS amount and qty display.
function syncDisplayDigits(el) {
    if (!el) return;
    const digits = String(el.textContent || '').replace(/[^0-9]/g, '').length;
    el.dataset.digits = String(Math.max(1, Math.min(12, digits)));
}
let ersDigitObserver = null;
function initErsDigitObserver() {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const displays = ['ers-display', 'qty-display']
        .map(id => document.getElementById(id)).filter(Boolean);
    displays.forEach(syncDisplayDigits);
    if (ersDigitObserver || displays.length === 0) return;
    ersDigitObserver = new MutationObserver((mutations) => {
        mutations.forEach(mutation => {
            const el = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
            if (el && el.classList && el.classList.contains('ers-display')) syncDisplayDigits(el);
        });
    });
    displays.forEach(el => ersDigitObserver.observe(el, { childList: true, characterData: true, subtree: true }));
}
if (typeof document !== 'undefined' && document.readyState !== 'loading') {
    initErsDigitObserver();
}
