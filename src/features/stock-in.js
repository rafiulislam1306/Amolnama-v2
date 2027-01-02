// Stock In entry (Admin / Manager / Owner only).
// Posts one receipt to the Sheet endpoint as type "stock-in". The
// deterministic stockInId makes an exact retry idempotent in Apps
// Script; Firestore audit_logs records pending / verified / failed.
// Spark: two small audit writes, no listeners, no extra reads except
// the audit existence check inside each audit transaction.
import { doc, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { DEVICE_MODELS, STOCK_IN_ITEMS } from '../core/constants.js';
import {
    DEVICE_MODEL_CATEGORIES, attachModelCombobox, exactModelMatch,
    inferModelCategory, loadCustomDeviceModels, modelKey,
    normalizeModelName, rememberCustomDeviceModel
} from './device-models.js';
import { getStrictDate, roundMoney } from '../utils/helpers.js';
import {
    clearInputError, closeModal, openModal,
    setButtonLoading, showAppAlert, showFlashMessage
} from '../utils/ui-helpers.js';
import { endpointConfig, hashString } from '../utils/sheet-endpoint.js';
import { offlineBlock } from '../utils/online-guard.js';

import { MANAGER_ROLES, isManagerRole, normalizeRole } from '../utils/roles.js';
export const STOCK_IN_ROLES = MANAGER_ROLES;
export const canStockIn = isManagerRole;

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

const BUILT_IN_MODEL_BY_KEY = new Map(
    DEVICE_MODELS.map(model => [modelKey(model), model]));
const STOCK_ITEM_KEYS = new Set(STOCK_IN_ITEMS.map(modelKey));

function canonicalModelCategory(value) {
    const wanted = clean(value).toLowerCase();
    return DEVICE_MODEL_CATEGORIES.find(c => c.toLowerCase() === wanted) || '';
}

export function validateStockIn(input = {}, { todayStr = '', activeMonthKey = '' } = {}) {
    const errors = [];
    const date = clean(input.date);
    // A built-in model keeps its exact registry name (spelling and
    // spacing); anything else is whitespace-normalised as before.
    const item = BUILT_IN_MODEL_BY_KEY.get(modelKey(input.item))
        || normalizeModelName(input.item);
    // Typed name with no existing item = new model, auto-added by
    // the Sheet on save. An existing item is never "new", and the
    // category is inferred when not given — no Add/category field.
    const isNewModel = input.isNewModel === true
        && !STOCK_ITEM_KEYS.has(modelKey(item));
    const modelCategory = isNewModel
        ? canonicalModelCategory(input.modelCategory)
            || inferModelCategory(item)
        : '';
    const qty = num(input.qty, NaN);
    const liftingPrice = roundMoney(num(input.liftingPrice, NaN));
    const invoice = clean(input.invoice).slice(0, 80);
    if (!validCalendarDate(date)) errors.push('Enter a valid date.');
    if (validCalendarDate(date) && /^\d{4}-\d{2}$/.test(activeMonthKey)) {
        // Active workbook governs destination: rolled back to Dec
        // on 2 Jan, a Dec date writes Dec; a Jan date is blocked
        // instead of silently landing in the Jan sheet.
        if (stockInDateKey(date).slice(0, 7) !== activeMonthKey) {
            errors.push(`Active sheet is ${activeMonthKey}. `
                + 'Use a date in the active month, or Activate the other month first.');
        }
    } else if (todayStr && validCalendarDate(date) && validCalendarDate(todayStr)) {
        if (stockInDateKey(date).slice(0, 7) !== stockInDateKey(todayStr).slice(0, 7)) {
            errors.push('Date must be in the current month.');
        }
    }
    if (todayStr && validCalendarDate(date) && validCalendarDate(todayStr)
        && stockInDateKey(date) > stockInDateKey(todayStr)) {
        errors.push('Date cannot be in the future.');
    }
    if (!item || item.length > 80 || /^[=+\-@\t]/.test(item)) {
        errors.push('Enter item or model.');
    }
    if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        errors.push('Qty must be 1–100,000.');
    }
    if (!(liftingPrice > 0) || liftingPrice > 10000000) {
        errors.push('Enter a valid lifting price.');
    }
    if (!invoice || /^[=+\-@\t]/.test(invoice)) errors.push('Enter invoice number.');
    return {
        ok: errors.length === 0,
        errors,
        value: {
            date, item, qty, liftingPrice, invoice,
            isNewModel, modelCategory
        }
    };
}

