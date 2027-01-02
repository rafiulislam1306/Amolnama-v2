// src/features/eod/matching.js
//
// Pure EOD matching engine: AgentWise summary (aggregateFiles().globalSummary
// from ./sales-core.js) vs Amolnama transactions for one day.
// No DOM, no Firestore, no mutation of inputs.
//
// Eric's decisions encoded here (Central-Reconciliation-System-Design.md,
// "Eric decisions (2026-12-31)"): anjam = Shovon; Ownership Transfer FOC,
// refunds and SIM Verification are informational only (never differences);
// Deactivation is report-only (agents do not enter it; Sheet qty comes from
// AgentWise); MySIM is app-only (absent from AgentWise; Sheet qty comes from
// app entries). Pair SIM: one Pair SIM sale consumes 2x No. 1 Plan in
// AgentWise, so app No. 1 Plan qty = plain No. 1 Plan qty + 2 * Pair SIM qty.
//
// GP Shield (Eric, 2026-12-31): one GP Shield entry auto-counts as
// 51 taka Powerload (ERS); no separate ERS entry. Legacy days where the
// agent gave both (GP Shield 0 + separate 51 ERS) are pair-deduped in
// matchDay so the sale counts once (Wahid 30/12: 398 = report 398).
//
// Matching is quantity-primary: qty must agree first; if qty agrees but the
// amount differs by more than AMOUNT_TOLERANCE the row is 'amount-diff'
// (with a known-price-delta note where one is known). ERS is the exception:
// it matches on amount, qty is only an entry count.
//
// Bundle SIMs (Eric, 2027-01-02, Asha 31/12 Skitto): AgentWise splits one
// ৳400 sale into SIM ৳4 + Bundle ৳396 rows; Sales Automator suppresses
// bundle qty and keeps bundle amount, so 3 SIM + 2 bundle = Report 3 ·
// ৳804 vs App 3 · ৳1,200. That 804 is the source truth (Sales Automator
// shows the same) — never "correct" it to 1,200. The row stays an
// amount-diff (396 cash variance is real) but carries bundleMissing and a
// visible breakdown note so Accept-vs-Modify is an informed choice.

import { compareAgents, compareItems, round2 } from './sales-core.js';

// AgentWise EMP_ID slug -> Amolnama agent name (Eric, 2026-12-31).
export const AGENT_ALIASES = {
    anjam: 'Shovon',
    rakiba: 'Rakiba',
    sumon: 'Sumon',
    wahid: 'Wahid',
    rafi: 'Rafi',
    asha: 'Asha'
};

export const AMOUNT_TOLERANCE = 0.01;

// Items that are informational only: shown in `excluded`, never differences.
// Ownership Transfer FOC is the bucket aggregateFiles creates for a FOC
// Ownership Transfer service row ("<service> FOC").
export const EXCLUDED_ITEMS = ['Ownership Transfer FOC', 'SIM Verification'];
export function isExcludedItem(item) {
    const name = String(item || '');
    return EXCLUDED_ITEMS.includes(name) || /refund/i.test(name);
}

// Expected in AgentWise only; agents do not enter these in Amolnama.
export const REPORT_ONLY_ITEMS = ['Deactivation'];
export function isReportOnlyItem(item) {
    return REPORT_ONLY_ITEMS.includes(String(item || ''));
}

// Expected in Amolnama only; absent from AgentWise.
export const APP_ONLY_ITEMS = ['My SIM'];
export function isAppOnlyItem(item) {
    return APP_ONLY_ITEMS.includes(String(item || ''));
}

// Device sales are entered in the app (model + selling price) and are
// Sheet-only in AgentWise terms: app-only, never a difference.
const DEVICE_ITEM_RE = /^(gdl|benco|zte|alo|nokia|samsung|walton|symphony|itel|tecno|infinix|realme|xiaomi|oppo|vivo|redmi|handset|pocket router|modem)\b/i;
export function isDeviceItem(item) {
    return DEVICE_ITEM_RE.test(String(item || '').trim());
}

