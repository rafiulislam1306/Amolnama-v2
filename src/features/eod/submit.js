// src/features/eod/submit.js
//
// Pure Phase 4 Final Submit logic: Sheet payload, pre-submit checklist,
// deterministic submit id + quantities hash, read-back verification.
// No DOM, no Firestore, no network. Execution lives in ./submit-store.js
// (lazy-loaded only when Final Submit / submitted-day Reopen is tapped;
// flag OFF never loads either module).
//
// Eric's decisions encoded here: Deactivation qty from AgentWise report;
// MySIM qty, device sales and handovers from app entries; Ownership
// Transfer FOC, refunds and SIM Verification excluded (never written);
// anjam = Shovon is already
// resolved by matching.js; GP Shield is already inside the ERS amount.
// Sheet conventions (validated against Dec 2026): Normal Kit qty =
// paid Regular Kit + FOC Regular (FOC Normal is the offsetting service
// row); eSIM Kit qty = paid eSIM Kit + FOC eSIM; Pair SIM consumes
// 2x No. 1 Plan in AgentWise, so Sheet No. 1 Plan = total - 2x Pair SIM
// and Pair SIM gets its own row. Quantities are report quantities (the
// AgentWise actuals the day was reconciled to); an accepted variance
// where only the app has the item still writes the app quantity, so a
// known sale is never silently dropped to zero.

import { dateKeyOf, isLockedState, round2, unresolvedDifferences } from './lock.js';
import { endpointConfig, hashString } from '../../utils/sheet-endpoint.js';
import { DEVICE_MODELS } from '../../core/constants.js';
import { isCashDropTx } from '../cash-actions.js';
import { isManagerRole } from '../../utils/roles.js';

export { endpointConfig, hashString };

export const EOD_SUBMIT_ROLES = ['admin', 'super_admin', 'manager', 'owner', 'center_manager'];
export function canSubmitDay(role) {
    return isManagerRole(role);
}

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
function clean(value) {
    return String(value === null || value === undefined ? '' : value)
        .trim().replace(/\s+/g, ' ');
}

// --- Sheet item mapping -------------------------------------------------------
// Canonical item -> Sheet daily-tab row. Products/handsets live in
// sections whose name column is editable (script may add a missing row);
// services live in B25:B34 (name column protected), so every service
// written must already exist in the tab or the script hard-fails.
export const SHEET_PRODUCTS = [
    'No. 1 Plan', 'Prime', 'Djuice', 'Skitto', 'Power Prime', 'Recycle SIM',
    'eSIM Prepaid', 'eSIM Postpaid', 'eSIM Skitto', 'Nishchinto Basic',
    'Pair SIM', 'Normal Kit', 'Skitto Kit', 'eSIM Kit', 'eSIM Skitto Kit'
];
export const SHEET_SERVICES = [
    'Deactivation', 'My SIM', 'Death TOF', 'MNP', 'Ownership Transfer',
    'Recycle SIM Re-issue', 'FOC Normal', 'FOC eSIM', 'FOC Govt.',
    // App name stays "Itemized Bill"; Sheet row is this exact name.
    'Itemized Bill (230/Month)'
];
// Canonical items folded into a Sheet row above (not written separately).
const FOLDED_ITEMS = new Set([
    'ERS', 'Regular Kit', 'FOC Regular', 'FOC Govt. Regular', 'FOC Govt. eSIM'
]);
const DEVICE_RE = /^(gdl|benco|zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|realme|xiaomi|oppo|vivo|redmi|handset|pocket router|modem)\b/i;
export const isDeviceItem = (item) => DEVICE_RE.test(clean(item));

// Eric decision: a device model not in Master still submits, with a
// warning — profit is wrong (lifting price 0) until Stock In adds it.
export function unknownDeviceModels(payload, knownModels = []) {
    const known = new Set([...DEVICE_MODELS, ...knownModels]
        .map(m => clean(m).toLowerCase()).filter(Boolean));
    const unknown = [];
    for (const d of (payload && payload.devices) || []) {
        const item = clean(d.item);
        if (item && num(d.qty) > 0 && !known.has(item.toLowerCase())
            && !unknown.includes(item)) unknown.push(item);
    }
    return unknown.sort();
}
const CARD_RE = /\bcard$/i;

