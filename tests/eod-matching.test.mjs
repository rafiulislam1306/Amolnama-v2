// tests/eod-matching.test.mjs
// EOD core: sales-core port + matching engine.
// Fixture is anonymized and built from the 30 Dec 2026 aggregates in
// Central-Reconciliation-System-Design.md (Normal Kit 53 = 36 paid + 17 FOC,
// Djuice 4 bundle pairs, ERS 2,029, Deactivation 116, Ownership Transfer
// FOC 79, one -30.27 refund, SIM Verification 5). No customer numbers.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    aggregateFiles, findHeaderAndIndices, mapProductName, parseCSV, parseNumber,
    productMapping
} from '../src/features/eod/sales-core.js';
import {
    AGENT_ALIASES, canonicalAgentName, canonicalItemForTransaction,
    canonicalizeTransaction, matchDay, slugForAgentName
} from '../src/features/eod/matching.js';

const DATE = '30/12/2026';
const tx = (agentName, name, qty, amount, extra = {}) => ({
    agentName, name, qty, amount, type: 'Item', dateStr: DATE, isDeleted: false, ...extra
});
const bucket = (qty, amount) => ({ qty, amount, simNumbers: [], ersBreakdown: {}, focBreakdown: {}, focNoNumber: {} });
const findRow = (result, agent, item) => result.rows.find(r => r.agent === agent && r.item === item);

// ---------- sales-core port ----------

test('sales-core: GRAMEENPHONE PREPAID and Nischinto_Bundle map to Djuice', () => {
    assert.equal(productMapping['GRAMEENPHONE PREPAID'], 'Djuice');
    assert.equal(productMapping['Nischinto_Bundle'], 'Djuice');
    assert.equal(mapProductName('GRAMEENPHONE PREPAID').item, 'Djuice');
    assert.equal(mapProductName('Nischinto_Bundle').item, 'Djuice');
});

test('sales-core: parseNumber handles separators, negatives, Bengali digits, garbage', () => {
    assert.equal(parseNumber('1,234.50'), 1234.5);
    assert.equal(parseNumber('(30.27)'), -30.27);
    assert.equal(parseNumber('২০২৯'), 2029);
    assert.ok(Number.isNaN(parseNumber('abc')));
    assert.equal(parseNumber(''), 0);
});