// Known catalog-vs-Sheet unit-price deltas (design §5.3). An amount-diff on
// one of these items is probably this delta, not a missing/extra entry;
// quantity is the truth until Eric aligns prices.
// New-SIM items whose ৳400 app price splits in AgentWise as SIM ৳4 +
// Bundle ৳396 (verified Dec 2026 report: Prime/Djuice/Skitto/eSIM Prepaid/
// eSIM Skitto all 4 + 396). A missing bundle row = exactly ৳396 short.
export const BUNDLE_SIM_ITEMS = ['Prime', 'Djuice', 'Skitto', 'eSIM Prepaid', 'eSIM Skitto'];

export const KNOWN_PRICE_DELTAS = {
    'Regular Kit': 'Known price difference: app Regular Replacement ৳400 vs Sheet Normal Kit ৳300. Qty matches — check price, not entry.',
    'eSIM Kit': 'Known price difference: app eSIM Replacement ৳349 vs Sheet eSIM Kit ৳249. Qty matches — check price, not entry.',
    'Death ToF': 'Known price difference: app Death TOF ৳0 (manager-only) vs Sheet ৳345. Qty matches — check price, not entry.',
    'MNP': 'Known price difference: app MNP ৳457.50 vs Sheet ৳57.50. Qty matches — check price, not entry.'
};

// Amolnama catalog name -> AgentWise canonical item (sales-core vocabulary).
// SIM names are identical on both sides. FOC Skitto / FOC Skitto eSIM /
// Corporate Replacement collapse the same way aggregateFiles collapses a
// FOC kit row: to FOC Regular / FOC eSIM (the original kit identity is lost
// in AgentWise). Pair SIM is handled specially in canonicalizeTransaction.
export const APP_ITEM_TO_CANONICAL = {
    'No. 1 Plan': 'No. 1 Plan',
    'No.1 Plan': 'No. 1 Plan',
    'No 1 Plan': 'No. 1 Plan',
    'Prime': 'Prime',
    'Djuice': 'Djuice',
    'Skitto': 'Skitto',
    'Power Prime': 'Power Prime',
    'Recycle SIM': 'Recycle SIM',
    'eSIM Prepaid': 'eSIM Prepaid',
    'eSIM Postpaid': 'eSIM Postpaid',
    'eSIM Skitto': 'eSIM Skitto',
    'Nishchinto Basic': 'Nishchinto Basic',
    'Regular Replacement': 'Regular Kit',
    'Regular Kit': 'Regular Kit',
    'Normal Kit': 'Regular Kit',
    'Skitto Replacement': 'Skitto Kit',
    'Skitto Kit': 'Skitto Kit',
    'eSIM Replacement': 'eSIM Kit',
    'eSIM Kit': 'eSIM Kit',
    'Skitto eSIM Replacement': 'eSIM Skitto Kit',
    'eSIM Skitto Kit': 'eSIM Skitto Kit',
    'FOC Regular': 'FOC Regular',
    'FOC Normal': 'FOC Regular',
    'FOC eSIM': 'FOC eSIM',
    'FOC Skitto': 'FOC Regular',
    'FOC Skitto eSIM': 'FOC eSIM',
    'Corporate Replacement': 'FOC Regular',
    'Govt. FOC': 'FOC Govt. Regular',
    'Govt FOC': 'FOC Govt. Regular',
    'FOC Govt. Regular': 'FOC Govt. Regular',
    'FOC Govt. eSIM': 'FOC Govt. eSIM',
    'Death TOF': 'Death ToF',
    'Death ToF': 'Death ToF',
    'Ownership Transfer': 'Ownership Transfer',
    'Ownership Transfer FOC': 'Ownership Transfer FOC',
    'MNP': 'MNP',
    'Itemized Bill': 'Itemized Bill',
    'Itemized Bill (230/Month)': 'Itemized Bill',
    'Pocket Router': 'Pocket Router',
    'Modem': 'Modem',
    'Recycle SIM Reissue': 'Recycle SIM Re-issue',
    'Recycle SIM Re-issue': 'Recycle SIM Re-issue',
    'ERS Flexiload': 'ERS',
    'ERS': 'ERS',
    'GP Shield': 'ERS',
    'GPShield': 'ERS',
    'Grameenphone Shield': 'ERS',
    'MySIM': 'My SIM',
    'My SIM': 'My SIM',
    'MySim': 'My SIM',
    'Deactivation': 'Deactivation',
    'SIM Verification': 'SIM Verification'
};