export function isExcludedFromSheet(item) {
    const name = clean(item);
    return name === 'Ownership Transfer FOC' || name === 'SIM Verification'
        || /refund/i.test(name);
}

// Aggregate match rows (per agent x item) to center totals per item.
export function centerTotals(match) {
    const totals = new Map();
    for (const row of (match && match.rows) || []) {
        const item = clean(row.item);
        if (!item) continue;
        const t = totals.get(item) || {
            item, reportQty: 0, reportAmount: 0, appQty: 0, appAmount: 0, pairSimQty: 0
        };
        t.reportQty += num(row.reportQty);
        t.reportAmount = round2(t.reportAmount + num(row.reportAmount));
        t.appQty += num(row.appQty);
        t.appAmount = round2(t.appAmount + num(row.appAmount));
        t.pairSimQty += num(row.pairSimQty);
        totals.set(item, t);
    }
    return totals;
}

// Report quantity wins; app quantity only when the report has none
// (accepted app-only variance). Never negative.
function qtyOf(totals, item) {
    const t = totals.get(item);
    if (!t) return 0;
    const qty = (t.reportQty !== 0 || t.reportAmount !== 0) ? t.reportQty : t.appQty;
    return Math.max(0, Math.round(num(qty)));
}
function amountOf(totals, item) {
    const t = totals.get(item);
    if (!t) return 0;
    return round2(t.reportAmount !== 0 ? t.reportAmount : t.appAmount);
}

// Handovers from app entries. There is no Expense option: Cash
// Handover (incl. legacy Manager Drop / Closing / System Auto-
// Handover) and MFS Handover are cash-outs, never expenses or profit.
// Cash Drop is separate and is NEVER collected here: it already
// reduced the drawer during the day, and the Sheet handover row
// comes from the approved handover + final count. Adding a drop
// to this aggregation would duplicate it in Final Submit.
export function collectHandovers(transactions, dateStr) {
    const totals = new Map();
    const add = (name, amount) => {
        const value = round2(Math.abs(num(amount)));
        if (!(value > 0)) return;
        totals.set(name, round2((totals.get(name) || 0) + value));
    };
    for (const tx of transactions || []) {
        if (!tx || tx.isDeleted === true) continue;
        if (dateStr && tx.dateStr && tx.dateStr !== dateStr) continue;
        if (clean(tx.type).toLowerCase() !== 'adjustment') continue;
        if (isCashDropTx(tx)) continue;
        const name = clean(tx.name).toLowerCase();
        const payment = clean(tx.payment).toLowerCase();
        if (name === 'mfs handover' || payment === 'mfs handover') {
            add('MFS Handover', tx.mfsAmt !== null && tx.mfsAmt !== undefined
                ? tx.mfsAmt : tx.amount);
        } else if (['cash handover', 'manager drop', 'closing',
            'system auto-handover'].includes(name)
            || payment.includes('dropped to manager')) {
            add('Cash Handover', tx.cashAmt !== null && tx.cashAmt !== undefined
                ? tx.cashAmt : tx.amount);
        }
    }
    return ['Cash Handover', 'MFS Handover']
        .filter(name => totals.has(name))
        .map(name => ({ name, amount: totals.get(name), source: 'App' }));
}

// Device sales from app entries: model + qty + agent selling price.
// Same model at different prices stays on separate Sheet rows.
export function collectDeviceSales(transactions, dateStr) {
    const byItemPrice = new Map();
    for (const tx of transactions || []) {
        if (!tx || tx.isDeleted === true) continue;
        if (dateStr && tx.dateStr && tx.dateStr !== dateStr) continue;
        const type = clean(tx.type).toLowerCase();
        const legacyHandset = type === 'adjustment'
            && /handset cash/i.test(clean(tx.name)) && clean(tx.handsetModel);
        const deviceSale = clean(tx.cat).toLowerCase() === 'device'
            || Boolean(clean(tx.deviceModel));
        if (!legacyHandset && !deviceSale) continue;
        const item = clean(tx.deviceModel || tx.handsetModel || tx.name);
        const qty = Math.max(0, Math.round(num(tx.qty, 1)));
        const amount = round2(num(tx.amount));
        if (!item || !qty || !(amount > 0)) continue;
        const price = round2(amount / qty);
        const key = `${item}|${price}`;
        const row = byItemPrice.get(key) || { item, qty: 0, price, source: 'App' };
        row.qty += qty;
        byItemPrice.set(key, row);
    }
    return [...byItemPrice.values()]
        .sort((a, b) => a.item.localeCompare(b.item) || a.price - b.price);
}