test('sales-core: CSV with preamble rows, dedupe, bundle suppression, FOC, refund, zero-reactivation', () => {
    const csv = [
        'AgentWise Transaction Report,,,,,,,,,,,',
        'From Date,30/12/2026,To Date,30/12/2026,,,,,,,,',
        'Center,Grameenphone Center,,,,,,,,,,',
        'TRANSACTION_DATE,EMP_ID,ITEM_DESCRIPTION,QUANTITY,UNIT_PRICE,DISCOUNT,GROSS_AMOUNT,FOC_REASON,ITEM_CATEGORY_CODE,PRODUCT_GROUP,TRANSACTION_TYPE,MSISDN_IMEI',
        // Djuice bundle pair: qty counted once, amount kept on both rows.
        '30/12/2026,gpcf7329.anjam,DJUICE,1,200,0,200,,,,,',
        '30/12/2026,gpcf7329.anjam,Djuice_Bundle,1,200,0,200,,bundle,bundle,,',
        // Exact duplicate of the DJUICE row: counted once (Eric's rule).
        '30/12/2026,gpcf7329.anjam,DJUICE,1,200,0,200,,,,,',
        // Paid Regular Kit + FOC Regular Kit.
        '30/12/2026,gpcf7329.anjam,PRE - 041,1,400,100,300,,,,,',
        '30/12/2026,gpcf7329.rakiba,PRE - 041,1,400,400,0,4G Replacement Drive,,,,',
        // Ownership Transfer FOC (service + FOC reason).
        '30/12/2026,gpcf7329.rakiba,TOF Indv To Indv,1,115,115,0,TOF-Same Subscriber,,,,',
        // Refund: negative gross flips qty sign in the bucket.
        '30/12/2026,gpcf7329.sumon,Prepaid Balance Refund,1,30.27,0,-30.27,,,,,',
        // Zero-price reactivation check is skipped; paid reactivation counts.
        '30/12/2026,gpcf7329.sumon,Reactivation,1,0,0,0,,,,,',
        '30/12/2026,gpcf7329.sumon,Reactivation,1,115,0,115,,,,,',
        // ERS row.
        '30/12/2026,gpcf7329.wahid,Flexiload,1,500,0,500,,flexiload,,,'
    ].join('\n');

    const rows = parseCSV(csv);
    const header = findHeaderAndIndices(rows);
    assert.ok(header, 'header found below preamble');
    assert.equal(header.dataStartIndex, 4);

    const { globalSummary, recon } = aggregateFiles([
        { records: rows.slice(header.dataStartIndex), indices: header.indices }
    ]);

    assert.equal(globalSummary.anjam.Djuice.qty, 1, 'bundle qty suppressed');
    assert.equal(globalSummary.anjam.Djuice.amount, 400, 'bundle amount kept');
    assert.equal(globalSummary.anjam['Regular Kit'].qty, 1);
    assert.equal(globalSummary.rakiba['FOC Regular'].qty, 1);
    assert.equal(globalSummary.rakiba['FOC Regular'].amount, 0, 'FOC amount forced to 0');
    assert.equal(globalSummary.rakiba['Ownership Transfer FOC'].qty, 1);
    assert.equal(globalSummary.sumon['Prepaid Balance Refund'].qty, -1);
    assert.equal(globalSummary.sumon['Prepaid Balance Refund'].amount, -30.27);
    assert.equal(globalSummary.sumon['Recycle SIM Re-issue'].qty, 1, 'zero-price reactivation skipped');
    assert.equal(globalSummary.wahid.ERS.amount, 500);
    assert.equal(recon.duplicateRows, 1, 'exact duplicate counted once');
    assert.equal(recon.skippedReasons['Zero-price reactivation check'], 1);
    assert.equal(recon.sourceRows, recon.countedRows + recon.duplicateRows + recon.skippedRows);
    assert.equal(
        recon.reportGross,
        Math.round((recon.sourceGross - recon.duplicateAmount - recon.skippedAmount
            + recon.focAdjustment + recon.refundAdjustment) * 100) / 100,
        'recon gross equation balances'
    );
});

// ---------- canonicalization ----------

test('matching: agent aliases, anjam is Shovon both ways', () => {
    assert.deepEqual(AGENT_ALIASES, {
        anjam: 'Shovon', rakiba: 'Rakiba', sumon: 'Sumon',
        wahid: 'Wahid', rafi: 'Rafi', asha: 'Asha'
    });
    assert.equal(canonicalAgentName('anjam'), 'Shovon');
    assert.equal(canonicalAgentName('Shovon'), 'Shovon');
    assert.equal(slugForAgentName('Shovon'), 'anjam');
    assert.equal(slugForAgentName('Razu Vai'), null);
});

