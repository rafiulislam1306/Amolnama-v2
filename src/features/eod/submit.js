// src/features/eod/submit.js
//
// Pure Phase 4 Final Submit logic: Sheet payload, pre-submit checklist,
// deterministic submit id + quantities hash, read-back verification.
// No DOM, no Firestore, no network. Execution lives in ./submit-store.js
// (lazy-loaded only when Final Submit / submitted-day Reopen is tapped;
// flag OFF never loads either module).
//
// Eric's decisions encoded here: Deactivation qty from AgentWise report;
// MySIM qty + expenses from app entries; Ownership Transfer FOC, refunds
// and SIM Verification excluded (never written); anjam = Shovon is already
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

export const EOD_SUBMIT_ROLES = ['admin', 'manager', 'owner', 'center_manager'];
export function canSubmitDay(role) {
    return EOD_SUBMIT_ROLES.includes(String(role || '').toLowerCase());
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
    'Itemized Bill'
];
// Canonical items folded into a Sheet row above (not written separately).
const FOLDED_ITEMS = new Set([
    'ERS', 'Regular Kit', 'FOC Regular', 'FOC Govt. Regular', 'FOC Govt. eSIM'
]);
const HANDSET_RE = /^(zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|realme|xiaomi|oppo|vivo|handset)\b/i;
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

// Expenses from app entries (Eric: app -> Sheet). Only Expense /
// Donation adjustments; Manager Drop, Float and Handset Cash are drawer
// movements, not Sheet expenses. Description is the entry note.
export function collectExpenses(transactions, dateStr) {
    const byDescription = new Map();
    for (const tx of transactions || []) {
        if (!tx || tx.isDeleted === true) continue;
        if (dateStr && tx.dateStr && tx.dateStr !== dateStr) continue;
        if (clean(tx.type).toLowerCase() !== 'adjustment') continue;
        if (!/expense/i.test(clean(tx.name))) continue;
        const amount = round2(num(tx.amount));
        if (amount <= 0) continue;
        const description = (clean(tx.notes) || 'Expense').slice(0, 80);
        byDescription.set(description,
            round2((byDescription.get(description) || 0) + amount));
    }
    let expenses = [...byDescription.entries()]
        .map(([description, amount]) => ({ description, amount, source: 'App' }))
        .sort((a, b) => b.amount - a.amount || a.description.localeCompare(b.description));
    // Sheet expenses section is A57:D63 = 7 rows. Overflow is combined,
    // never dropped, and shown as such in the preview.
    if (expenses.length > 7) {
        const kept = expenses.slice(0, 6);
        const rest = expenses.slice(6);
        kept.push({
            description: 'Other expenses',
            amount: round2(rest.reduce((s, e) => s + e.amount, 0)),
            source: 'App'
        });
        expenses = kept;
    }
    return expenses;
}