// Short excluded summary: one aggregated count per item.
export function excludedSummary(rows) {
    const byItem = new Map();
    for (const row of rows || []) {
        const item = clean(row.item);
        if (!item) continue;
        const qty = num(row.reportQty) || num(row.appQty);
        byItem.set(item, round2((byItem.get(item) || 0) + qty));
    }
    return [...byItem.entries()]
        .map(([item, qty]) => ({ item, qty }))
        .sort((a, b) => a.item.localeCompare(b.item));
}

// --- Hash (identical algorithm in apps-script/EodSubmit.gs) -------------------
export function fmtNum(value) {
    return String(round2(num(value)));
}
// Canonical lines the hash covers, in payload order. The Apps Script
// recomputes this from the values it read back after writing.
export function canonicalLines(data) {
    const lines = [`${data.dateKey}|${data.tab}`];
    for (const p of data.products || []) lines.push(`p|${p.name}|${fmtNum(p.qty)}`);
    for (const s of data.services || []) lines.push(`s|${s.name}|${fmtNum(s.qty)}`);
    lines.push(`ers||${fmtNum(data.ersAmount)}`);
    for (const d of data.devices || []) {
        lines.push(`d|${d.item}|${fmtNum(d.qty)}|${fmtNum(d.price)}`);
    }
    for (const h of data.handovers || []) {
        lines.push(`h|${h.name}|${fmtNum(h.amount)}`);
    }
    return lines.join('\n');
}
export function quantitiesHashOf(data) {
    return hashString(canonicalLines(data));
}

// --- Payload --------------------------------------------------------------------
export function tabOf(dateStr) {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(clean(dateStr));
    return m ? String(Number(m[1])) : '';
}