test('matching: Amolnama names canonicalize to AgentWise items', () => {
    const cases = [
        ['Regular Replacement', 'Regular Kit'],
        ['Skitto Replacement', 'Skitto Kit'],
        ['eSIM Replacement', 'eSIM Kit'],
        ['Skitto eSIM Replacement', 'eSIM Skitto Kit'],
        ['FOC Regular', 'FOC Regular'],
        ['FOC eSIM', 'FOC eSIM'],
        ['Govt. FOC', 'FOC Govt. Regular'],
        ['Death TOF', 'Death ToF'],
        ['Ownership Transfer', 'Ownership Transfer'],
        ['MNP', 'MNP'],
        ['Itemized Bill', 'Itemized Bill'],
        ['Recycle SIM Reissue', 'Recycle SIM Re-issue'],
        ['No. 1 Plan', 'No. 1 Plan'],
        ['Djuice', 'Djuice'],
        ['eSIM Prepaid', 'eSIM Prepaid'],
        ['ERS Flexiload', 'ERS'],
        ['MySIM', 'My SIM'],
        ['My SIM', 'My SIM']
    ];
    for (const [name, item] of cases) {
        assert.equal(canonicalItemForTransaction({ name, type: 'Item' }), item, name);
    }
    assert.equal(canonicalItemForTransaction({ name: 'ERS Flexiload', type: 'ERS' }), 'ERS');
    // trackAs+cat fallback for a renamed catalog item.
    assert.equal(
        canonicalItemForTransaction({ name: 'Renamed', trackAs: 'eSIM Prepaid', cat: 'paid-rep' }),
        'eSIM Kit'
    );
    assert.equal(
        canonicalItemForTransaction({ name: 'Renamed', trackAs: 'eSIM Prepaid', cat: 'foc' }),
        'FOC eSIM'
    );
});

// ---------- 30 Dec aggregate day ----------

test('matching: 30 Dec aggregates reconcile with zero differences', () => {
    // AgentWise side, distributed across agents; totals are the 30 Dec
    // aggregates. Amounts are fixture amounts matching the app entries.
    const agentWiseSummary = {
        anjam: { // Shovon in Amolnama
            'Regular Kit': bucket(10, 3000),
            'FOC Regular': bucket(5, 0),
            Djuice: bucket(2, 800),
            ERS: bucket(10, 1000),
            Deactivation: bucket(40, 0),
            'Ownership Transfer FOC': bucket(30, 0)
        },
        rakiba: {
            'Regular Kit': bucket(10, 3000),
            'FOC Regular': bucket(5, 0),
            Djuice: bucket(2, 800),
            ERS: bucket(12, 1029),
            Deactivation: bucket(40, 0),
            'Ownership Transfer FOC': bucket(29, 0),
            'SIM Verification': bucket(5, 0)
        },
        sumon: {
            'Regular Kit': bucket(16, 4800),
            'FOC Regular': bucket(7, 0),
            Deactivation: bucket(36, 0),
            'Ownership Transfer FOC': bucket(20, 0),
            'Prepaid Balance Refund': bucket(-1, -30.27)
        }
    };
    // Totals: Regular Kit 36 paid + FOC Regular 17 = Normal Kit 53,
    // Djuice 4, ERS 2029, Deactivation 116, OT FOC 79, refund -30.27.

    const transactions = [
        tx('Shovon', 'Regular Replacement', 10, 3000),
        tx('Shovon', 'FOC Regular', 5, 0),
        tx('Shovon', 'Djuice', 2, 800),
        tx('Shovon', 'ERS Flexiload', 1, 1000, { type: 'ERS' }),
        tx('Rakiba', 'Regular Replacement', 10, 3000),
        tx('Rakiba', 'FOC Regular', 5, 0),
        tx('Rakiba', 'Djuice', 2, 800),
        tx('Rakiba', 'ERS Flexiload', 1, 600, { type: 'ERS' }),
        tx('Rakiba', 'ERS Flexiload', 1, 429, { type: 'ERS' }),
        tx('Sumon', 'Regular Replacement', 16, 4800),
        tx('Sumon', 'FOC Regular', 7, 0)
    ];

    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });

    assert.equal(result.totals.differenceCount, 0);
    assert.deepEqual(result.differences, []);
    // anjam rows are attributed to Shovon, slug preserved.
    const shovonKit = findRow(result, 'Shovon', 'Regular Kit');
    assert.equal(shovonKit.slug, 'anjam');
    assert.equal(shovonKit.status, 'matched');
    // ERS matches on amount even though entry counts differ (10 vs 1, 12 vs 2).
    assert.equal(findRow(result, 'Shovon', 'ERS').status, 'matched');
    assert.equal(findRow(result, 'Rakiba', 'ERS').appAmount, 1029);
    // Deactivation is report-only, never missing-entry.
    assert.equal(result.reportOnly.reduce((s, r) => s + r.reportQty, 0), 116);
    assert.ok(result.reportOnly.every(r => r.status === 'report-only'));
    // OT FOC 79, SIM Verification 5 and the refund are excluded-info only.
    const excludedQty = Object.fromEntries(result.excluded.map(r => [r.item, (r.reportQty)]));
    assert.equal(result.excluded.filter(r => r.item === 'Ownership Transfer FOC')
        .reduce((s, r) => s + r.reportQty, 0), 79);
    assert.equal(excludedQty['SIM Verification'], 5);
    assert.equal(excludedQty['Prepaid Balance Refund'], -1);
    // Totals proof.
    assert.equal(result.totals.reportGross, 3000 + 800 + 1000 + 3000 + 800 + 1029 + 4800 - 30.27);
    assert.equal(result.totals.appSalesAmount, 3000 + 800 + 1000 + 3000 + 800 + 1029 + 4800);
    assert.equal(result.totals.reportComparableAmount, result.totals.appComparableAmount);
    assert.equal(result.totals.matchedCount, 10);
});

