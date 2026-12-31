// Pure helpers for the approved existing-app redesign (2026-12-16).
// Display-only: no money logic, data shape, or sale-flow changes.
import { num, roundMoney } from './helpers.js';
import { GP_SHIELD_PRICE, isGpShieldName } from './gp-shield.js';

/** ERS CASH/MFS save buttons are disabled until a positive amount is typed. */
export function isErsSaveDisabled(amount) {
    const value = num(amount);
    return !Number.isFinite(value) || value <= 0;
}

/**
 * Today's ERS total for the signed-in agent (display only).
 * Counts non-deleted ERS Flexiload sales on dateStr; when agentId is given,
 * only that agent's sales. Amounts are coerced (type-confused docs safe).
 */
export function computeErsTodayTotal(transactions, { dateStr = '', agentId = null } = {}) {
    if (!Array.isArray(transactions)) return 0;
    let total = 0;
    for (const tx of transactions) {
        if (!tx || tx.isDeleted) continue;
        const shield = isGpShieldName(tx.name);
        if (!shield && tx.name !== 'ERS Flexiload' && tx.type !== 'ERS') continue;
        if (dateStr && tx.dateStr !== dateStr) continue;
        if (agentId && tx.agentId !== agentId) continue;
        // GP Shield is 51 taka ERS money; legacy 0-amount rows count 51.
        total += shield
            ? Math.max(0, num(tx.amount)) || GP_SHIELD_PRICE * Math.max(1, num(tx.qty) || 1)
            : Math.max(0, num(tx.amount));
    }
    return roundMoney(total);
}

/**
 * Live Close Desk cash variance while counting (display only).
 * Returns null until the agent types a counted amount, so the UI can
 * show a neutral hint instead of a scary shortage of the full drawer.
 */
export function computeLiveCashVariance(expectedCash, countedRaw) {
    if (countedRaw === null || countedRaw === undefined || String(countedRaw).trim() === '') {
        return null;
    }
    const counted = Number(countedRaw);
    if (!Number.isFinite(counted) || counted < 0) return null;
    const expected = roundMoney(num(expectedCash));
    const actual = roundMoney(counted);
    const variance = roundMoney(actual - expected);
    return {
        expectedCash: expected,
        actualCash: actual,
        variance,
        state: variance === 0 ? 'exact' : (variance > 0 ? 'over' : 'short')
    };
}

export function formatLiveVarianceLabel(result) {
    if (!result) return 'Counted cash likhle variance ekhane dekhabe.';
    const abs = Math.abs(result.variance).toLocaleString('en-IN');
    if (result.state === 'exact') return 'Variance: 0 Tk — drawer milche ✓';
    if (result.state === 'over') return `Variance: +${abs} Tk beshi`;
    return `Variance: −${abs} Tk kom (shortage)`;
}