export function buildSubmitPayload({ dateStr, match, transactions = [], version = 1, handoverSummary = null } = {}) {
    const totals = centerTotals(match);
    const errors = [];
    const pairSimQty = [...totals.values()].reduce((s, t) => s + num(t.pairSimQty), 0);
    const no1Total = qtyOf(totals, 'No. 1 Plan');
    const no1Sheet = no1Total - 2 * pairSimQty;
    if (no1Sheet < 0) {
        errors.push('Pair SIM quantity is more than No. 1 Plan quantity. Check entries before submit.');
    }

    const productQty = {
        'No. 1 Plan': Math.max(0, no1Sheet),
        'Pair SIM': Math.max(0, Math.round(pairSimQty)),
        'Normal Kit': qtyOf(totals, 'Regular Kit') + qtyOf(totals, 'FOC Regular'),
        'eSIM Kit': qtyOf(totals, 'eSIM Kit') + qtyOf(totals, 'FOC eSIM')
    };
    const products = SHEET_PRODUCTS.map(name => ({
        name,
        qty: name in productQty ? productQty[name] : qtyOf(totals, name),
        source: 'Report'
    }));
    const serviceQty = {
        'Death TOF': qtyOf(totals, 'Death ToF'),
        'FOC Normal': qtyOf(totals, 'FOC Regular'),
        'FOC Govt.': qtyOf(totals, 'FOC Govt. Regular') + qtyOf(totals, 'FOC Govt. eSIM'),
        'My SIM': Math.max(0, Math.round(num(totals.get('My SIM')?.appQty))),
        'Itemized Bill (230/Month)': qtyOf(totals, 'Itemized Bill')
    };
    const services = SHEET_SERVICES.map(name => ({
        name,
        qty: name in serviceQty ? serviceQty[name] : qtyOf(totals, name),
        source: name === 'My SIM' ? 'App' : 'Report'
    }));
    const ersAmount = Math.max(0, amountOf(totals, 'ERS'));

    // Anything else with quantity/amount must have a Sheet home or the
    // submit hard-blocks — a sale is never silently left out. Device
    // sales come from app entries first (model + selling price); a
    // report-only device row is the fallback so it is never dropped.
    const devices = collectDeviceSales(transactions, dateStr);
    const deviceFamily = (item) => /^alo\b/i.test(clean(item))
        ? 'alo' : clean(item).toLowerCase();
    const deviceItems = new Set(devices.map(d => deviceFamily(d.item)));
    const sheetUnmapped = [];
    const known = new Set([...SHEET_PRODUCTS, ...SHEET_SERVICES, ...FOLDED_ITEMS,
        'Death ToF', 'My SIM', 'Itemized Bill']);
    for (const t of totals.values()) {
        if (known.has(t.item) || isExcludedFromSheet(t.item)) continue;
        const qty = qtyOf(totals, t.item);
        const amount = amountOf(totals, t.item);
        if (!qty && !amount) continue;
        if (CARD_RE.test(t.item)) {
            products.push({ name: t.item, qty, source: t.reportQty ? 'Report' : 'App' });
        } else if (isDeviceItem(t.item)) {
            if (!deviceItems.has(deviceFamily(t.item))) {
                devices.push({
                    item: t.item, qty,
                    price: qty > 0 ? round2(amount / qty) : 0,
                    source: t.reportQty ? 'Report' : 'App'
                });
            }
        } else {
            sheetUnmapped.push(t.item);
        }
    }
    devices.sort((a, b) => a.item.localeCompare(b.item) || a.price - b.price);
    sheetUnmapped.sort();

    // Perfect handover: Sheet rows come only from approved agents +
    // final count. Legacy app-entry handovers are never auto-used
    // when a handover summary is supplied.
    const handovers = handoverSummary
        ? (handoverSummary.ready ? handoverSummary.sheetHandovers : [])
        : collectHandovers(transactions, dateStr);
    const data = {
        dateKey: dateKeyOf(dateStr), tab: tabOf(dateStr),
        products, services, ersAmount, devices, handovers
    };
    const quantitiesHash = quantitiesHashOf(data);
    const submitId = `submit_${data.dateKey}_${num(version, 1)}_${quantitiesHash.slice(0, 8)}`;
    const payload = {
        v: 1, mode: 'submit', submitId,
        date: dateStr, dateKey: data.dateKey, tab: data.tab,
        targetMonthKey: data.dateKey.slice(0, 7),
        version: num(version, 1), quantitiesHash,
        products, services, ersAmount, devices, handovers,
        mysimQty: serviceQty['My SIM'],
        deactivationQty: qtyOf(totals, 'Deactivation'),
        totals: {
            productQty: products.reduce((s, p) => s + p.qty, 0),
            serviceQty: services.reduce((s, p) => s + p.qty, 0),
            deviceQty: devices.reduce((s, d) => s + d.qty, 0),
            handoverAmount: round2(handovers.reduce((s, h) => s + h.amount, 0)),
            ersAmount
        }
    };
    return { payload, errors, sheetUnmapped };
}

export function validatePayload(payload) {
    const errors = [];
    const p = payload || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey || '')) errors.push('Invalid date.');
    if (!/^(?:[1-9]|[12]\d|3[01])$/.test(p.tab || '')) errors.push('Invalid Sheet tab.');
    if ((p.products || []).length > 18) errors.push('Too many product rows for the Sheet (max 18).');
    if ((p.services || []).length > 10) errors.push('Too many service rows for the Sheet (max 10).');
    if ((p.devices || []).length > 15) errors.push('Too many device rows for the Sheet (max 15).');
    if ((p.handovers || []).length > 2) errors.push('Too many handover rows for the Sheet (max 2).');
    for (const item of [...(p.products || []), ...(p.services || [])]) {
        if (!clean(item.name) || clean(item.name).length > 80) errors.push('Invalid item name.');
        if (!Number.isInteger(item.qty) || item.qty < 0 || item.qty > 100000) {
            errors.push(`Invalid quantity for ${clean(item.name) || 'item'}.`);
        }
    }
    for (const item of p.devices || []) {
        if (!clean(item.item) || clean(item.item).length > 80) errors.push('Invalid device item.');
        if (!Number.isInteger(item.qty) || item.qty < 0 || item.qty > 100000) {
            errors.push(`Invalid quantity for ${clean(item.item) || 'device'}.`);
        }
    }
    for (const d of p.devices || []) {
        if (!(num(d.price) >= 0) || num(d.price) > 10000000) errors.push(`Invalid price for ${d.item}.`);
    }
    for (const h of p.handovers || []) {
        if (!['Cash Handover', 'MFS Handover'].includes(clean(h.name))
            || !(num(h.amount) > 0) || num(h.amount) > 10000000) {
            errors.push('Invalid handover row.');
        }
    }
    if (!(num(p.ersAmount) >= 0) || num(p.ersAmount) > 10000000) errors.push('Invalid ERS amount.');
    if (p.quantitiesHash !== quantitiesHashOf(p)) errors.push('Quantities hash mismatch.');
    return [...new Set(errors)];
}