// ---------- difference types ----------

test('matching: missing, extra, qty-diff, amount-diff with known-delta note', () => {
    const agentWiseSummary = {
        rakiba: {
            Skitto: bucket(2, 800),            // no app entry -> missing-entry
            'Regular Kit': bucket(2, 600),     // app qty 1 -> qty-diff
            'eSIM Kit': bucket(1, 249)         // qty equal, amount differs -> amount-diff
        }
    };
    const transactions = [
        tx('Rakiba', 'Prime', 1, 400),                       // no report row -> extra-entry
        tx('Rakiba', 'Regular Replacement', 1, 400),
        tx('Rakiba', 'eSIM Replacement', 1, 349)
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });

    assert.equal(findRow(result, 'Rakiba', 'Skitto').status, 'missing-entry');
    assert.equal(findRow(result, 'Rakiba', 'Prime').status, 'extra-entry');
    const qtyDiff = findRow(result, 'Rakiba', 'Regular Kit');
    assert.equal(qtyDiff.status, 'qty-diff');
    assert.equal(qtyDiff.qtyDelta, -1);
    const amountDiff = findRow(result, 'Rakiba', 'eSIM Kit');
    assert.equal(amountDiff.status, 'amount-diff');
    assert.equal(amountDiff.amountDelta, 100);
    assert.match(amountDiff.note, /Known price difference/);
    assert.equal(result.totals.differenceCount, 4);
    assert.equal(result.totals.matchedCount, 0);
});