const APP_ITEM_LOOKUP = new Map(
    Object.entries(APP_ITEM_TO_CANONICAL).map(([k, v]) => [k.toLowerCase(), v])
);

const ADJUSTMENT_NAMES = new Set([
    'cash handover', 'mfs handover', 'manager drop', 'closing',
    'cash drop', 'receive cash', 'receive cash from manager',
    'receive cash from owner',
    'expense', 'expense / donation', 'float', 'manager float',
    'handset cash', 'system auto-handover', 'physical cash'
]);

function num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function cleanName(value) {
    return String(value === null || value === undefined ? '' : value).trim().replace(/\s+/g, ' ');
}

// "gpcf7329.anjam" / "Anjam" -> "anjam". aggregateFiles already strips the
// prefix; this keeps hand-built summaries honest too.
export function normalizeAgentSlug(raw) {
    return cleanName(raw).toLowerCase().replace(/^gpc[a-z0-9]*\./i, '').trim();
}

// AgentWise slug -> Amolnama agent name, or null when the slug is unmapped.
// 'shovon' as a slug also resolves to Shovon (same person, other vocabulary).
export function agentForSlug(slug) {
    const s = normalizeAgentSlug(slug);
    if (AGENT_ALIASES[s]) return AGENT_ALIASES[s];
    const byName = Object.values(AGENT_ALIASES).find(a => a.toLowerCase() === s);
    return byName || null;
}

// Amolnama agent name -> AgentWise slug (reverse alias), or null when the
// agent has no AgentWise identity (e.g. Rana Vai / Razu Vai).
export function slugForAgentName(name) {
    const cleaned = cleanName(name);
    const lower = cleaned.toLowerCase().replace(/\s+(vai|bhai)$/i, '');
    if (AGENT_ALIASES[lower]) return lower;
    const entry = Object.entries(AGENT_ALIASES).find(([, a]) => a.toLowerCase() === lower);
    return entry ? entry[0] : null;
}

// Canonical Amolnama agent name for a tx agentName: alias values and slugs
// resolve to the alias name ('anjam' -> 'Shovon'); anyone else keeps their
// own name ('Razu Vai' stays 'Razu Vai').
export function canonicalAgentName(name) {
    const cleaned = cleanName(name);
    if (!cleaned) return 'Unknown';
    const slug = slugForAgentName(cleaned);
    return slug ? AGENT_ALIASES[slug] : cleaned;
}

