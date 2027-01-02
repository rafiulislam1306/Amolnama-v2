// src/features/eod/sales-core.js
//
// Faithful ES-module port of Sales Automator's <script id="sales-core">
// (~/workspace/sales-automator/repo/index.html lines 1701-2669, live @ 3720659).
// Pure logic only: no DOM, no globals. The DOM-coupled
// debouncedGenerateTable helper was removed; everything else —
// productMapping (incl. GRAMEENPHONE PREPAID / Nischinto_Bundle -> Djuice),
// parseCSV, parseNumber, findHeaderAndIndices, mapProductName,
// aggregateFiles (exact-duplicate dedupe, bundle qty suppression, FOC
// amount zeroing, refund sign flip, zero-price reactivation skip) and the
// recon proof — is ported verbatim apart from dedent + named exports.
// One EOD-only addition: each bucket also tracks bundleQty/bundleAmount
// (the suppressed bundle component, e.g. Skitto = SIM ৳4 + Bundle ৳396)
// so matching can explain a report amount like 3 Skitto = ৳804
// (3x4 + 2x396, one bundle missing) instead of a bare amount-diff.

const powerloadAmounts = new Set([
    19, 29, 39, 49, 51, 59, 79, 99, 109, 119, 129, 149, 169, 179, 194, 198, 199,
    209, 229, 239, 249, 259, 269, 279, 297, 298, 299, 308, 319, 349, 398, 399,
    419, 449, 479, 497, 498, 499, 539, 549, 597, 598, 599, 609, 649, 698, 699,
    749, 798, 799, 818, 834, 849, 898, 899, 949, 972, 988, 994, 998, 999, 1049,
    1099, 1149, 1199, 1493, 1494, 1497, 1599, 1649, 1699, 1988, 1999, 2084,
    2149, 2499, 2779, 2899, 2997, 2999, 3057, 4169, 4447, 5999
]);

const displayCategories = ["Sims & Kits", "Services & FOC", "Other / Handsets"];

// Expanded Product Mappings
const productMapping = {
    // Canonical self-identity mappings (prevent standard catalog items from raising unmapped warnings)
    "No. 1 Plan": "No. 1 Plan",
    "Prime": "Prime",
    "Djuice": "Djuice",
    "Skitto": "Skitto",
    "Power Prime": "Power Prime",
    "Recycle SIM": "Recycle SIM",
    "eSIM Prepaid": "eSIM Prepaid",
    "eSIM Postpaid": "eSIM Postpaid",
    "eSIM Skitto": "eSIM Skitto",
    "Regular Kit": "Regular Kit",
    "Skitto Kit": "Skitto Kit",
    "eSIM Kit": "eSIM Kit",
    "eSIM Skitto Kit": "eSIM Skitto Kit",
    "ERS": "ERS",
    "Deactivation": "Deactivation",
    "Death ToF": "Death ToF",
    "MNP": "MNP",
    "Ownership Transfer": "Ownership Transfer",
    "Recycle SIM Re-issue": "Recycle SIM Re-issue",
    "FOC Regular": "FOC Regular",
    "FOC eSIM": "FOC eSIM",
    "FOC Govt. Regular": "FOC Govt. Regular",
    "FOC Govt. eSIM": "FOC Govt. eSIM",
    "Itemized Bill": "Itemized Bill",
    "Biometric Check": "Biometric Check",
    "SIM Verification": "SIM Verification",
    "Prepaid Balance Refund": "Prepaid Balance Refund",
    "Postpaid Balance Refund": "Postpaid Balance Refund",
    "Local Advance Refund": "Local Advance Refund",
    "Security Deposit Refund": "Security Deposit Refund",
    "Alo CC Camera": "Alo CC Camera",
    "Pocket Router": "Pocket Router",
    "Modem": "Modem",
    "ZTE F30 Pro SF": "ZTE F30 Pro SF",
    "ZTE U10S Pro SF": "ZTE U10S Pro SF",
    "Nishchinto Basic": "Nishchinto Basic",
    "Product Migration": "Product Migration",
    "MNP Check": "MNP Check",
    "SMS Roaming": "SMS Roaming",
    "Faulty /Damaged Scratch Card": "Faulty /Damaged Scratch Card",

    // Legacy & updated system item descriptions
    "djuice": "Djuice",
    "Djuice_Bundle": "Djuice",
    "Grameenphone Prepaid": "Djuice",
    "GRAMEENPHONE PREPAID": "Djuice",
    "Nischinto_Bundle": "Djuice",
    "GP PREPAID 2": "Skitto",
    "Skitto_Bundle": "Skitto",
    "MY PLAN": "Prime",
    "Prime_Bundle": "Prime",
    "Nishchinto_ On-Request": "Recycle SIM",
    "Nishchinto_ On-Request_Bundle": "Recycle SIM",
    "ONE number plan - Nishchinto": "No. 1 Plan",
    "ONE number plan bundle - Nishchinto": "No. 1 Plan",
    "Power Prime Connection": "Power Prime",
    "Power Prime Service": "Power Prime",
    "eSIM GP POSTPAID- MYPLAN": "eSIM Postpaid",
    "eSIM Prime_Bundle": "eSIM Postpaid",
    "eSIM GP PREPAID- NISHCHINTO": "eSIM Prepaid",
    "eSIM NISHCHINTO_Bundle": "eSIM Prepaid",
    "eSIM SKITTO": "eSIM Skitto",
    "eSIM SKITTO_Bundle": "eSIM Skitto",
    "Pre - 041": "Regular Kit",
    "PRE - 041": "Regular Kit",
    "PRE-041": "Regular Kit",
    "PRE -041": "Regular Kit",
    "PRE- 041": "Regular Kit",
    "PRE_041": "Regular Kit",
    "PRE 041": "Regular Kit",
    "Pre-041": "Regular Kit",
    "Pre -041": "Regular Kit",
    "Pre- 041": "Regular Kit",
    "POST - 041": "Regular Kit",
    "POST-041": "Regular Kit",
    "POST -041": "Regular Kit",
    "POST- 041": "Regular Kit",
    "Post - 041": "Regular Kit",
    "Post-041": "Regular Kit",
    "Post -041": "Regular Kit",
    "Post- 041": "Regular Kit",
    "TINTIN-PRE-097": "Skitto Kit",
    "TINTIN - PRE - 097": "Skitto Kit",
    "TINTIN PRE 097": "Skitto Kit",
    "eREPLACEMENT PRE/POST": "eSIM Kit",
    "eREPLACEMENT PRE / POST": "eSIM Kit",
    "eREPLACEMENT PRE-POST": "eSIM Kit",
    "eREPLACEMENT SKITTO": "eSIM Skitto Kit",
    "Flexi Load": "ERS",
    "FLEXILOAD": "ERS",
    "Flexiload": "ERS",
    "FLEXI LOAD": "ERS",
    "Itemized Bill - Pre": "Itemized Bill",
    "Itemized Bill - Post": "Itemized Bill",
    "Itemized Bill": "Itemized Bill",
    "Reactivation": "Recycle SIM Re-issue",
    "SERVICE CHARGE FOR MNP SERVICE": "MNP",
    "MNP Service": "MNP",
    "TOF Death Case": "Death ToF",
    "TOF Indv To Indv": "Ownership Transfer",
    "40132640_Alo CC Camera A3A": "Alo CC Camera",
    "10537896_Alo CC Camera A4A": "Alo CC Camera",
    "Alo CC Camera A4A": "Alo CC Camera",
    "Alo CC Camera A3A": "Alo CC Camera",
    "Alo Camera": "Alo CC Camera",
    "Alo Camera A3A": "Alo CC Camera",
    "Alo Camera A4A": "Alo CC Camera",
    "Camera Accessories": "Alo CC Camera",
    "Camera Accessory": "Alo CC Camera",
    "IoT Camera": "Alo CC Camera",
    "IOT Camera": "Alo CC Camera",
    "Biometric Status Check": "Biometric Check",
    "Sim Verification": "SIM Verification",
    
    // Newly mapped entries from validation
    "Prepaid Current Balance Refund": "Prepaid Balance Refund",
    "Postpaid Current Balance Refund": "Postpaid Balance Refund",
    "Local Advance Refund": "Local Advance Refund",
    "Advance Refund": "Local Advance Refund",
    "21015902_ZTE_F30 Pro_SF": "ZTE F30 Pro SF",
    "11015902_ZTE_U10S Pro_SF": "ZTE U10S Pro SF",
    "Product Migration - Post Paid": "Product Migration",
    "SMS ROAMING": "SMS Roaming",
    // SD = Security Deposit (not prepaid balance)
    "Local SD Refund": "Security Deposit Refund",
    "SD Refund": "Security Deposit Refund"
};

