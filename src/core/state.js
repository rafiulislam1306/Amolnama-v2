// src/core/state.js

// Immutable template for a clean slate
const INITIAL_STATE = {
    currentUser: null,
    userDisplayName: 'ERS',
    userNickname: '',
    currentUserRole: 'user',
    canPerformCashActions: false,
    realUser: null,
    realUserRole: 'user',
    realUserDisplayName: '',
    realUserNickname: '',
    isImpersonating: false,
    impersonatingUid: null,
    impersonationStartedAt: null,
    // Approval gate (P0-1): default true so grandfathered/existing sessions
    // are never locked out before their user doc loads; app-init sets the
    // real values from Firestore (approved === false / disabled blocks).
    isApproved: true,
    realUserApproved: true,
    lastError: null,
    
    currentDeskId: null,
    currentSessionId: null,
    currentSessionDate: '',
    currentDeskName: '',
    viewingDeskId: null,
    currentOpeningCash: 0,
    currentOpeningInv: {},
    
    globalCatalog: {},
    globalInventoryGroups: [],
    globalTransferAgentsCount: 6,
    globalLowStockThreshold: 5,
    
    transactions: [],
    trashTransactions: [],

    
    isMfs: false,
    // EOD Reconciliation feature flag (Phase 1). Default OFF = app exactly
    // as today; set from global/settings.eodReconciliation in app-init.
    eodReconciliation: false,
    // EOD Final Submit endpoint (Phase 4). From global/settings
    // eodSheetEndpointUrl / eodSheetSecret in app-init. Never hardcoded,
    // logged, displayed or cached to localStorage.
    eodSheetEndpointUrl: '',
    eodSheetSecret: '',
    needsRender: { desk: true, report: true, floor: true },
    
    ui: {
        currentErsAmount: '0',
        currentItemName: '',
        currentItemPrice: 0,
        currentQty: '1',
        currentEditTxId: null
    }
};

// Deep clone initial state so the app starts fresh
// This object holds all the global variables for the application
export const AppState = structuredClone(INITIAL_STATE);

// Call this during logout or forced desk closures to clear memory safely
export function resetAppState() {
    const freshState = structuredClone(INITIAL_STATE);
    Object.keys(freshState).forEach(key => {
        AppState[key] = freshState[key];
    });
}