test('matching: amount tolerance 0.01, qty is primary', () => {
    const agentWiseSummary = { asha: { Prime: bucket(1, 400), Djuice: bucket(1, 400) } };
    const transactions = [
        tx('Asha', 'Prime', 1, 400.01),   // within tolerance -> matched
        tx('Asha', 'Djuice', 1, 400.02)   // beyond tolerance -> amount-diff
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    assert.equal(findRow(result, 'Asha', 'Prime').status, 'matched');
    assert.equal(findRow(result, 'Asha', 'Djuice').status, 'amount-diff');
});

test('matching: Pair SIM counts 2x toward No. 1 Plan', () => {
    const agentWiseSummary = { anjam: { 'No. 1 Plan': bucket(3, 1491) } };
    const transactions = [
        tx('Shovon', 'No. 1 Plan', 1, 497),
        tx('Shovon', 'Pair SIM', 1, 994)
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    const row = findRow(result, 'Shovon', 'No. 1 Plan');
    assert.equal(row.appQty, 3, '1 plain + 2 x 1 Pair SIM');
    assert.equal(row.pairSimQty, 1);
    assert.equal(row.status, 'matched');
    assert.match(row.note, /Pair SIM 2:1/);
    assert.equal(result.rows.filter(r => r.item === 'Pair SIM').length, 0);
    // Canonicalization doubles qty at the source too.
    assert.equal(canonicalizeTransaction(tx('Shovon', 'Pair SIM', 2, 1988)).qty, 4);
});

test('matching: MySIM is app-only, never extra-entry', () => {
    const result = matchDay({
        agentWiseSummary: {},
        transactions: [tx('Wahid', 'MySIM', 2, 0), tx('Wahid', 'My SIM', 1, 0)],
        dateStr: DATE
    });
    assert.equal(result.totals.differenceCount, 0);
    assert.equal(result.appOnly.length, 1);
    assert.equal(result.appOnly[0].item, 'My SIM');
    assert.equal(result.appOnly[0].appQty, 3);
    assert.equal(result.appOnly[0].slug, 'wahid');
});

test('matching: unmapped AgentWise slug is a difference, excluded items are not', () => {
    const agentWiseSummary = {
        unknownx: {
            Prime: bucket(1, 400),
            'Ownership Transfer FOC': bucket(9, 0)
        }
    };
    const result = matchDay({ agentWiseSummary, transactions: [], dateStr: DATE });
    const prime = findRow(result, 'unknownx', 'Prime');
    assert.equal(prime.status, 'unmapped-agent');
    assert.equal(prime.slug, 'unknownx');
    assert.equal(findRow(result, 'unknownx', 'Ownership Transfer FOC').status, 'excluded-info');
    assert.equal(result.totals.differenceCount, 1);
});

test('matching: deleted, transfers and adjustments are excluded but counted', () => {
    const agentWiseSummary = { rafi: { Prime: bucket(1, 400) } };
    const transactions = [
        tx('Rafi', 'Prime', 1, 400),
        tx('Rafi', 'Prime', 1, 400, { isDeleted: true }),
        tx('Rafi', 'Prime', 5, 0, { type: 'transfer_out' }),
        tx('Rafi', 'Manager Drop', 1, 5000, { type: 'adjustment' }),
        tx('Rafi', 'Prime', 1, 400, { dateStr: '29/12/2026' })
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    assert.equal(findRow(result, 'Rafi', 'Prime').status, 'matched');
    assert.equal(result.deletedCount, 1);
    assert.equal(result.transferCount, 1);
    assert.equal(result.adjustmentCount, 1);
    assert.equal(result.otherDateCount, 1);
    assert.equal(result.totals.deletedCount, 1);
    assert.equal(result.totals.appSalesAmount, 400);
});

test('matching: Govt. FOC, Death TOF, FOC eSIM and services match their buckets', () => {
    const agentWiseSummary = {
        wahid: {
            'FOC Govt. Regular': bucket(1, 0),
            'Death ToF': bucket(2, 690),
            'FOC eSIM': bucket(3, 0),
            'Ownership Transfer': bucket(4, 460),
            MNP: bucket(1, 457.5),
            'Itemized Bill': bucket(1, 230),
            'Recycle SIM Re-issue': bucket(1, 115),
            'Skitto Kit': bucket(2, 800),
            'eSIM Skitto Kit': bucket(1, 349)
        }
    };
    const transactions = [
        tx('Wahid', 'Govt. FOC', 1, 0),
        tx('Wahid', 'Death TOF', 2, 690),
        tx('Wahid', 'FOC eSIM', 3, 0),
        tx('Wahid', 'Ownership Transfer', 4, 460),
        tx('Wahid', 'MNP', 1, 457.5),
        tx('Wahid', 'Itemized Bill', 1, 230),
        tx('Wahid', 'Recycle SIM Reissue', 1, 115),
        tx('Wahid', 'Skitto Replacement', 2, 800),
        tx('Wahid', 'Skitto eSIM Replacement', 1, 349)
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    assert.equal(result.totals.differenceCount, 0);
    assert.equal(result.totals.matchedCount, 9);
});

test('matching: ERS amount difference is amount-diff, missing ERS is missing-entry', () => {
    const agentWiseSummary = {
        sumon: { ERS: bucket(5, 2029) },
        asha: { ERS: bucket(3, 900) }
    };
    const transactions = [tx('Sumon', 'ERS Flexiload', 1, 2000, { type: 'ERS' })];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    assert.equal(findRow(result, 'Sumon', 'ERS').status, 'amount-diff');
    assert.equal(findRow(result, 'Sumon', 'ERS').amountDelta, -29);
    assert.equal(findRow(result, 'Asha', 'ERS').status, 'missing-entry');
});

test('matching: GP Shield counts as ৳51 Powerload ERS, no double count', () => {
    // Report: other ERS 500 + 2 x 51 Powerload (GP Shield) = 602.
    const agentWiseSummary = { sumon: { ERS: bucket(4, 602) } };
    const transactions = [
        tx('Sumon', 'ERS Flexiload', 1, 500, { type: 'ERS' }),
        tx('Sumon', 'GP Shield', 2, 102)
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    const row = findRow(result, 'Sumon', 'ERS');
    assert.equal(row.status, 'matched');
    assert.equal(row.appAmount, 602);
    assert.equal(row.gpShieldQty, 2);
    assert.match(row.note, /GP Shield ×2 counted as ৳51 Powerload/);
    assert.equal(result.rows.filter(r => /shield/i.test(r.item)).length, 0);
    assert.equal(result.totals.differenceCount, 0);
    // Blank amount fills qty x 51; different entered price stays visible.
    assert.equal(canonicalizeTransaction(tx('Sumon', 'GP Shield', 3, 0)).amount, 153);
    assert.equal(canonicalizeTransaction(tx('Sumon', 'GP Shield', 1, 60)).amount, 60);
    assert.equal(canonicalItemForTransaction({ name: 'GP Shield' }), 'ERS');
});

test('matching: Wahid 30/12 legacy GP Shield pairs dedupe to exact 398', () => {
    // Screenshot evidence: ERS 51+228+34+34+51 = 398 = report 398, plus
    // 2 x GP Shield 0. Pair dedupe must match exact, not +102.
    const agentWiseSummary = { wahid: { ERS: bucket(5, 398) } };
    const transactions = [
        tx('Wahid', 'ERS Flexiload', 1, 51, { type: 'ERS' }),
        tx('Wahid', 'ERS Flexiload', 1, 228, { type: 'ERS' }),
        tx('Wahid', 'ERS Flexiload', 1, 34, { type: 'ERS' }),
        tx('Wahid', 'GP Shield', 1, 0),
        tx('Wahid', 'ERS Flexiload', 1, 34, { type: 'ERS' }),
        tx('Wahid', 'ERS Flexiload', 1, 51, { type: 'ERS' }),
        tx('Wahid', 'GP Shield', 1, 0)
    ];
    const result = matchDay({ agentWiseSummary, transactions, dateStr: DATE });
    const row = findRow(result, 'Wahid', 'ERS');
    assert.equal(row.status, 'matched');
    assert.equal(row.appAmount, 398);
    assert.equal(row.appQty, 5);
    assert.equal(row.gpShieldQty, 2);
    assert.equal(row.gpShieldPairedQty, 2);
    assert.match(row.note, /Legacy pair: 2 GP Shield/);
    assert.equal(result.totals.differenceCount, 0);
    assert.equal(result.totals.appSalesAmount, 398);
});

test('matching: GP Shield pair excess counts normally on either side', () => {
    // Excess shield (new flow, no separate ERS): counts 51.
    const shieldOnly = matchDay({
        agentWiseSummary: { wahid: { ERS: bucket(2, 102) } },
        transactions: [tx('Wahid', 'GP Shield', 2, 102)],
        dateStr: DATE
    });
    assert.equal(findRow(shieldOnly, 'Wahid', 'ERS').status, 'matched');
    assert.equal(findRow(shieldOnly, 'Wahid', 'ERS').gpShieldPairedQty, 0);
    // Excess separate 51 ERS beyond shields: counts normally.
    const excessErs = matchDay({
        agentWiseSummary: { wahid: { ERS: bucket(3, 153) } },
        transactions: [
            tx('Wahid', 'GP Shield', 1, 0),
            tx('Wahid', 'ERS Flexiload', 1, 51, { type: 'ERS' }),
            tx('Wahid', 'ERS Flexiload', 1, 51, { type: 'ERS' }),
            tx('Wahid', 'ERS Flexiload', 1, 51, { type: 'ERS' })
        ],
        dateStr: DATE
    });
    const row = findRow(excessErs, 'Wahid', 'ERS');
    assert.equal(row.appAmount, 153);
    assert.equal(row.gpShieldPairedQty, 1);
    assert.equal(row.status, 'matched');
});

test('matching: Asha 31/12 Skitto 3 report 804 = SIM 12 + Bundle 792, 1 bundle missing', () => {
    // Real Dec 31 aggregates: 3x GP PREPAID 2 @4 + 2x Skitto_Bundle @396.
    // Sales Automator shows the same 804 (bundle qty suppressed, amount
    // kept); app entry is 3 x 400. Row stays amount-diff with breakdown.
    const csv = [
        'TRANSACTION_DATE,EMP_ID,ITEM_DESCRIPTION,QUANTITY,UNIT_PRICE,DISCOUNT,GROSS_AMOUNT,FOC_REASON,ITEM_CATEGORY_CODE,PRODUCT_GROUP,TRANSACTION_TYPE,MSISDN_IMEI',
        '31/12/2026,gpcf7329.asha,GP PREPAID 2,1,4,0,4,,NewSimSale,TINTIN,,r1',
        '31/12/2026,gpcf7329.asha,GP PREPAID 2,1,4,0,4,,NewSimSale,TINTIN,,r2',
        '31/12/2026,gpcf7329.asha,GP PREPAID 2,1,4,0,4,,NewSimSale,TINTIN,,r3',
        '31/12/2026,gpcf7329.asha,Skitto_Bundle,1,396,0,396,,NewSimSale,Bundle item,,r1',
        '31/12/2026,gpcf7329.asha,Skitto_Bundle,1,396,0,396,,NewSimSale,Bundle item,,r2'
    ].join('\n');
    const rows = parseCSV(csv);
    const header = findHeaderAndIndices(rows);
    const { globalSummary } = aggregateFiles([
        { records: rows.slice(header.dataStartIndex), indices: header.indices }
    ]);
    assert.equal(globalSummary.asha.Skitto.qty, 3);
    assert.equal(globalSummary.asha.Skitto.amount, 804);
    assert.equal(globalSummary.asha.Skitto.bundleQty, 2);
    assert.equal(globalSummary.asha.Skitto.bundleAmount, 792);

    const result = matchDay({
        agentWiseSummary: globalSummary,
        transactions: [tx('Asha', 'Skitto', 3, 1200, { dateStr: '31/12/2026' })],
        dateStr: '31/12/2026'
    });
    const row = findRow(result, 'Asha', 'Skitto');
    assert.equal(row.status, 'amount-diff');
    assert.equal(row.bundleMissing, 1);
    assert.equal(row.amountDelta, 396);
    assert.match(row.note, /Report ৳804 = SIM ৳12 \+ Bundle ৳792 \(2\/3 bundle\)/);
    assert.match(row.note, /Accept if ৳1,200 cash taken; Modify if ৳804/);
});

test('matching: full bundle pair matches, no bundle-missing note', () => {
    const result = matchDay({
        agentWiseSummary: { rakiba: { Skitto: { ...bucket(1, 400), bundleQty: 1, bundleAmount: 396 } } },
        transactions: [tx('Rakiba', 'Skitto', 1, 400)],
        dateStr: DATE
    });
    const row = findRow(result, 'Rakiba', 'Skitto');
    assert.equal(row.status, 'matched');
    assert.equal(row.bundleMissing, 0);
    assert.doesNotMatch(row.note, /bundle missing/);
});