const categorySims = ["Djuice", "Skitto", "Prime", "No. 1 Plan", "Power Prime", "Recycle SIM", "eSIM Prepaid", "eSIM Postpaid", "eSIM Skitto", "Nishchinto Basic"];
const categoryKits = ["Regular Kit", "Skitto Kit", "eSIM Kit", "eSIM Skitto Kit"];
const categoryServices = [
    "ERS", "Deactivation", "Death ToF", "MNP", "MNP Check", "Ownership Transfer",
    "Recycle SIM Re-issue", "FOC Regular", "FOC eSIM", "FOC Govt. Regular",
    "FOC Govt. eSIM", "Itemized Bill", "Biometric Check", "SIM Verification",
    "Prepaid Balance Refund", "Local Advance Refund", "Postpaid Balance Refund", "Security Deposit Refund",
    "Product Migration", "SMS Roaming", "Faulty /Damaged Scratch Card"
];

// Category learned from ITEM_CATEGORY_CODE / PRODUCT_GROUP for items the
// catalog does not know yet, so a future service/SIM variant lands in the
// right report section instead of Other / Handsets. The item still shows
// as unmapped so it can be mapped properly.
const dynamicItemCategories = {};
const dynamicSimItems = new Set();

function getCategory(itemName) {
    if (categorySims.includes(itemName) || categoryKits.includes(itemName)) return "Sims & Kits";
    if (categoryServices.includes(itemName) || itemName.includes("FOC") || itemName.toLowerCase().includes("refund")) return "Services & FOC";
    if (dynamicItemCategories[itemName]) return dynamicItemCategories[itemName];
    return "Other / Handsets";
}

function isSimItem(itemName) {
    return categorySims.includes(itemName) || dynamicSimItems.has(itemName);
}

const customSortOrder = [
    "No. 1 Plan",
    "Prime",
    "Djuice",
    "Skitto",
    "Power Prime",
    "Recycle SIM",
    "eSIM Prepaid",
    "eSIM Postpaid",
    "eSIM Skitto",
    "Nishchinto Basic",
    "Regular Kit",
    "Skitto Kit",
    "eSIM Kit",
    "eSIM Skitto Kit",
    "ERS",
    "Deactivation",
    "Death ToF",
    "MNP",
    "MNP Check",
    "Product Migration",
    "Ownership Transfer",
    "Recycle SIM Re-issue",
    "FOC Regular",
    "FOC eSIM",
    "FOC Govt. Regular",
    "FOC Govt. eSIM",
    "Itemized Bill",
    "Biometric Check",
    "SIM Verification",
    "Prepaid Balance Refund",
    "Local Advance Refund",
    "Postpaid Balance Refund",
    "Security Deposit Refund",
    "SMS Roaming",
    "Faulty /Damaged Scratch Card",
    "Alo CC Camera",
    "Pocket Router",
    "Modem",
    "ZTE F30 Pro SF",
    "ZTE U10S Pro SF"
];

function compareItems(a, b) {
    let idxA = customSortOrder.indexOf(a);
    let idxB = customSortOrder.indexOf(b);

    if (idxA === -1 && a.endsWith(" FOC")) {
        const parentIdx = customSortOrder.indexOf(a.replace(" FOC", ""));
        if (parentIdx !== -1) idxA = parentIdx + 0.5;
    }
    if (idxB === -1 && b.endsWith(" FOC")) {
        const parentIdx = customSortOrder.indexOf(b.replace(" FOC", ""));
        if (parentIdx !== -1) idxB = parentIdx + 0.5;
    }
    // Future ZTE models sort with the known ZTE handsets, not at the end.
    const lastZteIdx = customSortOrder.length - 1;
    if (idxA === -1 && /^zte\b/i.test(a)) idxA = lastZteIdx + 0.5;
    if (idxB === -1 && /^zte\b/i.test(b)) idxB = lastZteIdx + 0.5;

    if (idxA === -1) idxA = 999;
    if (idxB === -1) idxB = 999;
    if (idxA !== idxB) return idxA - idxB;
    return a.localeCompare(b);
}

