// Stock In entry (Admin / Manager / Owner only).
// Posts one receipt to the Sheet endpoint as type "stock-in". The
// deterministic stockInId makes an exact retry idempotent in Apps
// Script; Firestore audit_logs records pending / verified / failed.
// Spark: two small audit writes, no listeners, no extra reads except
// the audit existence check inside each audit transaction.
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { STOCK_IN_ITEMS } from '../core/constants.js';
import { escapeHtml, getStrictDate, roundMoney } from '../utils/helpers.js';
import {
    clearInputError, closeModal, openModal,
    refreshCustomDropdowns, setButtonLoading, showAppAlert, showFlashMessage
} from '../utils/ui-helpers.js';
import { endpointConfig, hashString } from '../utils/sheet-endpoint.js';
import { offlineBlock } from '../utils/online-guard.js';

export const STOCK_IN_ROLES = ['admin', 'manager', 'center_manager', 'owner'];
export function canStockIn(role) {
    return STOCK_IN_ROLES.includes(String(role || '').toLowerCase());
}

function clean(value) {
    return String(value === null || value === undefined ? '' : value)
        .trim().replace(/\s+/g, ' ');
}
function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
export function stockInDateKey(dateStr) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(clean(dateStr));
    return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
function validCalendarDate(dateStr) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(clean(dateStr));
    if (!m) return false;
    const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return d.getDate() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1
        && d.getFullYear() === Number(m[3]);
}

export function validateStockIn(input = {}, { todayStr = '' } = {}) {
    const errors = [];
    const date = clean(input.date);
    const item = clean(input.item);
    const qty = num(input.qty, NaN);
    const liftingPrice = roundMoney(num(input.liftingPrice, NaN));
    const invoice = clean(input.invoice).slice(0, 80);
    if (!validCalendarDate(date)) errors.push('Enter a valid date.');
    if (todayStr && validCalendarDate(date) && validCalendarDate(todayStr)) {
        if (stockInDateKey(date).slice(0, 7) !== stockInDateKey(todayStr).slice(0, 7)) {
            errors.push('Date must be in the current month.');
        }
        if (stockInDateKey(date) > stockInDateKey(todayStr)) {
            errors.push('Date cannot be in the future.');
        }
    }
    if (!item || item.length > 80 || /^[=+\-@\t]/.test(item)) errors.push('Select an item or model.');
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        errors.push('Quantity must be a whole number from 1 to 100,000.');
    }
    if (!(liftingPrice > 0) || liftingPrice > 10000000) {
        errors.push('Enter a valid lifting price.');
    }
    if (!invoice || /^[=+\-@\t]/.test(invoice)) errors.push('Enter the invoice number.');
    return {
        ok: errors.length === 0,
        errors,
        value: { date, item, qty, liftingPrice, invoice }
    };
}

export function stockInHashOf(value, actorUid = '') {
    return hashString([
        stockInDateKey(value.date), clean(value.item), String(num(value.qty)),
        String(roundMoney(num(value.liftingPrice))), clean(value.invoice),
        clean(actorUid)
    ].join('|'));
}

export function buildStockInPayload(input, actor = {}, opts = {}) {
    const check = validateStockIn(input, opts);
    if (!check.ok) return { ok: false, errors: check.errors, payload: null };
    const value = check.value;
    const hash = stockInHashOf(value, actor.uid);
    const dateKey = stockInDateKey(value.date);
    return {
        ok: true,
        errors: [],
        payload: {
            v: 1,
            type: 'stock-in',
            stockInId: `stockin_${dateKey}_${hash.slice(0, 12)}`,
            hash,
            date: value.date,
            dateKey,
            item: value.item,
            qty: value.qty,
            liftingPrice: value.liftingPrice,
            invoice: value.invoice,
            total: roundMoney(value.qty * value.liftingPrice),
            by: clean(actor.name).slice(0, 80),
            actor: {
                uid: clean(actor.uid),
                name: clean(actor.name).slice(0, 80),
                role: clean(actor.role).toLowerCase()
            }
        }
    };
}

export function buildStockInAudit(payload, actor, status) {
    return {
        byUid: actor.uid,
        byName: clean(actor.name).slice(0, 120),
        byRole: clean(actor.role).toLowerCase(),
        action: `stock-in-${status}`,
        dateStr: payload.date,
        details: {
            stockInId: payload.stockInId,
            hash: payload.hash,
            item: payload.item,
            qty: payload.qty,
            liftingPrice: payload.liftingPrice,
            invoice: payload.invoice,
            total: payload.total,
            status
        },
        at: serverTimestamp()
    };
}

export async function postStockIn(config, payload, {
    fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
    timeoutMs = 30000
} = {}) {
    if (!config?.configured) throw new Error(config?.error || 'Sheet endpoint is not configured.');
    if (!fetchImpl) throw new Error('Network is not available on this device.');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let response;
    try {
        response = await fetchImpl(config.url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ ...payload, secret: config.secret }),
            ...(controller ? { signal: controller.signal } : {})
        });
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error('Sheet endpoint timed out. Save again — the same Stock In will not duplicate.');
        }
        throw new Error('Sheet endpoint could not be reached. Check connection, then save again.');
    } finally {
        if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') {
        throw new Error('Sheet endpoint returned an unreadable response. Save again — it is safe to repeat.');
    }
    if (data.ok !== true) {
        throw new Error(`Sheet endpoint rejected Stock In: ${String(data.error || 'unknown error').slice(0, 200)}`);
    }
    if (data.stockInId !== payload.stockInId || data.hash !== payload.hash) {
        throw new Error('Sheet proof does not match this Stock In. Save again to re-check.');
    }
    return data;
}