export function stockInHashOf(value, actorUid = '') {
    const parts = [
        stockInDateKey(value.date),
        // Exact item name; validateStockIn already canonicalised it, so
        // existing items hash exactly as before.
        String(value.item === null || value.item === undefined ? '' : value.item).trim(),
        String(num(value.qty)),
        String(roundMoney(num(value.liftingPrice))), clean(value.invoice),
        clean(actorUid)
    ];
    // New-model fields join the hash only for a new model, so every
    // existing Stock In payload keeps its old hash and stockInId.
    if (value.isNewModel === true) {
        parts.push('new-model', canonicalModelCategory(value.modelCategory));
    }
    return hashString(parts.join('|'));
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
            targetMonthKey: /^\d{4}-\d{2}$/.test(opts.activeMonthKey || '')
                ? opts.activeMonthKey : dateKey.slice(0, 7),
            item: value.item,
            qty: value.qty,
            liftingPrice: value.liftingPrice,
            invoice: value.invoice,
            total: roundMoney(value.qty * value.liftingPrice),
            ...(value.isNewModel
                ? { isNewModel: true, modelCategory: value.modelCategory }
                : {}),
            by: clean(actor.name).slice(0, 80),
            actor: {
                uid: clean(actor.uid),
                name: clean(actor.name).slice(0, 80),
                role: normalizeRole(actor.role)
            }
        }
    };
}

export function buildStockInAudit(payload, actor, status) {
    return {
        byUid: actor.uid,
        byName: clean(actor.name).slice(0, 120),
        byRole: normalizeRole(actor.role),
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
            ...(payload.isNewModel === true
                ? { isNewModel: true, modelCategory: payload.modelCategory }
                : {}),
            status
        },
        at: serverTimestamp()
    };
}

