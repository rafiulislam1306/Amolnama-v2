// Cash Actions — standard (Eric, 2027-01-02).
//
// Three actions only: Device Sale, Cash Drop, Receive Cash.
// Cash Handover is NOT a Cash Action: it lives only on the Center
// card (declare / approve / final count). Legacy Cash/MFS Handover
// transactions keep their old labels in history and reports.
//
// Cash Drop is separate from Cash Handover ("Cash Drop alada
// thakbe"): cash given to Manager/Owner during the day. It reduces
// drawer cash (negative cashAmt) and therefore reduces the cash
// still expected at handover, but it is never a Final Submit
// handover row — the Sheet handover comes from the approved
// handover + final count only, so counting a drop there too would
// duplicate it.
//
// Pure logic only: no DOM, no Firestore. UI + writes live in
// transfers.js; classification helpers are shared by reports and
// the EOD modules so every surface agrees on the labels.

export const CASH_ACTIONS = [
    { id: 'device_sale', label: 'Device Sale', hint: 'Model · Qty · Price' },
    { id: 'cash_drop', label: 'Cash Drop', hint: 'Give cash to Manager / Owner' },
    { id: 'receive_cash', label: 'Receive Cash', hint: 'From Manager / Owner' }
];
export const CASH_ACTION_IDS = CASH_ACTIONS.map(a => a.id);
export const COUNTERPARTY_ROLES = ['Manager', 'Owner'];
export const DEVICE_PAYMENTS = ['Cash', 'MFS', 'Split'];
export const MAX_CASH_ACTION_AMOUNT = 999999;
export const MAX_DEVICE_QTY = 10000;

// Old labels that mean a handover in history / EOD aggregation.
// Never offered as a new Cash Action again.
export const LEGACY_HANDOVER_NAMES = [
    'cash handover', 'mfs handover', 'manager drop', 'closing',
    'system auto-handover'
];

const clean = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const num = (v, f = NaN) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : f;
};
export const round2 = (v) => Math.round(num(v, 0) * 100) / 100;

// Cached old screens may still send old action ids. Device/receive
// aliases map to the same action; handover ids do NOT map to Cash
// Drop (different money meaning) — they are rejected so staff use
// the Center Cash Handover card instead.
export function normalizeCashAction(value) {
    const action = clean(value).toLowerCase();
    if (action === 'handset_cash') return 'device_sale';
    if (action === 'receive_float') return 'receive_cash';
    return CASH_ACTION_IDS.includes(action) ? action : '';
}
export const isLegacyHandoverAction = (value) =>
    ['cash_handover', 'mfs_handover', 'drop_manager']
        .includes(clean(value).toLowerCase());

export function isCashDropTx(tx) {
    if (!tx) return false;
    return clean(tx.cashAction).toLowerCase() === 'cash_drop'
        || clean(tx.name).toLowerCase() === 'cash drop';
}
export function isReceiveCashTx(tx) {
    if (!tx) return false;
    const name = clean(tx.name).toLowerCase();
    return clean(tx.cashAction).toLowerCase() === 'receive_cash'
        || name.startsWith('receive cash');
}
export function isDeviceSaleTx(tx) {
    if (!tx) return false;
    return clean(tx.cashAction).toLowerCase() === 'device_sale'
        || clean(tx.cat).toLowerCase() === 'device'
        || Boolean(clean(tx.deviceModel));
}
// History/report/EOD classification of a handover transaction.
// Cash Drop is explicitly not a handover, even though both are
// cash-out adjustments.
export function isHandoverTx(tx) {
    if (!tx || isCashDropTx(tx)) return false;
    const name = clean(tx.name).toLowerCase();
    const payment = clean(tx.payment).toLowerCase();
    return LEGACY_HANDOVER_NAMES.includes(name)
        || payment === 'cash handover'
        || payment === 'mfs handover'
        || payment.includes('dropped to manager');
}

function counterparty(value) {
    const role = COUNTERPARTY_ROLES.find(
        r => r.toLowerCase() === clean(value).toLowerCase());
    return role || '';
}

function amountError(value, label) {
    const n = num(value);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_CASH_ACTION_AMOUNT) {
        return {
            ok: false, field: 'amount',
            error: `Enter ${label} up to ৳${MAX_CASH_ACTION_AMOUNT}.`
        };
    }
    return null;
}

/**
 * Build the transaction fields for one Cash Action.
 * input: { action, amount, model, qty, payment, splitCash,
 *          splitMfs, recipient, source }
 * `amount` is the selling price per device for Device Sale, and
 * the cash amount for Cash Drop / Receive Cash.
 * Returns { ok: true, action, fields } or
 *         { ok: false, field, error } (field = UI field to mark).
 */