// --- Pre-submit checklist ---------------------------------------------------------
export function submitChecklist({
    match, proof, unmappedItems = [], variances = [], dayState = null,
    config = null, payload = null, payloadErrors = [], sheetUnmapped = [],
    handoverSummary = null
} = {}) {
    const unresolved = unresolvedDifferences(match, variances);
    const unmapped = [...(unmappedItems || []), ...(sheetUnmapped || [])];
    const state = dayState && dayState.state;
    const alreadySubmitted = state === 'submitted'
        && dayState.submitId === (payload && payload.submitId);
    const pendingOther = isLockedState(state) && dayState.submitId
        && payload && dayState.submitId !== payload.submitId;
    const items = [
        {
            id: 'proof', label: 'Report Balanced',
            ok: Boolean(proof && proof.balanced),
            detail: proof && proof.balanced ? '' : 'File check failed. Re-upload the report.'
        },
        {
            id: 'differences', label: 'Differences Resolved',
            ok: unresolved.length === 0,
            detail: unresolved.length
                ? `${unresolved.length} unresolved. Fix or accept each with a reason.` : ''
        },
        {
            id: 'unmapped', label: 'Items Mapped',
            ok: unmapped.length === 0,
            detail: unmapped.length ? `Unmapped: ${unmapped.join(', ')}` : ''
        },
        {
            id: 'endpoint', label: 'Sheet Endpoint Ready',
            ok: Boolean(config && config.configured),
            detail: config && config.configured ? '' : (config && config.error) || ''
        },
        {
            id: 'payload', label: 'Sheet Values Valid',
            ok: Boolean(payload) && payloadErrors.length === 0,
            detail: payloadErrors[0] || ''
        },
        ...(handoverSummary ? [{
            id: 'handover', label: 'Cash Handover Approved + Final Count',
            ok: Boolean(handoverSummary.ready),
            detail: handoverSummary.ready ? '' : handoverSummary.detail
        }] : []),
        {
            id: 'state', label: 'Ready to Submit',
            ok: !alreadySubmitted && !pendingOther,
            detail: alreadySubmitted ? 'Already submitted.'
                : pendingOther ? 'Day is locked with a pending submit. Retry that submit, or Admin reopen first.'
                    : ''
        }
    ];
    return { items, unresolved, alreadySubmitted, ok: items.every(i => i.ok) };
}

// Version the submit will carry: a locked day keeps its version (the
// final snapshot already exists); any other state locks at version+1.
export function submitVersion(dayState) {
    const version = num(dayState && dayState.version);
    return isLockedState(dayState && dayState.state) ? Math.max(1, version) : version + 1;
}