export async function postStockIn(config, payload, {
    fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
    timeoutMs = 90000
} = {}) {
    if (!config?.configured) throw new Error(config?.error || 'Sheet endpoint not configured.');
    if (!fetchImpl) throw new Error('Network unavailable.');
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
            throw new Error('Sheet timed out. Save again — no duplicate.');
        }
        throw new Error('Sheet unreachable. Check connection, save again.');
    } finally {
        if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') {
        throw new Error('Sheet reply unreadable. Save again — safe to repeat.');
    }
    if (data.ok !== true) {
        throw new Error(`Sheet rejected Stock In: ${String(data.error || 'unknown error').slice(0, 200)}`);
    }
    if (data.stockInId !== payload.stockInId || data.hash !== payload.hash) {
        throw new Error('Sheet proof mismatch. Save again to re-check.');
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

// Stock items + exact 157 device models + models created through
// Stock In on this device + extra device names from Catalog /
// Inventory Groups. First exact name wins; duplicates never repeat.
export function stockInItemOptions(state = AppState, {
    customModels = loadCustomDeviceModels()
} = {}) {
    const seen = new Set();
    const options = [];
    const add = (name) => {
        const item = String(name === null || name === undefined ? '' : name).trim();
        const key = modelKey(item);
        if (!item || item === 'Physical Cash' || seen.has(key)) return;
        seen.add(key);
        options.push(item);
    };
    STOCK_IN_ITEMS.forEach(add);
    (customModels || []).forEach(model => add(model?.name));
    const deviceRe = /^(gdl|benco|zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|infinx|realme|xiaomi|oppo|vivo|redmi|lava|honor|honer|proton|nubia|motorolla|motorola|handset|pocket router|modem)\b/i;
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

// One Item / Model field (Eric, 2027-01-02): type to search, tap a
// suggestion for an existing item, or type a new exact model name —
// saving the lifting auto-adds it to the Sheet. No Add option.
let stockInOptions = [];

function syncStockInHint() {
    const itemEl = document.getElementById('stock-in-item');
    const hint = document.getElementById('stock-in-item-hint');
    if (!itemEl || !hint) return;
    const typed = normalizeModelName(itemEl.value);
    hint.textContent = typed && !exactModelMatch(stockInOptions, typed)
        ? `New ${inferModelCategory(typed)} model — adds on save.`
        : '';
}

export function openStockInModal() {
    if (!canStockIn(AppState.currentUserRole)) {
        showAppAlert('Access Denied', 'Admin, Manager or Owner only.');
        return;
    }
    if (AppState.isImpersonating) {
        showAppAlert('Acting as User', 'Return to your Admin account first.');
        return;
    }
    stockInOptions = stockInItemOptions();
    const itemEl = document.getElementById('stock-in-item');
    if (itemEl) {
        itemEl.value = '';
        clearInputError(itemEl);
        attachModelCombobox(
            itemEl, document.getElementById('stock-in-item-list'), {
                getOptions: () => stockInOptions,
                onInput: () => {
                    clearInputError(itemEl);
                    syncStockInHint();
                }
            });
    }
    syncStockInHint();
    const dateEl = document.getElementById('stock-in-date');
    if (dateEl) dateEl.value = gbToIso(getStrictDate());
    // Rolled back to a previous month: default to its last day so
    // the entry lands in the Active sheet, not today's month.
    import('./month-setup-store.js')
        .then(({ loadActiveMonthKey }) => loadActiveMonthKey())
        .then(activeMonthKey => {
            if (!dateEl || !/^\d{4}-\d{2}$/.test(activeMonthKey)) return;
            const todayIso = gbToIso(getStrictDate());
            if (todayIso.slice(0, 7) === activeMonthKey) return;
            const [y, m] = activeMonthKey.split('-').map(Number);
            const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
            dateEl.value = `${activeMonthKey}-${String(last).padStart(2, '0')}`;
        })
        .catch(() => { /* save guard still checks */ });
    for (const id of ['stock-in-qty', 'stock-in-price', 'stock-in-invoice']) {
        const el = document.getElementById(id);
        if (el) { el.value = ''; clearInputError(el); }
    }
    clearInputError(dateEl);
    openModal('modal-stock-in');
}

let saving = false;
export async function saveStockIn() {
    if (saving) return;
    // Eric decision 2026-12-31: offline stock is blocked, never queued.
    const offlineMsg = offlineBlock('Stock In');
    if (offlineMsg) { showAppAlert('Connection Required', offlineMsg); return; }
    if (!canStockIn(AppState.currentUserRole)) {
        showAppAlert('Access Denied', 'Admin, Manager or Owner only.');
        return;
    }
    if (AppState.isImpersonating || !AppState.currentUser) {
        showAppAlert('Access Denied', 'Sign in as yourself first.');
        return;
    }
    const actor = {
        uid: AppState.realUser?.uid || AppState.currentUser.uid,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: normalizeRole(AppState.currentUserRole)
    };
    const fields = {
        date: document.getElementById('stock-in-date'),
        item: document.getElementById('stock-in-item'),
        qty: document.getElementById('stock-in-qty'),
        price: document.getElementById('stock-in-price'),
        invoice: document.getElementById('stock-in-invoice')
    };
    Object.values(fields).forEach(clearInputError);
    if (!stockInOptions.length) stockInOptions = stockInItemOptions();
    // Existing exact name saves as that item; any other typed name
    // is a new model the Sheet auto-adds with this lifting.
    const typed = normalizeModelName(fields.item?.value);
    const existing = exactModelMatch(stockInOptions, typed);
    let activeMonthKey = '';
    try {
        const { loadActiveMonthKey } = await import('./month-setup-store.js');
        activeMonthKey = await loadActiveMonthKey();
    } catch (_) {
        showAppAlert('Check Stock In',
            'Could not check the Active sheet. Nothing was written.');
        return;
    }
    const built = buildStockInPayload({
        date: isoToGb(fields.date?.value),
        item: existing || typed,
        qty: fields.qty?.value,
        liftingPrice: fields.price?.value,
        invoice: fields.invoice?.value,
        ...(typed && !existing ? {
            isNewModel: true,
            modelCategory: inferModelCategory(typed)
        } : {})
    }, actor, { todayStr: getStrictDate(), activeMonthKey });
    if (!built.ok) {
        showAppAlert('Check Stock In', built.errors[0]);
        return;
    }
    const config = endpointConfig(AppState);
    if (!config.configured) {
        showAppAlert('Sheet Not Set Up', 'Admin: add Sheet endpoint URL and secret in Settings.');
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
            showAppAlert('Saved · Audit Pending',
                'Saved to Sheet. Audit not recorded. Save again to retry audit — no duplicate.');
            return;
        }
        let modelAdded = false;
        if (payload.isNewModel === true) {
            const stored = rememberCustomDeviceModel({
                name: payload.item, category: payload.modelCategory
            });
            modelAdded = stored.some(m => modelKey(m.name) === modelKey(payload.item));
            if (modelAdded) stockInOptions = stockInItemOptions();
        }
        closeModal('modal-stock-in');
        showFlashMessage(proof.duplicate
            ? 'Stock In already saved.'
            : modelAdded ? 'Stock In saved. Model added.' : 'Stock In saved.');
    } catch (error) {
        try { await writeAuditOnce(payload, actor, 'failed'); } catch (_) { /* best effort */ }
        showAppAlert('Stock In Failed', error?.message || 'Could not save Stock In. Try again.');
    } finally {
        saving = false;
        setButtonLoading(btn, false);
    }
}