async function writeAuditOnce(payload, actor, status) {
    const ref = doc(db, 'audit_logs', `${payload.stockInId}_${status}`);
    await runTransaction(db, async (txn) => {
        const snap = await txn.get(ref);
        if (!snap.exists()) txn.set(ref, buildStockInAudit(payload, actor, status));
    });
}

export function stockInItemOptions(state = AppState) {
    const seen = new Set();
    const options = [];
    const add = (name) => {
        const item = clean(name);
        const key = item.toLowerCase();
        if (!item || item === 'Physical Cash' || seen.has(key)) return;
        seen.add(key);
        options.push(item);
    };
    STOCK_IN_ITEMS.forEach(add);
    const deviceRe = /^(gdl|benco|zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|realme|xiaomi|oppo|vivo|redmi|handset|pocket router|modem)\b/i;
    Object.values(state.globalCatalog || {}).forEach(item => {
        if (item?.cat === 'device' || deviceRe.test(clean(item?.name))) add(item?.name);
    });
    (state.globalInventoryGroups || []).forEach(add);
    return options;
}

export function syncStockInBar() {
    const bar = typeof document !== 'undefined'
        ? document.getElementById('stock-in-bar') : null;
    if (bar) bar.style.display = canStockIn(AppState.currentUserRole) ? 'block' : 'none';
}

function isoToGb(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean(iso));
    return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
}
function gbToIso(dateStr) {
    return stockInDateKey(dateStr);
}

export function openStockInModal() {
    if (!canStockIn(AppState.currentUserRole)) {
        showAppAlert('Access Denied', 'Only Admin, Manager or Owner can add Stock In.');
        return;
    }
    if (AppState.isImpersonating) {
        showAppAlert('Access Denied', 'Stop impersonation first, so the audit names the real actor.');
        return;
    }
    const itemEl = document.getElementById('stock-in-item');
    if (itemEl) {
        itemEl.innerHTML = '<option value="" disabled selected>Select item or model</option>'
            + stockInItemOptions().map(item =>
                `<option value="${escapeHtml(item)}">${escapeHtml(item)}</option>`).join('');
    }
    const dateEl = document.getElementById('stock-in-date');
    if (dateEl) dateEl.value = gbToIso(getStrictDate());
    for (const id of ['stock-in-qty', 'stock-in-price', 'stock-in-invoice']) {
        const el = document.getElementById(id);
        if (el) { el.value = ''; clearInputError(el); }
    }
    clearInputError(itemEl);
    clearInputError(dateEl);
    refreshCustomDropdowns(itemEl);
    openModal('modal-stock-in');
}

let saving = false;
export async function saveStockIn() {
    if (saving) return;
    // Eric decision 2026-12-31: offline stock is blocked, never queued.
    const offlineMsg = offlineBlock('Stock In');
    if (offlineMsg) { showAppAlert('Connection Required', offlineMsg); return; }
    if (!canStockIn(AppState.currentUserRole)) {
        showAppAlert('Access Denied', 'Only Admin, Manager or Owner can add Stock In.');
        return;
    }
    if (AppState.isImpersonating || !AppState.currentUser) {
        showAppAlert('Access Denied', 'Sign in as yourself before adding Stock In.');
        return;
    }
    const actor = {
        uid: AppState.realUser?.uid || AppState.currentUser.uid,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: String(AppState.currentUserRole || '').toLowerCase()
    };
    const fields = {
        date: document.getElementById('stock-in-date'),
        item: document.getElementById('stock-in-item'),
        qty: document.getElementById('stock-in-qty'),
        price: document.getElementById('stock-in-price'),
        invoice: document.getElementById('stock-in-invoice')
    };
    Object.values(fields).forEach(clearInputError);
    const built = buildStockInPayload({
        date: isoToGb(fields.date?.value),
        item: fields.item?.value,
        qty: fields.qty?.value,
        liftingPrice: fields.price?.value,
        invoice: fields.invoice?.value
    }, actor, { todayStr: getStrictDate() });
    if (!built.ok) {
        showAppAlert('Check Stock In', built.errors[0]);
        return;
    }
    const config = endpointConfig(AppState);
    if (!config.configured) {
        showAppAlert('Stock In Not Ready', 'Sheet endpoint is not configured. Admin: add the Apps Script URL and secret in Settings.');
        return;
    }
    const payload = built.payload;
    const btn = document.querySelector('#modal-stock-in .btn-primary-full');
    saving = true;
    setButtonLoading(btn, true, 'Saving…');
    try {
        await writeAuditOnce(payload, actor, 'pending');
        const proof = await postStockIn(config, payload);
        try {
            await writeAuditOnce(payload, actor, 'verified');
        } catch (_) {
            showAppAlert('Saved — Audit Pending',
                'Stock In is saved to the Sheet. Audit could not be recorded. Save again to retry the audit; it will not duplicate.');
            return;
        }
        closeModal('modal-stock-in');
        showFlashMessage(proof.duplicate ? 'Stock In already saved.' : 'Stock In saved.');
    } catch (error) {
        try { await writeAuditOnce(payload, actor, 'failed'); } catch (_) { /* best effort */ }
        showAppAlert('Stock In Failed', error?.message || 'Could not save Stock In. Try again.');
    } finally {
        saving = false;
        setButtonLoading(btn, false);
    }
}
