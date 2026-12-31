// Offline cash/stock rule (Eric decision, 2026-12-31): cash actions,
// stock movements, Stock In and Cash Handover need a live connection.
// Offline they are blocked with a clear message — never queued, so
// cash/stock can never sync later against a changed drawer. Sales
// entries keep their existing offline queue (money must not vanish).

export function isOnline(nav = typeof navigator !== 'undefined' ? navigator : null) {
    return !nav || nav.onLine !== false;
}

export function connectionRequiredMessage(action) {
    return `${action} needs an internet connection. Nothing was saved. Connect and try again.`;
}

// Returns the block message when offline, null when the action may run.
export function offlineBlock(action, nav) {
    return isOnline(nav) ? null : connectionRequiredMessage(action);
}