export function buildCashAction(input = {}) {
    const rawAction = clean(input.action).toLowerCase();
    if (isLegacyHandoverAction(rawAction)) {
        return {
            ok: false, field: 'action',
            error: 'Cash Handover is in Center. Cash Drop is separate.'
        };
    }
    const action = normalizeCashAction(rawAction);
    if (!action) {
        return { ok: false, field: 'action', error: 'Select an action.' };
    }

    if (action === 'cash_drop') {
        const bad = amountError(input.amount, 'an amount');
        if (bad) return bad;
        const recipientRole = counterparty(input.recipient);
        if (!recipientRole) {
            return {
                ok: false, field: 'counterparty',
                error: 'Select Manager or Owner.'
            };
        }
        const amount = round2(input.amount);
        return {
            ok: true, action,
            fields: {
                type: 'adjustment', name: 'Cash Drop',
                trackAs: 'Physical Cash', amount, qty: 1,
                payment: `Cash Drop to ${recipientRole}`,
                cashAmt: -amount, mfsAmt: 0,
                cashAction: 'cash_drop', recipientRole
            }
        };
    }

    if (action === 'receive_cash') {
        const bad = amountError(input.amount, 'an amount');
        if (bad) return bad;
        const sourceRole = counterparty(input.source);
        if (!sourceRole) {
            return {
                ok: false, field: 'counterparty',
                error: 'Select Manager or Owner.'
            };
        }
        const amount = round2(input.amount);
        return {
            ok: true, action,
            fields: {
                type: 'adjustment',
                // Same label history already uses for Manager;
                // Owner is the same shape. Source also stored
                // as a field, never only in the name.
                name: `Receive Cash from ${sourceRole}`,
                trackAs: 'Physical Cash', amount, qty: 1,
                payment: 'Cash In',
                cashAmt: amount, mfsAmt: 0,
                cashAction: 'receive_cash', sourceRole
            }
        };
    }

    // Device Sale — order: Model, Qty, Price, Payment, Total.
    const model = clean(input.model);
    if (!model) {
        return {
            ok: false, field: 'model',
            error: 'Select existing model. New model: Stock In first.'
        };
    }
    const qty = num(input.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_DEVICE_QTY) {
        return {
            ok: false, field: 'qty',
            error: `Enter qty 1–${MAX_DEVICE_QTY}.`
        };
    }
    const badPrice = amountError(input.amount, 'a selling price');
    if (badPrice) return badPrice;
    const unitPrice = round2(input.amount);
    const amount = round2(unitPrice * qty);
    if (amount > MAX_CASH_ACTION_AMOUNT) {
        return {
            ok: false, field: 'amount',
            error: `Total must be up to ৳${MAX_CASH_ACTION_AMOUNT}.`
        };
    }
    const method = DEVICE_PAYMENTS.find(
        p => p.toLowerCase() === clean(input.payment).toLowerCase());
    if (!method) {
        return {
            ok: false, field: 'payment',
            error: 'Select Cash, MFS, or Split.'
        };
    }
    let cashAmt = 0;
    let mfsAmt = 0;
    let payment = method;
    if (method === 'Cash') {
        cashAmt = amount;
    } else if (method === 'MFS') {
        mfsAmt = amount;
    } else {
        cashAmt = round2(input.splitCash);
        mfsAmt = round2(input.splitMfs);
        if (input.splitCash === '' || input.splitCash == null
            || input.splitMfs === '' || input.splitMfs == null
            || !Number.isFinite(num(input.splitCash))
            || !Number.isFinite(num(input.splitMfs))
            || cashAmt < 0 || mfsAmt < 0) {
            return {
                ok: false, field: 'split',
                error: 'Split Cash and MFS cannot be negative.'
            };
        }
        if (Math.abs(round2(cashAmt + mfsAmt) - amount) > 0.01) {
            return {
                ok: false, field: 'split',
                error: `Split must add up to Total ৳${amount}.`
            };
        }
        // A split with one side at zero is just Cash or MFS;
        // label it honestly instead of blocking the sale.
        if (cashAmt === 0) payment = 'MFS';
        else if (mfsAmt === 0) payment = 'Cash';
    }
    return {
        ok: true, action,
        fields: {
            type: 'Item', name: model, trackAs: model,
            amount, qty, payment, cashAmt, mfsAmt,
            cat: 'device', deviceModel: model, unitPrice,
            cashAction: 'device_sale'
        }
    };
}

// Device total for the form's Total row (0 until qty + price valid).
export function deviceSaleTotal(qty, unitPrice) {
    const q = num(qty);
    const p = num(unitPrice);
    if (!Number.isInteger(q) || q < 1 || !Number.isFinite(p) || p <= 0) {
        return 0;
    }
    return round2(q * p);
}

// Report bucket for a transaction. New actions keep their own
// bucket (Cash Drop separate, never folded into Cash Handover);
// legacy handover labels keep theirs for history compatibility.
export function classifyCashAction(tx) {
    if (!tx) return null;
    if (isCashDropTx(tx)) return 'cash_drop';
    if (isReceiveCashTx(tx)) return 'receive_float';
    if (isDeviceSaleTx(tx)) return 'device_sale';
    if (clean(tx.type).toLowerCase() !== 'adjustment') return null;
    const name = clean(tx.name).toLowerCase();
    const payment = clean(tx.payment).toLowerCase();
    if (name.includes('handset') || clean(tx.handsetModel)) {
        return 'device_sale';
    }
    if (name === 'mfs handover' || payment === 'mfs handover') {
        return 'mfs_handover';
    }
    if (name.includes('float') || payment.includes('float')
        || payment.includes('cash in')) return 'receive_float';
    // Legacy Manager Drop / Closing / Expense cash-outs display as
    // Cash Handover. There is no Expense option or label.
    return 'cash_handover';
}