// --- Hash (identical algorithm in apps-script/EodSubmit.gs) -------------------
export function fmtNum(value) {
    return String(round2(num(value)));
}
export function hashString(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

// Canonical lines the hash covers, in payload order. The Apps Script
// recomputes this from the values it read back after writing.
export function canonicalLines(data) {
    const lines = [`${data.dateKey}|${data.tab}`];
    for (const p of data.products || []) lines.push(`p|${p.name}|${fmtNum(p.qty)}`);
    for (const s of data.services || []) lines.push(`s|${s.name}|${fmtNum(s.qty)}`);
    lines.push(`ers||${fmtNum(data.ersAmount)}`);
    for (const h of data.handsets || []) {
        lines.push(`h|${h.name}|${fmtNum(h.qty)}|${fmtNum(h.price)}`);
    }
    for (const e of data.expenses || []) {
        lines.push(`e|${e.description}|${fmtNum(e.amount)}`);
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

export function buildSubmitPayload({ dateStr, match, transactions = [], version = 1 } = {}) {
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
        'My SIM': Math.max(0, Math.round(num(totals.get('My SIM')?.appQty)))
    };
    const services = SHEET_SERVICES.map(name => ({
        name,
        qty: name in serviceQty ? serviceQty[name] : qtyOf(totals, name),
        source: name === 'My SIM' ? 'App' : 'Report'
    }));
    const ersAmount = Math.max(0, amountOf(totals, 'ERS'));

    // Anything else with quantity/amount must have a Sheet home or the
    // submit hard-blocks — a sale is never silently left out.
    const handsets = [];
    const sheetUnmapped = [];
    const known = new Set([...SHEET_PRODUCTS, ...SHEET_SERVICES, ...FOLDED_ITEMS,
        'Death ToF', 'My SIM']);
    for (const t of totals.values()) {
        if (known.has(t.item) || isExcludedFromSheet(t.item)) continue;
        const qty = qtyOf(totals, t.item);
        const amount = amountOf(totals, t.item);
        if (!qty && !amount) continue;
        if (CARD_RE.test(t.item)) {
            products.push({ name: t.item, qty, source: t.reportQty ? 'Report' : 'App' });
        } else if (HANDSET_RE.test(t.item)) {
            handsets.push({
                name: t.item, qty,
                price: qty > 0 ? round2(amount / qty) : 0,
                source: t.reportQty ? 'Report' : 'App'
            });
        } else {
            sheetUnmapped.push(t.item);
        }
    }
    handsets.sort((a, b) => a.name.localeCompare(b.name));
    sheetUnmapped.sort();

    const expenses = collectExpenses(transactions, dateStr);
    const data = {
        dateKey: dateKeyOf(dateStr), tab: tabOf(dateStr),
        products, services, ersAmount, handsets, expenses
    };
    const quantitiesHash = quantitiesHashOf(data);
    const submitId = `submit_${data.dateKey}_${num(version, 1)}_${quantitiesHash.slice(0, 8)}`;
    const payload = {
        v: 1, mode: 'submit', submitId,
        date: dateStr, dateKey: data.dateKey, tab: data.tab,
        version: num(version, 1), quantitiesHash,
        products, services, ersAmount, handsets, expenses,
        mysimQty: serviceQty['My SIM'],
        deactivationQty: qtyOf(totals, 'Deactivation'),
        totals: {
            productQty: products.reduce((s, p) => s + p.qty, 0),
            serviceQty: services.reduce((s, p) => s + p.qty, 0),
            handsetQty: handsets.reduce((s, h) => s + h.qty, 0),
            expenseAmount: round2(expenses.reduce((s, e) => s + e.amount, 0)),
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
    if ((p.handsets || []).length > 15) errors.push('Too many handset rows for the Sheet (max 15).');
    if ((p.expenses || []).length > 7) errors.push('Too many expense rows for the Sheet (max 7).');
    for (const item of [...(p.products || []), ...(p.services || []), ...(p.handsets || [])]) {
        if (!clean(item.name) || clean(item.name).length > 80) errors.push('Invalid item name.');
        if (!Number.isInteger(item.qty) || item.qty < 0 || item.qty > 100000) {
            errors.push(`Invalid quantity for ${clean(item.name) || 'item'}.`);
        }
    }
    for (const h of p.handsets || []) {
        if (!(num(h.price) >= 0) || num(h.price) > 10000000) errors.push(`Invalid price for ${h.name}.`);
    }
    for (const e of p.expenses || []) {
        if (!clean(e.description) || !(num(e.amount) > 0) || num(e.amount) > 10000000) {
            errors.push('Invalid expense row.');
        }
    }
    if (!(num(p.ersAmount) >= 0) || num(p.ersAmount) > 10000000) errors.push('Invalid ERS amount.');
    if (p.quantitiesHash !== quantitiesHashOf(p)) errors.push('Quantities hash mismatch.');
    return [...new Set(errors)];
}

// --- Endpoint config --------------------------------------------------------------
// URL + shared secret live in global/settings (Admin-only settings UI),
// are read into AppState in app-init, and are never hardcoded, logged or
// displayed. The script only ever writes Sheet input cells, so a leaked
// secret cannot reach formulas, stock or money — worst case is wrong
// quantities, reversible from the EOD Log.
export function endpointConfig(state = {}) {
    const url = clean(state.eodSheetEndpointUrl);
    const secret = String(state.eodSheetSecret || '');
    let urlOk = false;
    try {
        const parsed = new URL(url);
        urlOk = parsed.protocol === 'https:' && parsed.hostname === 'script.google.com';
    } catch (_) { urlOk = false; }
    const configured = urlOk && secret.length >= 16;
    return {
        url: configured ? url : '',
        secret: configured ? secret : '',
        configured,
        error: configured ? ''
            : 'Sheet endpoint is not configured. Admin: add the Apps Script URL and secret in Settings.'
    };
}

// --- Pre-submit checklist ---------------------------------------------------------
export function submitChecklist({
    match, proof, unmappedItems = [], variances = [], dayState = null,
    config = null, payload = null, payloadErrors = [], sheetUnmapped = []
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
            id: 'proof', label: 'Report balanced',
            ok: Boolean(proof && proof.balanced),
            detail: proof && proof.balanced ? '' : 'File check failed. Re-upload the report.'
        },
        {
            id: 'differences', label: 'Differences resolved',
            ok: unresolved.length === 0,
            detail: unresolved.length
                ? `${unresolved.length} unresolved. Fix or accept each with a reason.` : ''
        },
        {
            id: 'unmapped', label: 'Items mapped',
            ok: unmapped.length === 0,
            detail: unmapped.length ? `Unmapped: ${unmapped.join(', ')}` : ''
        },
        {
            id: 'endpoint', label: 'Sheet endpoint configured',
            ok: Boolean(config && config.configured),
            detail: config && config.configured ? '' : (config && config.error) || ''
        },
        {
            id: 'payload', label: 'Sheet values valid',
            ok: Boolean(payload) && payloadErrors.length === 0,
            detail: payloadErrors[0] || ''
        },
        {
            id: 'state', label: 'Day ready to submit',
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
// price?, skipped?}], ersAmount, expenses: [{description, amount}] }
export function verifyProof(payload, proof) {
    const mismatches = [];
    if (!proof || proof.ok !== true) {
        return { ok: false, mismatches: ['Sheet endpoint did not confirm the write.'] };
    }
    if (proof.submitId !== payload.submitId) mismatches.push('Submit ID mismatch in Sheet proof.');
    if (proof.quantitiesHash !== payload.quantitiesHash) {
        mismatches.push('Quantities hash mismatch in Sheet proof.');
    }
    const cells = new Map((proof.cells || []).map(c => [`${c.section}|${clean(c.name)}`, c]));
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
    for (const h of payload.handsets) {
        checkQty('handsets', h);
        const cell = cells.get(`handsets|${h.name}`);
        if (cell && !cell.skipped && round2(num(cell.price)) !== round2(h.price)) {
            mismatches.push(`${h.name}: Sheet price ${fmtNum(cell.price)} ≠ ${fmtNum(h.price)}.`);
        }
    }
    if (round2(num(proof.ersAmount)) !== round2(payload.ersAmount)) {
        mismatches.push(`ERS: Sheet ${fmtNum(proof.ersAmount)} ≠ ${fmtNum(payload.ersAmount)}.`);
    }
    const proofExpenses = (proof.expenses || [])
        .map(e => `${clean(e.description)}|${fmtNum(e.amount)}`).sort();
    const payloadExpenses = payload.expenses
        .map(e => `${e.description}|${fmtNum(e.amount)}`).sort();
    if (JSON.stringify(proofExpenses) !== JSON.stringify(payloadExpenses)) {
        mismatches.push('Expenses in Sheet proof do not match.');
    }
    return { ok: mismatches.length === 0, mismatches };
}

export function buildReversalPayload({ dateStr, submitId, reason, expectWritten }) {
    return {
        v: 1, mode: 'reversal', submitId,
        date: dateStr, dateKey: dateKeyOf(dateStr), tab: tabOf(dateStr),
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
            ...payload.handsets.map(h => ({
                section: 'handsets', name: h.name, qty: h.qty, price: h.price
            }))
        ].slice(0, 500),
        expenses: payload.expenses.map(e => ({ description: e.description, amount: e.amount })),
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