// --- Read-back verification ---------------------------------------------------------
// proof: { ok, submitId, quantitiesHash, cells: [{section, name, value,
// price?, skipped?}], ersAmount, handovers: [{name, amount}] }
export function verifyProof(payload, proof) {
    const mismatches = [];
    if (!proof || proof.ok !== true) {
        return { ok: false, mismatches: ['Sheet did not confirm write.'] };
    }
    if (proof.submitId !== payload.submitId) mismatches.push('Submit ID mismatch in Sheet proof.');
    if (proof.quantitiesHash !== payload.quantitiesHash) {
        mismatches.push('Quantities hash mismatch in Sheet proof.');
    }
    const cells = new Map((proof.cells || []).map(c => [
        c.section === 'devices'
            ? `${c.section}|${clean(c.name)}|${fmtNum(c.price)}`
            : `${c.section}|${clean(c.name)}`, c]));
    const checkQty = (section, item) => {
        const cell = cells.get(`${section}|${item.name}`);
        if (!cell) { mismatches.push(`${item.name}: missing from Sheet proof.`); return; }
        if (cell.skipped) {
            if (item.qty !== 0) mismatches.push(`${item.name}: Sheet row not found.`);
            return;
        }
        if (num(cell.value) !== item.qty) {
            mismatches.push(`${item.name}: Sheet ${fmtNum(cell.value)} ≠ ${item.qty}.`);
        }
    };
    for (const p of payload.products) checkQty('products', p);
    for (const s of payload.services) checkQty('services', s);
    for (const d of payload.devices) {
        const cell = cells.get(`devices|${d.item}|${fmtNum(d.price)}`);
        if (!cell) { mismatches.push(`${d.item}: missing from Sheet proof.`); continue; }
        if (cell.skipped) {
            if (d.qty !== 0) mismatches.push(`${d.item}: Sheet row not found.`);
            continue;
        }
        if (num(cell.value) !== d.qty) {
            mismatches.push(`${d.item}: Sheet ${fmtNum(cell.value)} ≠ ${d.qty}.`);
        }
        if (cell && !cell.skipped && round2(num(cell.price)) !== round2(d.price)) {
            mismatches.push(`${d.item}: Sheet price ${fmtNum(cell.price)} ≠ ${fmtNum(d.price)}.`);
        }
    }
    if (round2(num(proof.ersAmount)) !== round2(payload.ersAmount)) {
        mismatches.push(`ERS: Sheet ${fmtNum(proof.ersAmount)} ≠ ${fmtNum(payload.ersAmount)}.`);
    }
    const proofHandovers = (proof.handovers || [])
        .map(h => `${clean(h.name)}|${fmtNum(h.amount)}`).sort();
    const payloadHandovers = payload.handovers
        .map(h => `${h.name}|${fmtNum(h.amount)}`).sort();
    if (JSON.stringify(proofHandovers) !== JSON.stringify(payloadHandovers)) {
        mismatches.push('Handovers in Sheet proof do not match.');
    }
    return { ok: mismatches.length === 0, mismatches };
}

export function buildReversalPayload({ dateStr, submitId, reason, expectWritten }) {
    return {
        v: 1, mode: 'reversal', submitId,
        date: dateStr, dateKey: dateKeyOf(dateStr), tab: tabOf(dateStr),
        targetMonthKey: dateKeyOf(dateStr).slice(0, 7),
        reason: clean(reason).slice(0, 120),
        expectWritten: Boolean(expectWritten)
    };
}

// --- Firestore shapes (rules: submissions + sheet_log) ------------------------------
export const submissionPath = (dateStr, submitId) =>
    `reconciliations/${dateKeyOf(dateStr)}/submissions/${submitId}`;
export const sheetLogPath = (dateStr, logId) =>
    `reconciliations/${dateKeyOf(dateStr)}/sheet_log/${logId}`;

export function buildSubmissionDoc({ payload, actor, at, variances = [] }) {
    return {
        v: 1, date: payload.date, submitId: payload.submitId,
        status: 'pending', version: payload.version,
        quantitiesHash: payload.quantitiesHash,
        quantities: [
            ...payload.products.map(p => ({ section: 'products', name: p.name, qty: p.qty })),
            ...payload.services.map(s => ({ section: 'services', name: s.name, qty: s.qty })),
            ...payload.devices.map(d => ({
                section: 'devices', name: d.item, qty: d.qty, price: d.price
            }))
        ].slice(0, 500),
        handovers: payload.handovers.map(h => ({ name: h.name, amount: h.amount })),
        mysimQty: payload.mysimQty,
        variances: (variances || []).slice(0, 500),
        totals: payload.totals,
        sheet: { tab: payload.tab, status: 'pending' },
        result: { ersAmount: payload.ersAmount, deactivationQty: payload.deactivationQty },
        by: { uid: actor.uid, name: actor.name, role: actor.role },
        at
    };
}

export function buildSheetLogDoc({ dateStr, act, payload, proof, actor, at }) {
    return {
        v: 1, date: dateStr, act,
        submitId: payload.submitId,
        quantitiesHash: payload.quantitiesHash,
        tab: payload.tab,
        proof: {
            ok: Boolean(proof && proof.ok),
            duplicate: Boolean(proof && proof.duplicate),
            backup: clean(proof && proof.backup).slice(0, 120),
            restored: num(proof && proof.restored),
            notFound: Boolean(proof && proof.notFound)
        },
        cells: ((proof && proof.cells) || []).slice(0, 500).map(c => ({
            section: clean(c.section), name: clean(c.name).slice(0, 80),
            cell: clean(c.cell), value: num(c.value),
            ...(c.skipped ? { skipped: true } : {})
        })),
        by: { uid: actor.uid, name: actor.name, role: actor.role },
        at
    };
}
