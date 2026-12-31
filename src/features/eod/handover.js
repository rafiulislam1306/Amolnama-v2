// EOD cash handover — pure logic (Eric, 2026-12-31).
// No auto amount: agent declares actual Cash+MFS given; manager
// approves or enters received amount with reason; final physical
// count gates the Sheet rows. See Perfect-Sheet-Script-Design.md.
export const HANDOVER_MANAGER_ROLES = ['admin', 'manager', 'owner', 'center_manager'];
export const canApproveHandover = (role) =>
    HANDOVER_MANAGER_ROLES.includes(String(role || '').toLowerCase());

const clean = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const num = (v, f = 0) => { const n = Number(v); return Number.isFinite(n) ? n : f; };
export const round2 = (v) => Math.round(num(v) * 100) / 100;

function amountCheck(value, label, errors) {
    const n = num(value, NaN);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
        errors.push(`${label} must be 0 or more.`);
        return 0;
    }
    return round2(n);
}

// App cash/MFS per agent from day transactions. Handover adjustments
// are excluded so declaring never changes the expected figure.
export function expectedByAgent(transactions, dateStr) {
    const map = new Map();
    for (const tx of transactions || []) {
        if (!tx || tx.isDeleted === true) continue;
        if (dateStr && tx.dateStr && tx.dateStr !== dateStr) continue;
        const uid = clean(tx.agentId);
        if (!uid) continue;
        const name = clean(tx.name).toLowerCase();
        if (['cash handover', 'mfs handover', 'manager drop', 'closing',
            'system auto-handover'].includes(name)) continue;
        const row = map.get(uid) || {
            uid, name: clean(tx.agentName) || 'Agent', expectedCash: 0, expectedMfs: 0
        };
        row.expectedCash = round2(row.expectedCash + num(
            tx.cashAmt !== null && tx.cashAmt !== undefined ? tx.cashAmt
                : clean(tx.payment) === 'Cash' ? tx.amount : 0));
        row.expectedMfs = round2(row.expectedMfs + num(
            tx.mfsAmt !== null && tx.mfsAmt !== undefined ? tx.mfsAmt
                : clean(tx.payment) === 'MFS' ? tx.amount : 0));
        map.set(uid, row);
    }
    return map;
}

export function validateDeclare(input = {}) {
    const errors = [];
    const declaredCash = amountCheck(input.declaredCash, 'Cash', errors);
    const declaredMfs = amountCheck(input.declaredMfs, 'MFS', errors);
    return { ok: !errors.length, errors, value: { declaredCash, declaredMfs } };
}

export function validateApprove(record, input = {}) {
    const errors = [];
    if (!record || record.status !== 'declared') {
        errors.push('Nothing to approve for this agent.');
    }
    const receivedCash = amountCheck(
        input.receivedCash ?? record?.declaredCash, 'Received cash', errors);
    const receivedMfs = amountCheck(
        input.receivedMfs ?? record?.declaredMfs, 'Received MFS', errors);
    const corrected = record && (receivedCash !== round2(record.declaredCash)
        || receivedMfs !== round2(record.declaredMfs));
    const reason = clean(input.reason).slice(0, 120);
    if (corrected && reason.length < 3) {
        errors.push('Reason is required when the received amount differs.');
    }
    return {
        ok: !errors.length, errors,
        value: { receivedCash, receivedMfs, reason, corrected: Boolean(corrected) }
    };
}

export function validateFinalCount(summary, input = {}) {
    const errors = [];
    const finalCashCount = amountCheck(input.finalCashCount, 'Final cash count', errors);
    const finalMfsCount = input.finalMfsCount === '' || input.finalMfsCount == null
        ? null : amountCheck(input.finalMfsCount, 'Final MFS count', errors);
    const reason = clean(input.reason).slice(0, 120);
    const cashDiff = round2(finalCashCount - num(summary?.approvedCash));
    const mfsDiff = finalMfsCount === null ? 0
        : round2(finalMfsCount - num(summary?.approvedMfs));
    if ((cashDiff !== 0 || mfsDiff !== 0) && reason.length < 3) {
        errors.push('Reason is required when the final count differs.');
    }
    return {
        ok: !errors.length, errors,
        value: { finalCashCount, finalMfsCount, reason, cashDiff, mfsDiff }
    };
}

// records: agent handover docs; agentUids: every agent expected that
// day (from transactions + existing records). Ready only when all
// expected agents are approved/corrected and final count exists.
export function handoverSummary(records = [], agentUids = [], finalCount = null) {
    const byUid = new Map((records || []).map(r => [clean(r.uid), r]));
    // agentUids may be uid strings or expected rows {uid,name,...};
    // names come from records/expected, never the raw UID.
    const expectedNames = new Map();
    const uidList = (agentUids || []).map(a => {
        if (a && typeof a === 'object') {
            if (clean(a.name) && clean(a.name) !== clean(a.uid)) {
                expectedNames.set(clean(a.uid), clean(a.name));
            }
            return clean(a.uid);
        }
        return clean(a);
    });
    const expected = [...new Set([...uidList, ...byUid.keys()].filter(Boolean))];
    const rows = expected.map(uid => {
        const r = byUid.get(uid) || null;
        const recName = clean(r?.name) !== uid ? clean(r?.name) : '';
        return {
            uid, name: recName || expectedNames.get(uid) || 'Agent',
            status: r?.status || 'pending',
            expectedCash: round2(r?.expectedCash), expectedMfs: round2(r?.expectedMfs),
            declaredCash: r ? round2(r.declaredCash) : null,
            declaredMfs: r ? round2(r.declaredMfs) : null,
            receivedCash: r && r.receivedCash != null ? round2(r.receivedCash) : null,
            receivedMfs: r && r.receivedMfs != null ? round2(r.receivedMfs) : null,
            varianceCash: r ? round2(r.declaredCash - num(r.expectedCash)) : null,
            varianceMfs: r ? round2(r.declaredMfs - num(r.expectedMfs)) : null
        };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const approved = rows.filter(r => ['approved', 'corrected'].includes(r.status));
    const approvedCash = round2(approved.reduce((s, r) => s + num(r.receivedCash), 0));
    const approvedMfs = round2(approved.reduce((s, r) => s + num(r.receivedMfs), 0));
    const pending = rows.filter(r => !['approved', 'corrected'].includes(r.status));
    const hasFinal = finalCount && finalCount.finalCashCount != null;
    const ready = expected.length > 0 && pending.length === 0 && Boolean(hasFinal);
    return {
        rows, pending, approvedCash, approvedMfs, ready,
        finalCashCount: hasFinal ? round2(finalCount.finalCashCount) : null,
        finalMfsCount: hasFinal && finalCount.finalMfsCount != null
            ? round2(finalCount.finalMfsCount) : null,
        sheetHandovers: ready ? [
            ...(round2(finalCount.finalCashCount) > 0
                ? [{ name: 'Cash Handover', amount: round2(finalCount.finalCashCount), source: 'Count' }] : []),
            ...((finalCount.finalMfsCount != null
                ? round2(finalCount.finalMfsCount) : approvedMfs) > 0
                ? [{ name: 'MFS Handover', amount: finalCount.finalMfsCount != null
                    ? round2(finalCount.finalMfsCount) : approvedMfs, source: 'Count' }] : [])
        ] : [],
        detail: ready ? ''
            : expected.length === 0 ? 'No agent handover yet.'
            : pending.length ? `Waiting: ${pending.map(r => r.name).join(', ')}`
            : 'Final cash count is missing.'
    };
}