function slugify(name) {
    return cleanName(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Canonical AgentWise item for one Amolnama transaction, from name first,
// then type, then trackAs+cat as a fallback for renamed catalog items.
// Unknown names pass through unchanged (they surface as extra-entry rows,
// never silently dropped).
export function canonicalItemForTransaction(tx) {
    const t = tx || {};
    const name = cleanName(t.name);
    const type = cleanName(t.type).toLowerCase();
    if (type === 'ers' || name.toLowerCase() === 'ers flexiload') return 'ERS';
    if (/^pair\s*sim$/i.test(name)) return 'No. 1 Plan';
    const deviceModel = cleanName(t.deviceModel || t.handsetModel);
    if (deviceModel) return deviceModel;
    if (cleanName(t.cat).toLowerCase() === 'device' && name) return name;
    const byName = APP_ITEM_LOOKUP.get(name.toLowerCase());
    if (byName) return byName;

    const trackAs = cleanName(t.trackAs);
    const cat = cleanName(t.cat).toLowerCase();
    if (trackAs) {
        // trackAs alone is ambiguous for eSIM Prepaid / Regular Kit (SIM,
        // paid replacement and FOC all draw the same stock); cat decides.
        if (trackAs === 'eSIM Prepaid') {
            if (cat === 'foc' || cat === 'free-action') return 'FOC eSIM';
            if (cat === 'paid-rep') return 'eSIM Kit';
            return 'eSIM Prepaid';
        }
        if (trackAs === 'eSIM Skitto') {
            if (cat === 'foc' || cat === 'free-action') return 'FOC eSIM';
            if (cat === 'paid-rep') return 'eSIM Skitto Kit';
            return 'eSIM Skitto';
        }
        if (trackAs === 'Regular Kit') {
            if (cat === 'foc' || cat === 'free-action') return 'FOC Regular';
            return 'Regular Kit';
        }
        const byTrack = APP_ITEM_LOOKUP.get(trackAs.toLowerCase());
        if (byTrack) return byTrack;
    }
    return name || trackAs || 'Unknown Item';
}

// Normalize one Amolnama transaction.
// Returns { kind, agent, slug, item, qty, amount, pairSimQty, rawName }
// kind: 'sale' | 'deleted' | 'transfer' | 'adjustment'.
// For Pair SIM, item is 'No. 1 Plan', qty is already doubled (2 per pair)
// and pairSimQty carries the original pair count. For ERS, qty is the
// entry count and amount is the money (matching is amount-primary).
export function canonicalizeTransaction(tx) {
    const t = tx || {};
    const rawName = cleanName(t.name);
    const type = cleanName(t.type).toLowerCase();
    const agent = canonicalAgentName(t.agentName || t.agent || t.soldBy || t.nickname);
    const slug = slugForAgentName(agent) || slugify(agent);
    const base = { agent, slug, rawName, pairSimQty: 0, gpShieldQty: 0, ers51Qty: 0 };

    if (t.isDeleted === true || t.deleted === true) {
        return { ...base, kind: 'deleted', item: canonicalItemForTransaction(t), qty: 0, amount: 0 };
    }
    if (type === 'transfer_in' || type === 'transfer_out' || type.startsWith('transfer')) {
        return { ...base, kind: 'transfer', item: rawName || cleanName(t.trackAs), qty: num(t.qty), amount: num(t.amount) };
    }
    if (type === 'adjustment' || ADJUSTMENT_NAMES.has(rawName.toLowerCase())) {
        return { ...base, kind: 'adjustment', item: rawName, qty: num(t.qty), amount: num(t.amount) };
    }

    const item = canonicalItemForTransaction(t);
    const rawQty = t.qty === null || t.qty === undefined ? 1 : num(t.qty, 1);
    const amount = round2(num(t.amount));
    if (/^pair\s*sim$/i.test(rawName)) {
        return { ...base, kind: 'sale', item, qty: rawQty * 2, amount, pairSimQty: rawQty };
    }
    if (/^(gp|grameenphone)\s*shield$/i.test(rawName) || /^(gp|grameenphone)\s*shield$/i.test(cleanName(t.trackAs))) {
        // Report side is a 51 taka Powerload ERS row per shield. Keep the
        // entered amount when present (a different price stays visible as
        // an ERS amount-diff); fill qty x 51 only when amount is blank/0.
        return { ...base, kind: 'sale', item: 'ERS', qty: rawQty, amount: amount || round2(rawQty * 51), gpShieldQty: rawQty };
    }
    // Separate 51 taka ERS units: legacy GP Shield pair candidates.
    const ers51Qty = item === 'ERS' && rawQty > 0
        && Math.abs(amount - rawQty * 51) <= AMOUNT_TOLERANCE ? rawQty : 0;
    return { ...base, kind: 'sale', item, qty: rawQty, amount, ers51Qty };
}

const DIFFERENCE_STATUSES = new Set([
    'missing-entry', 'extra-entry', 'qty-diff', 'amount-diff', 'unmapped-agent'
]);

const fmtAmt = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

function rowNote(row) {
    const notes = [];
    if (row.bundleMissing > 0 && row.status === 'amount-diff') {
        const simAmount = round2(row.reportAmount - (row.reportBundleAmount || 0));
        notes.push(`Report ৳${fmtAmt(row.reportAmount)} = SIM ৳${fmtAmt(simAmount)} + Bundle ৳${fmtAmt(row.reportBundleAmount)} (${row.reportBundleQty}/${row.reportQty} bundle). ${row.bundleMissing} bundle missing in report. Accept if ৳${fmtAmt(row.appAmount)} cash taken; Modify if ৳${fmtAmt(row.reportAmount)}.`);
    } else if (row.reportBundleQty > row.reportQty && row.reportQty > 0 && BUNDLE_SIM_ITEMS.includes(row.item)) {
        notes.push(`Report has ${row.reportBundleQty} bundle for ${row.reportQty} SIM — extra bundle row in report.`);
    }
    if (row.pairSimQty) {
        notes.push(`Pair SIM 2:1: app qty includes 2 x ${row.pairSimQty} Pair SIM.`);
    }
    if (row.status === 'amount-diff' && KNOWN_PRICE_DELTAS[row.item]) {
        notes.push(KNOWN_PRICE_DELTAS[row.item]);
    }
    if (row.gpShieldQty) {
        notes.push(`GP Shield ×${row.gpShieldQty} counted as ৳51 Powerload (ERS).`);
    }
    if (row.gpShieldPairedQty) {
        notes.push(`Legacy pair: ${row.gpShieldPairedQty} GP Shield + separate ৳51 ERS counted once.`);
    }
    if (row.item === 'ERS') {
        notes.push('ERS matched by amount; qty = entry count.');
    }
    if (row.status === 'excluded-info') {
        notes.push('Info only — never a difference, not written to Sheet.');
    }
    if (row.status === 'report-only') {
        notes.push('Report-only — do not enter; Sheet qty from AgentWise.');
        if (row.appQty || row.appAmount) notes.push('App entry also present; counted here.');
    }
    if (row.status === 'app-only') {
        notes.push('App-only — not in AgentWise; Sheet qty from app.');
        if (row.reportQty || row.reportAmount) notes.push('AgentWise also present; reference only.');
    }
    if (row.status === 'unmapped-agent') {
        notes.push(`AgentWise slug "${row.slug}" has no Amolnama agent alias; resolve identity before submit.`);
    }
    return notes.join(' ');
}

// Match one day.
//   matchDay({ agentWiseSummary, transactions, dateStr })
// agentWiseSummary: aggregateFiles().globalSummary
//   { [slug]: { [canonicalItem]: { qty, amount, ... } } }
// transactions: Amolnama tx docs for the day (filtered to dateStr when both
//   dateStr and tx.dateStr are present; txs without dateStr are included).
// Returns {
//   dateStr, rows, differences, excluded, reportOnly, appOnly, matched,
//   deletedCount, transferCount, adjustmentCount, otherDateCount,
//   totals: { reportGross, appSalesAmount, matchedCount, differenceCount,
//             excludedCount, reportOnlyCount, appOnlyCount,
//             deletedCount, transferCount, adjustmentCount,
//             reportComparableAmount, appComparableAmount,
//             excludedAmount, reportOnlyAmount, appOnlyAmount }
// }
// Each row: { agent, slug, item, reportQty, reportAmount, appQty, appAmount,
//   qtyDelta, amountDelta, pairSimQty, status, note }
// status: matched | missing-entry | extra-entry | qty-diff | amount-diff |
//   report-only | app-only | excluded-info | unmapped-agent
// reportGross sums every AgentWise bucket amount (incl. excluded/report-only);
// appSalesAmount sums every counted app sale amount (incl. My SIM/ERS/Pair
// SIM; excl. deleted/transfer/adjustment). The comparable pair sums only
// matched+difference rows, i.e. the money that must agree.
export function matchDay({ agentWiseSummary, transactions, dateStr } = {}) {
    const summary = agentWiseSummary || {};
    const txs = Array.isArray(transactions) ? transactions : [];

    const rowsByKey = new Map();
    const getRow = (agent, slug, item, unmappedSlug) => {
        const key = `${agent.toLowerCase()}\u001f${item}`;
        let row = rowsByKey.get(key);
        if (!row) {
            row = {
                agent, slug, item,
                reportQty: 0, reportAmount: 0, appQty: 0, appAmount: 0,
                reportBundleQty: 0, reportBundleAmount: 0, reportBundleTracked: false,
                pairSimQty: 0, gpShieldQty: 0, ers51Qty: 0, gpShieldPairedQty: 0,
                unmappedSlug: Boolean(unmappedSlug)
            };
            rowsByKey.set(key, row);
        }
        return row;
    };

    // AgentWise side.
    for (const [rawSlug, items] of Object.entries(summary)) {
        const slug = normalizeAgentSlug(rawSlug);
        const mappedAgent = agentForSlug(slug);
        const agent = mappedAgent || slug;
        for (const [item, bucket] of Object.entries(items || {})) {
            const row = getRow(agent, slug, item, !mappedAgent);
            // Prefer a real report slug over a reverse-derived one.
            row.slug = slug;
            row.reportQty += num(bucket && bucket.qty);
            row.reportAmount = round2(row.reportAmount + num(bucket && bucket.amount));
            if (bucket && bucket.bundleQty !== undefined) {
                row.reportBundleTracked = true;
                row.reportBundleQty += num(bucket.bundleQty);
                row.reportBundleAmount = round2(row.reportBundleAmount + num(bucket.bundleAmount));
            }
        }
    }

    // Amolnama side.
    let deletedCount = 0, transferCount = 0, adjustmentCount = 0, otherDateCount = 0;
    let appSalesAmount = 0;
    for (const tx of txs) {
        if (dateStr && tx && tx.dateStr && tx.dateStr !== dateStr) {
            otherDateCount++;
            continue;
        }
        const c = canonicalizeTransaction(tx);
        if (c.kind === 'deleted') { deletedCount++; continue; }
        if (c.kind === 'transfer') { transferCount++; continue; }
        if (c.kind === 'adjustment') { adjustmentCount++; continue; }
        appSalesAmount = round2(appSalesAmount + c.amount);
        // Merge into the report row for the same canonical agent when one
        // exists (e.g. app 'Razu' into unmapped slug 'razu'); otherwise the
        // app agent name is the row identity.
        const existing = rowsByKey.get(`${c.agent.toLowerCase()}\u001f${c.item}`)
            || rowsByKey.get(`${c.slug.toLowerCase()}\u001f${c.item}`);
        const row = existing || getRow(c.agent, c.slug, c.item, false);
        row.appQty += c.qty;
        row.appAmount = round2(row.appAmount + c.amount);
        row.pairSimQty += c.pairSimQty;
        row.gpShieldQty += c.gpShieldQty || 0;
        row.ers51Qty += c.ers51Qty || 0;
    }

    // Legacy GP Shield pair dedupe (per agent/day): min(GP Shield qty,
    // separate 51 taka ERS units) is one sale entered twice — remove the
    // duplicate 51 and entry count. Excess on either side counts normally.
    for (const row of rowsByKey.values()) {
        if (row.item !== 'ERS') continue;
        const paired = Math.min(row.gpShieldQty || 0, row.ers51Qty || 0);
        if (paired <= 0) continue;
        row.gpShieldPairedQty = paired;
        row.appAmount = round2(row.appAmount - paired * 51);
        row.appQty -= paired;
        appSalesAmount = round2(appSalesAmount - paired * 51);
    }

    const rows = [];
    for (const row of rowsByKey.values()) {
        row.reportAmount = round2(row.reportAmount);
        row.appAmount = round2(row.appAmount);
        const reportPresent = row.reportQty !== 0 || row.reportAmount !== 0;
        const appPresent = row.appQty !== 0 || row.appAmount !== 0;
        if (!reportPresent && !appPresent) continue; // e.g. suppressed bundle-only 0/0

        let status;
        if (isExcludedItem(row.item)) {
            status = 'excluded-info';
        } else if (row.unmappedSlug) {
            status = 'unmapped-agent';
        } else if (isReportOnlyItem(row.item)) {
            status = 'report-only';
        } else if (isAppOnlyItem(row.item) || isDeviceItem(row.item)) {
            status = 'app-only';
        } else if (row.item === 'ERS') {
            // Amount-primary: entry counts legitimately differ.
            if (reportPresent && !appPresent) status = 'missing-entry';
            else if (appPresent && !reportPresent) status = 'extra-entry';
            else if (Math.abs(row.appAmount - row.reportAmount) > AMOUNT_TOLERANCE) status = 'amount-diff';
            else status = 'matched';
        } else if (reportPresent && !appPresent) {
            status = 'missing-entry';
        } else if (appPresent && !reportPresent) {
            status = 'extra-entry';
        } else if (row.appQty !== row.reportQty) {
            status = 'qty-diff';
        } else if (Math.abs(row.appAmount - row.reportAmount) > AMOUNT_TOLERANCE) {
            status = 'amount-diff';
        } else {
            status = 'matched';
        }

        const rest = { ...row };
        delete rest.unmappedSlug;
        const bundleMissing = row.reportBundleTracked && BUNDLE_SIM_ITEMS.includes(row.item)
            ? Math.max(0, row.reportQty - row.reportBundleQty)
            : 0;
        const finalRow = {
            ...rest,
            qtyDelta: row.appQty - row.reportQty,
            amountDelta: round2(row.appAmount - row.reportAmount),
            bundleMissing,
            status,
            note: ''
        };
        finalRow.note = rowNote(finalRow);
        rows.push(finalRow);
    }

    rows.sort((a, b) =>
        compareAgents(a.slug || a.agent, b.slug || b.agent)
        || a.agent.localeCompare(b.agent)
        || compareItems(a.item, b.item));

    const differences = rows.filter(r => DIFFERENCE_STATUSES.has(r.status));
    const excluded = rows.filter(r => r.status === 'excluded-info');
    const reportOnly = rows.filter(r => r.status === 'report-only');
    const appOnly = rows.filter(r => r.status === 'app-only');
    const matched = rows.filter(r => r.status === 'matched');

    const sum = (list, field) => round2(list.reduce((s, r) => s + r[field], 0));
    const comparable = rows.filter(r => r.status === 'matched' || DIFFERENCE_STATUSES.has(r.status));

    const totals = {
        reportGross: sum(rows, 'reportAmount'),
        appSalesAmount,
        matchedCount: matched.length,
        differenceCount: differences.length,
        excludedCount: excluded.length,
        reportOnlyCount: reportOnly.length,
        appOnlyCount: appOnly.length,
        deletedCount,
        transferCount,
        adjustmentCount,
        reportComparableAmount: sum(comparable, 'reportAmount'),
        appComparableAmount: sum(comparable, 'appAmount'),
        excludedAmount: sum(excluded, 'reportAmount'),
        reportOnlyAmount: sum(reportOnly, 'reportAmount'),
        appOnlyAmount: sum(appOnly, 'appAmount')
    };

    return {
        dateStr: dateStr || null,
        rows,
        differences,
        excluded,
        reportOnly,
        appOnly,
        matched,
        deletedCount,
        transferCount,
        adjustmentCount,
        otherDateCount,
        totals
    };
}