const agentSortOrder = ["rafi", "wahid", "shovon", "anjam", "rakiba", "asha", "sumon"];

function compareAgents(a, b) {
    const aLower = a.toLowerCase();
    const bLower = b.toLowerCase();

    let idxA = agentSortOrder.indexOf(aLower);
    let idxB = agentSortOrder.indexOf(bLower);

    if (idxA === -1) idxA = 999;
    if (idxB === -1) idxB = 999;

    if (idxA !== idxB) return idxA - idxB;
    return a.localeCompare(b);
}

// Helper: Normalize date strings (ISO, space-separated timestamps, DD-MM-YYYY, DD/MM/YYYY, DD.MM.YYYY)
function normalizeDateStr(raw) {
    if (!raw) return '';
    const trimmed = String(raw).replace(/['"]/g, '').trim();
    // 1. YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD
    let m = trimmed.match(/^(\d{4})[-/. ](\d{1,2})[-/. ](\d{1,2})/);
    if (m) {
        return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }
    // 2. DD-MM-YYYY or DD/MM/YYYY or DD.MM.YYYY
    m = trimmed.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{4})/);
    if (m) {
        return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    // 3. Fallback: split by space or 'T' and take the date portion
    const datePart = trimmed.split(/[\sT]/)[0];
    return datePart || trimmed;
}

// Helper: Escape HTML to prevent XSS
function escapeHTML(str) {
    if (typeof str !== 'string') return str;
    return str.replace(/[&<>'"]/g, 
        tag => ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            "'": '&#39;',
            '"': '&quot;'
        }[tag] || tag)
    );
}

// ---------- Core helpers (pure logic, unit-tested from tests/) ----------

function convertBengaliDigits(str) {
    const bn = '০১২৩৪৫৬৭৮৯';
    return String(str).replace(/[০-৯]/g, d => String(bn.indexOf(d)));
}

// Parse a money/quantity cell. Empty -> 0, unreadable -> NaN (caller flags it,
// never silently treats garbage as zero). Handles thousands separators,
// parentheses negatives, trailing minus, currency symbols/words, Bengali digits.
function parseNumber(raw) {
    if (raw === null || raw === undefined) return 0;
    if (typeof raw === 'number') return raw;
    let s = convertBengaliDigits(String(raw)).trim();
    if (s === '' || s === '-' || s === '—') return 0;
    let negative = false;
    if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1).trim(); }
    if (/-$/.test(s)) { negative = true; s = s.slice(0, -1).trim(); }
    s = s.replace(/[৳$€£]/g, '')
         .replace(/\b(BDT|TK|TAKA)\b/gi, '')
         .replace(/[\s,]/g, '');
    if (s === '' || s === '+' || s === '-') return 0;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
    const n = parseFloat(s);
    return negative ? -Math.abs(n) : n;
}

function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function formatMoney(n) {
    return round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// CSV cell: always quoted, quotes doubled, spreadsheet formula injection neutralized.
function csvCellSafe(value) {
    let s = String(value === null || value === undefined ? '' : value);
    if (/^\s*[=+\-@|%]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
}

function detectDelimiter(text) {
    const lines = text.split(/\r?\n/).filter(l => l.trim() !== '').slice(0, 20);
    const headerLines = lines.filter(l => /TRANSACTION[ _-]?DATE/i.test(l));
    const sample = headerLines.length ? headerLines : lines.slice(0, 5);
    let best = ',', bestScore = -1;
    for (const delim of [',', ';', '\t']) {
        let score = 0;
        for (const line of sample) {
            let inQ = false;
            for (let i = 0; i < line.length; i++) {
                if (line[i] === '"') inQ = !inQ;
                else if (line[i] === delim && !inQ) score++;
            }
        }
        if (score > bestScore) { bestScore = score; best = delim; }
    }
    return best;
}

// RFC 4180 CSV parser: quoted fields may contain delimiters, quotes and newlines.
function parseCSV(text) {
    const clean = String(text === null || text === undefined ? '' : text).replace(/^\uFEFF/, '');
    const delim = detectDelimiter(clean);
    const rows = [];
    let row = [], field = '', inQuotes = false, fieldQuoted = false;
    const pushField = () => { row.push(fieldQuoted ? field : field.trim()); field = ''; fieldQuoted = false; };
    const pushRow = () => { pushField(); rows.push(row); row = []; };
    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];
        if (inQuotes) {
            if (ch === '"') {
                if (clean[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += ch;
        } else if (ch === '"' && field.trim() === '') {
            inQuotes = true; fieldQuoted = true; field = '';
        } else if (ch === delim) {
            pushField();
        } else if (ch === '\n') {
            pushRow();
        } else if (ch === '\r') {
            if (clean[i + 1] === '\n') i++;
            pushRow();
        } else {
            field += ch;
        }
    }
    if (field !== '' || row.length > 0) pushRow();
    return rows.filter(r => r.length > 1 || (r[0] !== undefined && String(r[0]).trim() !== ''));
}

function contentHash(str) {
    let h = 0x811c9dc5;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0') + '-' + s.length;
}

// Exact-duplicate key: every cell, whitespace/Bengali-digit normalized, and
// short numeric cells canonicalized (1 == 1.0 == 300.00). Long digit strings
// (serials, phone numbers with leading zero) are kept verbatim so distinct
// values can never collide through float precision.
function normalizeCellForKey(cell) {
    const s = convertBengaliDigits(String(cell === null || cell === undefined ? '' : cell))
        .trim().replace(/\s+/g, ' ');
    if (s.length <= 12 && !/^0\d/.test(s) && /^[+-]?[\d,]*\.?\d+$/.test(s)) {
        const n = parseNumber(s);
        if (Number.isFinite(n)) return String(n);
    }
    return s;
}

function rowDedupeKey(row) {
    return row.map(normalizeCellForKey).join('\u001f');
}

function slugId(prefix, parts) {
    const base = parts.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return prefix + '-' + (base || 'x') + '-' + contentHash(parts.join('|')).slice(0, 6);
}

function isTransactionDateHeader(cell) {
    if (typeof cell !== 'string') return false;
    const clean = cell.trim().toUpperCase().replace(/[\s_.\-]+/g, '_');
    return clean === 'TRANSACTION_DATE' || clean === 'TRANS_DATE' || clean === 'TXN_DATE' || clean === 'TRX_DATE' || clean === 'DATE';
}

function findColIndex(hdrs, ...names) {
    const targets = names.map(n => n.toUpperCase().replace(/[\s_]+/g, '_').trim());
    return hdrs.findIndex(h => {
        if (typeof h !== 'string') return false;
        const normH = h.toUpperCase().replace(/[\s_]+/g, '_').trim();
        return targets.includes(normH);
    });
}

// Locate the header row below any title/filter rows and resolve column indices.
function findHeaderAndIndices(rows) {
    const resolve = (headers) => ({
        empIdx: findColIndex(headers, 'EMP_ID', 'EMPLOYEE_ID', 'EMP ID', 'EMPLOYEE ID', 'EMPID'),
        itemIdx: findColIndex(headers, 'ITEM_DESCRIPTION', 'ITEM_DESC', 'PRODUCT_NAME', 'ITEM_NAME', 'ITEM NAME', 'ITEM DESCRIPTION', 'PRODUCT', 'ITEM'),
        qtyIdx: findColIndex(headers, 'QUANTITY', 'QTY', 'QUANTITY_SOLD', 'QTY_SOLD'),
        amountIdx: findColIndex(headers, 'GROSS_AMOUNT', 'AMOUNT', 'GROSS AMOUNT', 'TOTAL_AMOUNT', 'TOTAL AMOUNT', 'GROSS'),
        dateIdx: findColIndex(headers, 'TRANSACTION_DATE', 'TRANSACTION DATE', 'DATE', 'TRANS_DATE', 'TXN_DATE', 'TRX_DATE'),
        focIdx: findColIndex(headers, 'FOC_REASON', 'FOC REASON', 'FOC'),
        unitPriceIdx: findColIndex(headers, 'UNIT_PRICE', 'UNIT PRICE', 'PRICE'),
        discountIdx: findColIndex(headers, 'DISCOUNT', 'DISCOUNT_AMOUNT'),
        catCodeIdx: findColIndex(headers, 'ITEM_CATEGORY_CODE', 'ITEM CATEGORY CODE', 'CATEGORY_CODE', 'CATEGORY CODE', 'CATEGORY', 'ITEM_CATEGORY', 'CATEGORY_NAME', 'SUB_CATEGORY', 'SUBCATEGORY'),
        msisdnIdx: findColIndex(headers, 'MSISDN_IMEI', 'MSISDN IMEI', 'MSISDN', 'IMEI', 'SERVICE_NUMBER'),
        custMsisdnIdx: findColIndex(headers, 'CUSTOMER_MSISDN', 'CUSTOMER MSISDN', 'CUST_MSISDN', 'CUSTOMER_NUMBER', 'CUST_NUMBER', 'CUSTOMER NUMBER'),
        txnTypeIdx: findColIndex(headers, 'TRANSACTION_TYPE', 'TRANSACTION TYPE', 'TXN_TYPE', 'TXN TYPE', 'TYPE'),
        productGroupIdx: findColIndex(headers, 'PRODUCT_GROUP', 'PRODUCT GROUP', 'PROD_GROUP'),
        receiptIdx: findColIndex(headers, 'RECEIPT_NO', 'RECEIPT NO', 'RECEIPT_NUMBER'),
        txnIdx: findColIndex(headers, 'TRANSACTION_ID', 'TRANSACTION ID', 'TXN_ID')
    });
    let fallback = null;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || row.length === 0 || !row.some(isTransactionDateHeader)) continue;
        const headers = row.map(h => (typeof h === 'string' ? h.trim() : String(h === null || h === undefined ? '' : h)));
        const indices = resolve(headers);
        const candidate = { headers, dataStartIndex: i + 1, indices };
        if (!fallback) fallback = candidate;
        const hasEmp = indices.empIdx !== -1;
        const hasAmtOrQty = indices.amountIdx !== -1 || indices.qtyIdx !== -1;
        const hasItem = indices.itemIdx !== -1;
        if (hasEmp && (hasAmtOrQty || hasItem)) return candidate;
    }
    return fallback;
}

// Normalize a ZTE handset description to "ZTE <Model> [Pro] [SF]", so new
// models (U10S, future ones) keep their own name instead of all becoming
// the F30. Leading item codes and underscores are dropped.
function normalizeZteName(rawItem) {
    const cleaned = String(rawItem).replace(/^\d+[_-]/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const tokens = cleaned.split(' ').map(t => {
        const lower = t.toLowerCase();
        if (lower === 'zte') return 'ZTE';
        if (lower === 'sf') return 'SF';
        if (lower === 'pro') return 'Pro';
        return t;
    });
    if (tokens[0] !== 'ZTE' || tokens.length < 2) return null;
    return tokens.join(' ');
}

// Map a raw item description to the canonical catalog name.
// context (optional): { categoryCode, productGroup } from the source row,
// used only as a safe fallback for variants the catalog does not know.
function mapProductName(rawItem, userMapping, context) {
    const ctx = context || {};
    const catCode = String(ctx.categoryCode || '').trim();
    const prodGroup = String(ctx.productGroup || '').trim();
    const user = userMapping || {};
    let item = productMapping[rawItem] || user[rawItem];
    if (!item && customSortOrder.includes(rawItem)) item = rawItem;
    if (!item) {
        const rawLower = rawItem.toLowerCase();
        item = customSortOrder.find(c => c.toLowerCase() === rawLower);
    }
    if (!item) {
        const rawLower = rawItem.toLowerCase();
        for (const [k, v] of Object.entries(productMapping)) {
            if (k.toLowerCase() === rawLower) { item = v; break; }
        }
    }
    if (!item) {
        const rawLower = rawItem.toLowerCase();
        for (const [k, v] of Object.entries(user)) {
            if (k.toLowerCase() === rawLower) { item = v; break; }
        }
    }
    if (!item) {
        if (/^(pre|post)?\s*[-_]?\s*041$/i.test(rawItem)) item = "Regular Kit";
        else if (/tintin[-_\s]*(pre[-_\s]*)?097/i.test(rawItem)) item = "Skitto Kit";
        else if (/ereplacement[-_\s]*skitto/i.test(rawItem)) item = "eSIM Skitto Kit";
        else if (/ereplacement/i.test(rawItem)) item = "eSIM Kit";
        else if (/^flexi[-_\s]*load$/i.test(rawItem)) item = "ERS";
    }
    if (!item) {
        if (/(alo[\s\S]*(camera|cam)|camera\s*(accessor(y|ies)|cable|mount|bracket|adapter|stand)|(iot|smart|ip|cc|cctv)\s*camera)/i.test(rawItem)) item = "Alo CC Camera";
        else if (/\bzte\b|zte[-_]/i.test(rawItem) || /^zte$/i.test(prodGroup)) item = normalizeZteName(rawItem);
    }
    if (!item) {
        if (/tof.*indv|transfer.*ownership|ownership.*transfer/i.test(rawItem)) item = "Ownership Transfer";
        else if (/death.*(case|tof)|tof.*death/i.test(rawItem)) item = "Death ToF";
        else if (/sim.*verif/i.test(rawItem)) item = "SIM Verification";
        else if (/bio.*(check|status|verif)/i.test(rawItem)) item = "Biometric Check";
        else if (/de[-_\s]*activat/i.test(rawItem)) item = "Deactivation";
        // MNP Check is its own free service; only the charge is "MNP".
        else if (/mnp[\s_-]*check/i.test(rawItem) || /^mnpcheck$/i.test(catCode.replace(/[\s_-]/g, ''))) item = "MNP Check";
        else if (/\bmnp\b/i.test(rawItem)) item = "MNP";
        else if (/product\s*migration|pre\s*to\s*post\s*migration/i.test(rawItem) || /^pretopostmigration$/i.test(catCode.replace(/[\s_-]/g, ''))) item = "Product Migration";
        else if (/sms\s*roaming/i.test(rawItem)) item = "SMS Roaming";
        else if (/(faulty|damaged)[\s\S]*scratch\s*card/i.test(rawItem)) item = "Faulty /Damaged Scratch Card";
        else if (/nishchinto\s*basic/i.test(rawItem)) item = "Nishchinto Basic";
        else if (/reactivat|recycle.*re[-_\s]*issue/i.test(rawItem)) item = "Recycle SIM Re-issue";
        else if (/itemized.*bill/i.test(rawItem)) item = "Itemized Bill";
        else if (/foc\s*govt\.?\s*esim/i.test(rawItem)) item = "FOC Govt. eSIM";
        else if (/foc\s*govt\.?\s*reg/i.test(rawItem)) item = "FOC Govt. Regular";
        else if (/foc\s*esim/i.test(rawItem)) item = "FOC eSIM";
        else if (/foc\s*reg/i.test(rawItem)) item = "FOC Regular";
        else if (/refund/i.test(rawItem)) {
            // SD = Security Deposit; check it before the prepaid fallback.
            if (/security|\bsd\b/i.test(rawItem)) item = "Security Deposit Refund";
            else if (/postpaid/i.test(rawItem)) item = "Postpaid Balance Refund";
            else if (/advance/i.test(rawItem)) item = "Local Advance Refund";
            else item = "Prepaid Balance Refund";
        }
    }
    if (item) return { item, mapped: true };
    // Unknown item: classify by source category/group where that is safe,
    // so it lands in the right section; it stays flagged unmapped.
    const catLower = catCode.toLowerCase();
    const groupLower = prodGroup.toLowerCase();
    if (/^service$/.test(groupLower) || /migration|check|roaming|scratch/.test(catLower)) {
        dynamicItemCategories[rawItem] = "Services & FOC";
    } else if (/newsim|unpairedsim/.test(catLower.replace(/[\s_-]/g, ''))) {
        dynamicItemCategories[rawItem] = "Sims & Kits";
        dynamicSimItems.add(rawItem);
    } else if (/simreplacement|bulk/.test(catLower.replace(/[\s_-]/g, '')) || /kit|tintin/.test(groupLower)) {
        dynamicItemCategories[rawItem] = "Sims & Kits";
    }
    return { item: rawItem, mapped: false };
}

function ersSubType(rawCatCode, amount) {
    const cleaned = String(rawCatCode || '').trim().toLowerCase();
    // An explicit category from the source always wins. The powerload
    // amount list is only a heuristic for blank/generic categories —
    // a flexiload-category row stays Flexiload even if its amount
    // happens to be a known powerload price.
    if (cleaned === 'powerload' || cleaned === 'power load' || cleaned === 'power_load') return 'Powerload';
    if (cleaned === 'flexiload' || cleaned === 'flexi load' || cleaned === 'flexi_load') return 'Flexiload';
    if (cleaned === 'roaming_bdt' || cleaned === 'roaming bdt' || cleaned === 'roamingbdt') return 'Roaming BDT';
    if (cleaned === 'bill payment' || cleaned === 'billpayment' || cleaned === 'bill_payment' || cleaned === 'billpay' || cleaned === 'bill pay' || cleaned.startsWith('bill')) return 'Bill Payment';
    if (cleaned === 'bundle') return 'Bundle';
    if (cleaned === 'internet') return 'Internet';
    if (cleaned === 'voice') return 'Voice';
    if (cleaned === 'fifa') return 'FIFA';
    if (cleaned === 'rate_cutter' || cleaned === 'rate cutter' || cleaned === 'ratecutter') return 'Rate Cutter';
    const generic = ['', 'ers', 'reload', 'flexi', 'other', 'unknown', 'service', 'general', 'na', 'n/a', '-'];
    if (generic.includes(cleaned)) {
        return powerloadAmounts.has(amount) ? 'Powerload' : 'Flexiload';
    }
    return String(rawCatCode).trim().split(/[\s_-]+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// FOC type breakdown: FOC rows keep their source FOC_REASON so an FOC
// report row can expand into quantities per type (Eric, round 4).
// Display names are tidied but recognizable; unknown future reasons
// show as-is, and a blank reason groups under "Unspecified" so the
// breakdown always sums to the FOC row quantity.
const focReasonDisplayNames = {
    'star status': 'Star Status',
    'corporate/business solution': 'Corporate/Business Solution',
    'tof-same subscriber': 'TOF-Same Subscriber',
    'technical fault': 'Technical Fault',
    'govt sim': 'Govt SIM',
    'government sim': 'Govt SIM',
    'damaged sim card': 'Damaged SIM Card',
    'skitto migration': 'Skitto Migration'
};
function formatFocReason(rawReason) {
    const cleaned = String(rawReason === null || rawReason === undefined ? '' : rawReason).trim().replace(/\s+/g, ' ');
    if (!cleaned) return 'Unspecified';
    return focReasonDisplayNames[cleaned.toLowerCase()] || cleaned;
}
function isFocItem(itemName) {
    return String(itemName || '').includes('FOC');
}
// [[reason, qty], ...] largest first; ties alphabetical for stable output.
function sortedFocBreakdown(breakdown) {
    return Object.entries(breakdown || {})
        .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
}
// Numbers behind one FOC type (Eric, round 5: tapping a type shows
// that type's numbers, not just its count). A number sold twice under
// the same type appears once with qty 2 (badge shows ×2); FOC rows
// with no usable number are counted in noNumberQty so that
// sum(number qtys) + noNumberQty always equals the type quantity.
function focTypeNumbers(data, reason) {
    const numbers = [];
    for (const sim of (data && data.simNumbers) || []) {
        const qty = sim.focReasons ? sim.focReasons[reason] : undefined;
        if (qty) numbers.push({ number: sim.number, agent: sim.agent, qty });
    }
    const noNumberQty = ((data && data.focNoNumber) || {})[reason] || 0;
    const totalQty = numbers.reduce((sum, n) => sum + n.qty, 0) + noNumberQty;
    return { numbers, noNumberQty, totalQty };
}

function cleanServiceNumber(rawNum) {
    let cleanedNum = String(rawNum || '').replace(/["'+\s]/g, '');
    if (cleanedNum.startsWith('880')) cleanedNum = '0' + cleanedNum.substring(3);
    else if (cleanedNum.startsWith('88')) cleanedNum = cleanedNum.substring(2);
    if (cleanedNum.length === 10 && /^[1-9]/.test(cleanedNum)) cleanedNum = '0' + cleanedNum;
    return (cleanedNum.length >= 9 && cleanedNum.length <= 13 && /^[0-9]+$/.test(cleanedNum)) ? cleanedNum : '';
}

// Aggregate loaded files into the report summary plus a reconciliation record.
// Exact duplicate rows (within or across files) are counted once, per Eric's
// decision, and reported in recon. Every source row is accounted for:
// sourceRows = countedRows + duplicateRows + skippedRows, and
// reportGross = sourceGross - duplicateAmount - skippedAmount
//               + focAdjustment + refundAdjustment.
function aggregateFiles(files, userMapping) {
    const globalSummary = {};
    const uniqueItems = new Set(), uniqueAgents = new Set(), unmapped = new Set();
    const uniqueErsAmounts = new Set(), uniqueErsCategories = new Set(), allDates = new Set();
    const recon = {
        sourceRows: 0, countedRows: 0, duplicateRows: 0, duplicateAmount: 0,
        skippedRows: 0, skippedReasons: {}, skippedAmount: 0,
        sourceGross: 0, reportGross: 0, focAdjustment: 0, refundAdjustment: 0,
        mismatchRows: 0, bundleRows: 0, bundleQtySuppressed: 0
    };
    const seenRows = new Set();
    const addSkip = (reason, amount) => {
        recon.skippedRows++;
        recon.skippedReasons[reason] = (recon.skippedReasons[reason] || 0) + 1;
        recon.skippedAmount = round2(recon.skippedAmount + (Number.isFinite(amount) ? amount : 0));
    };

    for (const file of files) {
        const idx = file.indices;
        recon.sourceRows += (file.sourceRowCount !== undefined ? file.sourceRowCount : file.records.length);
        if (file.skippedReasons) {
            for (const [reason, count] of Object.entries(file.skippedReasons)) {
                recon.skippedRows += count;
                recon.skippedReasons[reason] = (recon.skippedReasons[reason] || 0) + count;
            }
            recon.skippedAmount = round2(recon.skippedAmount + (file.skippedAmount || 0));
        }
        if (file.sourceGross !== undefined) {
            recon.sourceGross = round2(recon.sourceGross + file.sourceGross);
        } else {
            for (const row of file.records) {
                const a = parseNumber(row[idx.amountIdx]);
                if (Number.isFinite(a)) recon.sourceGross = round2(recon.sourceGross + a);
            }
        }

        for (const row of file.records) {
            const originalAmount = parseNumber(row[idx.amountIdx]);

            const key = rowDedupeKey(row);
            if (seenRows.has(key)) {
                recon.duplicateRows++;
                recon.duplicateAmount = round2(recon.duplicateAmount + (Number.isFinite(originalAmount) ? originalAmount : 0));
                continue;
            }
            seenRows.add(key);

            const rawAgent = row[idx.empIdx] ? String(row[idx.empIdx]).trim() : '';
            const agentId = rawAgent.replace(/^gpc[a-z0-9]*\./i, '').replace('gpcf7329.', '').trim();
            if (!agentId || agentId.toLowerCase().includes('total') || agentId.toLowerCase().includes('report')) {
                addSkip('Missing or total/report agent row', originalAmount);
                continue;
            }

            const rawItem = row[idx.itemIdx] ? String(row[idx.itemIdx]).trim().replace(/\s+/g, ' ') : '';
            if (!rawItem) { addSkip('Missing item description', originalAmount); continue; }

            const qtyRaw = row[idx.qtyIdx], amountRaw = row[idx.amountIdx];
            let qty = parseNumber(qtyRaw);
            let amount = originalAmount;
            let unitPrice = idx.unitPriceIdx !== -1 ? parseNumber(row[idx.unitPriceIdx]) : 0;
            if (!Number.isFinite(unitPrice)) unitPrice = 0;
            if ((String(qtyRaw === null || qtyRaw === undefined ? '' : qtyRaw).trim() !== '' && !Number.isFinite(qty)) ||
                (String(amountRaw === null || amountRaw === undefined ? '' : amountRaw).trim() !== '' && !Number.isFinite(amount))) {
                addSkip('Unreadable quantity or amount', 0);
                continue;
            }
            if (!Number.isFinite(qty)) qty = 0;
            if (!Number.isFinite(amount)) amount = 0;

            // Reconciliation check: unit*qty - discount should equal gross.
            if (idx.discountIdx !== undefined && idx.discountIdx !== -1 &&
                String(row[idx.discountIdx] === null || row[idx.discountIdx] === undefined ? '' : row[idx.discountIdx]).trim() !== '' &&
                idx.unitPriceIdx !== -1) {
                const discount = parseNumber(row[idx.discountIdx]);
                if (Number.isFinite(discount) && Math.abs(unitPrice * qty - discount - amount) > 0.01) {
                    recon.mismatchRows++;
                }
            }

            const mapped = mapProductName(rawItem, userMapping, {
                categoryCode: idx.catCodeIdx !== -1 ? row[idx.catCodeIdx] : '',
                productGroup: idx.productGroupIdx !== undefined && idx.productGroupIdx !== -1 ? row[idx.productGroupIdx] : ''
            });
            let item = mapped.item;
            if (!mapped.mapped) unmapped.add(rawItem);

            // Business Rule 1: Skip reactivation check fees with 0 price
            if (item === "Recycle SIM Re-issue" && unitPrice === 0) {
                addSkip('Zero-price reactivation check', amount);
                continue;
            }

            // Business Rule 2: Refund inversion
            const rawTxnType = idx.txnTypeIdx !== undefined && idx.txnTypeIdx !== -1 && row[idx.txnTypeIdx]
                ? String(row[idx.txnTypeIdx]).trim().toLowerCase() : '';
            const isRefundTxn = rawTxnType === 'refund' || rawTxnType === 'return' || rawTxnType === 'cancellation';
            if (isRefundTxn) {
                if (amount > 0) amount = -amount;
                if (qty > 0) qty = -qty;
            } else if (amount < 0 && qty > 0) {
                qty = -qty;
            }
            if (amount !== originalAmount) {
                recon.refundAdjustment = round2(recon.refundAdjustment + (amount - originalAmount));
            }

            // Business Rule 3: FOC logic (amount forced to 0, tracked in recon)
            let focReasonDisplay = null;
            if (idx.focIdx !== -1 && row[idx.focIdx] && String(row[idx.focIdx]).trim() !== "") {
                focReasonDisplay = formatFocReason(row[idx.focIdx]);
                const focReason = String(row[idx.focIdx]).trim().toLowerCase();
                if (categoryServices.includes(item) && !item.includes("FOC")) {
                    item = item + " FOC";
                } else {
                    const isEsim = (unitPrice === 349 ||
                        rawItem.toLowerCase().includes("esim") ||
                        rawItem.toLowerCase().includes("ereplacement") ||
                        item.toLowerCase().includes("esim"));
                    if (focReason.includes("govt") || focReason.includes("government")) {
                        item = isEsim ? "FOC Govt. eSIM" : "FOC Govt. Regular";
                    } else {
                        item = isEsim ? "FOC eSIM" : "FOC Regular";
                    }
                }
                if (amount !== 0) {
                    recon.focAdjustment = round2(recon.focAdjustment - amount);
                    amount = 0;
                }
            }

            // Business Rule 4: Bundle quantity suppression (no activation double-count)
            const rawProdGroup = idx.productGroupIdx !== undefined && idx.productGroupIdx !== -1 && row[idx.productGroupIdx]
                ? String(row[idx.productGroupIdx]).trim().toLowerCase() : '';
            let bundleQtyRaw = 0;
            if (rawItem.toLowerCase().includes('bundle') || rawProdGroup.includes('bundle') || rawItem === "Power Prime Service") {
                recon.bundleRows++;
                recon.bundleQtySuppressed += qty;
                bundleQtyRaw = qty;
                qty = 0;
            }

            if (idx.dateIdx !== -1 && row[idx.dateIdx] && String(row[idx.dateIdx]).trim()) {
                const normDate = normalizeDateStr(row[idx.dateIdx]);
                if (normDate) allDates.add(normDate);
            }

            if (!globalSummary[agentId]) globalSummary[agentId] = {};
            if (!globalSummary[agentId][item]) {
                globalSummary[agentId][item] = { qty: 0, amount: 0, bundleQty: 0, bundleAmount: 0, simNumbers: [], ersBreakdown: {}, focBreakdown: {}, focNoNumber: {} };
            }
            const bucket = globalSummary[agentId][item];
            bucket.qty += qty;
            bucket.amount = round2(bucket.amount + amount);
            if (bundleQtyRaw) {
                bucket.bundleQty += bundleQtyRaw;
                bucket.bundleAmount = round2(bucket.bundleAmount + amount);
            }

            // FOC type breakdown: quantities per FOC_REASON, recorded with
            // the same (post-suppression) qty as the bucket so the
            // breakdown always sums to the FOC row quantity. An FOC item
            // with no reason in the source groups under "Unspecified".
            const focBreakdownReason = isFocItem(item) ? (focReasonDisplay || 'Unspecified') : null;
            if (focBreakdownReason) {
                bucket.focBreakdown[focBreakdownReason] = (bucket.focBreakdown[focBreakdownReason] || 0) + qty;
            }

            // Business Rule 5: ERS breakdown (actual quantity kept per entry)
            if (item === "ERS") {
                const subType = ersSubType(idx.catCodeIdx !== -1 ? row[idx.catCodeIdx] : '', amount);
                if (!bucket.ersBreakdown[subType]) {
                    bucket.ersBreakdown[subType] = { qty: 0, amount: 0, amounts: [] };
                }
                bucket.ersBreakdown[subType].qty += qty;
                bucket.ersBreakdown[subType].amount = round2(bucket.ersBreakdown[subType].amount + amount);
                bucket.ersBreakdown[subType].amounts.push({ amount: amount, agent: agentId, qty: qty });
                uniqueErsAmounts.add(amount);
                uniqueErsCategories.add(subType);
            }

            // Business Rule 6: Service numbers, with exact qty/amount per number
            // so number search never has to estimate.
            if (item !== "ERS") {
                let rawNum = idx.msisdnIdx !== -1 && row[idx.msisdnIdx] ? String(row[idx.msisdnIdx]).trim() : '';
                const isPotentialPhone = /^\d{10,13}$/.test(rawNum.replace(/["'+\s]/g, ''));
                if (!isPotentialPhone && idx.custMsisdnIdx !== undefined && idx.custMsisdnIdx !== -1 && row[idx.custMsisdnIdx]) {
                    const custNum = String(row[idx.custMsisdnIdx]).trim();
                    if (custNum) rawNum = custNum;
                }
                const cleanedNum = cleanServiceNumber(rawNum);
                if (cleanedNum) {
                    const existing = bucket.simNumbers.find(s => s.number === cleanedNum);
                    if (existing) {
                        existing.qty += qty;
                        existing.amount = round2(existing.amount + amount);
                        if (focBreakdownReason) {
                            if (!existing.focReasons) existing.focReasons = {};
                            existing.focReasons[focBreakdownReason] = (existing.focReasons[focBreakdownReason] || 0) + qty;
                        }
                    } else {
                        const entry = { number: cleanedNum, agent: agentId, qty: qty, amount: round2(amount) };
                        // Per-number FOC reasons keep the breakdown exact
                        // under number search (filtered rows only).
                        if (focBreakdownReason) entry.focReasons = { [focBreakdownReason]: qty };
                        bucket.simNumbers.push(entry);
                    }
                } else if (focBreakdownReason) {
                    // FOC row with no usable number: counted per type so
                    // the type's numbers + "No number" still sum to its qty.
                    bucket.focNoNumber[focBreakdownReason] = (bucket.focNoNumber[focBreakdownReason] || 0) + qty;
                }
            }

            uniqueItems.add(item);
            uniqueAgents.add(agentId);
            recon.countedRows++;
            recon.reportGross = round2(recon.reportGross + amount);
        }
    }

    recon.duplicateAmount = round2(recon.duplicateAmount);
    recon.skippedAmount = round2(recon.skippedAmount);
    recon.sourceGross = round2(recon.sourceGross);
    recon.reportGross = round2(recon.reportGross);
    return {
        globalSummary,
        uniqueItems: Array.from(uniqueItems),
        uniqueAgents: Array.from(uniqueAgents),
        unmappedItems: Array.from(unmapped),
        uniqueErsAmounts: Array.from(uniqueErsAmounts),
        uniqueErsCategories: Array.from(uniqueErsCategories),
        allDates: Array.from(allDates).sort(),
        recon
    };
}

// Apply ERS category/amount filters and number search to one item bucket.
// Returns null when the item is excluded. Search amounts are exact sums of
// the matching numbers' rows — never estimates. ERS is excluded during
// number search (it has no service numbers in this report).
function filterDisplayData(item, data, opts) {
    const search = (opts && opts.search) || '';
    const ersCategories = (opts && opts.ersCategories) || [];
    const ersAmounts = (opts && opts.ersAmounts) || [];
    if (item === "ERS") {
        if (search !== '') return null;
        const breakdown = {};
        let qty = 0, amount = 0;
        for (const [subType, subData] of Object.entries(data.ersBreakdown || {})) {
            if (!ersCategories.includes(subType)) continue;
            const filtered = (subData.amounts || []).filter(x => ersAmounts.includes(String(x.amount)));
            if (filtered.length === 0) continue;
            const subQty = filtered.reduce((sum, x) => sum + (x.qty !== undefined ? x.qty : 1), 0);
            const subAmt = round2(filtered.reduce((sum, x) => sum + x.amount, 0));
            breakdown[subType] = { qty: subQty, amount: subAmt, amounts: filtered };
            qty += subQty;
            amount = round2(amount + subAmt);
        }
        if (qty === 0 && amount === 0) return null;
        return { qty, amount, simNumbers: [], ersBreakdown: breakdown, focBreakdown: {}, focNoNumber: {} };
    }
    if (search !== '') {
        const matching = (data.simNumbers || []).filter(sim => sim.number.includes(search));
        if (matching.length === 0) return null;
        // FOC breakdown reflects only the matching numbers' rows, so it
        // sums to the searched quantity just like the amount does.
        const focBreakdown = {};
        for (const sim of matching) {
            for (const [reason, reasonQty] of Object.entries(sim.focReasons || {})) {
                focBreakdown[reason] = (focBreakdown[reason] || 0) + reasonQty;
            }
        }
        return {
            qty: matching.reduce((sum, s) => sum + (s.qty || 0), 0),
            amount: round2(matching.reduce((sum, s) => sum + (s.amount || 0), 0)),
            simNumbers: matching,
            ersBreakdown: {},
            focBreakdown,
            // No-number FOC rows cannot match a number search.
            focNoNumber: {}
        };
    }
    return { qty: data.qty, amount: round2(data.amount), bundleQty: data.bundleQty || 0, bundleAmount: round2(data.bundleAmount || 0), simNumbers: data.simNumbers || [], ersBreakdown: data.ersBreakdown || {}, focBreakdown: data.focBreakdown || {}, focNoNumber: data.focNoNumber || {} };
}

// Consolidated CSV export of exactly the currently filtered view.
function buildConsolidatedExport(consolidated, opts) {
    const lines = ["Category,Item Description,Total Quantity,Gross Amount"];
    let grandQty = 0, grandAmount = 0;
    const rowCount = { value: 0 };
    let breakdownRows = 0;
    for (const category of displayCategories) {
        const items = Object.keys(consolidated)
            .filter(item => getCategory(item) === category)
            .sort(compareItems);
        for (const item of items) {
            const display = filterDisplayData(item, consolidated[item], opts);
            if (!display) continue;
            lines.push([csvCellSafe(category), csvCellSafe(item), display.qty, round2(display.amount).toFixed(2)].join(','));
            grandQty += display.qty;
            grandAmount = round2(grandAmount + display.amount);
            rowCount.value++;
            // FOC type detail lines under the FOC item: indented type
            // name and its quantity, amount left blank so summing the
            // Gross Amount column never double-counts. Grand totals
            // above count the FOC item once, as before.
            for (const [reason, reasonQty] of sortedFocBreakdown(display.focBreakdown)) {
                lines.push(['', csvCellSafe('    ' + reason), reasonQty, ''].join(','));
                breakdownRows++;
            }
        }
    }
    lines.push(['', csvCellSafe('Grand Total'), grandQty, round2(grandAmount).toFixed(2)].join(','));
    return { csv: lines.join('\n'), grandQty, grandAmount: round2(grandAmount), rows: rowCount.value, breakdownRows };
}

export {
    productMapping, customSortOrder, displayCategories, categorySims, categoryKits,
    categoryServices, powerloadAmounts, agentSortOrder, focReasonDisplayNames,
    getCategory, compareItems, compareAgents,
    normalizeDateStr, escapeHTML, parseCSV, detectDelimiter, parseNumber, round2,
    formatMoney, csvCellSafe, contentHash, convertBengaliDigits, normalizeCellForKey, rowDedupeKey,
    findHeaderAndIndices, mapProductName, aggregateFiles, filterDisplayData,
    isSimItem, normalizeZteName, ersSubType, formatFocReason, isFocItem, sortedFocBreakdown, focTypeNumbers,
    buildConsolidatedExport, slugId, cleanServiceNumber
};
