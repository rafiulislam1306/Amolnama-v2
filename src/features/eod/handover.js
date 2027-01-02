// EOD cash handover — pure logic (Eric, 2026-12-31).
// No auto amount: agent declares actual Cash+MFS given; manager
// approves or enters received amount with reason; final physical
// count gates the Sheet rows. See Perfect-Sheet-Script-Design.md.
import { MANAGER_ROLES, isManagerRole, normalizeRole } from '../../utils/roles.js';
export const HANDOVER_MANAGER_ROLES = MANAGER_ROLES;
export const canApproveHandover = isManagerRole;

const clean = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');
const num = (v, f = 0) => { const n = Number(v); return Number.isFinite(n) ? n : f; };
export const round2 = (v) => Math.round(num(v) * 100) / 100;

function amountCheck(value, label, errors) {
    const n = value === '' || value == null ? NaN : num(value, NaN);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
        errors.push(`${label} must be 0 or more.`);
        return 0;
    }
    return round2(n);
}

// One person can appear under two agentIds in a day (own sales vs
// transfer/desk-stamped rows). Identity = normalized nickname when
// known, else uid. Display/expected merge by identity; underlying
// records stay per-uid and untouched.
export const identityKey = (name, uid) => {
    const n = clean(name).toLowerCase().replace(/[^a-z0-9\u0980-\u09FF]+/g, ' ').trim();
    return n && !['agent','user','unknown','staff'].includes(n) && n !== clean(uid).toLowerCase()
        ? `name:${n}` : `uid:${clean(uid)}`;
};

// App cash/MFS per agent from day transactions. Handover adjustments
// are excluded so declaring never changes the expected figure.
// Cash Drop and Receive Cash DO count: a drop already left the
// drawer (expected remaining cash falls) and received cash is in
// the drawer (expected rises). Only the handover itself is out.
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
        const agentName = clean(tx.agentName);
        const key = identityKey(agentName, uid);
        const row = map.get(key) || {
            uid, uids: [], name: agentName || 'Agent',
            expectedCash: 0, expectedMfs: 0
        };
        if (!row.uids.includes(uid)) row.uids.push(uid);
        if (row.name === 'Agent' && agentName) row.name = agentName;
        row.expectedCash = round2(row.expectedCash + num(
            tx.cashAmt !== null && tx.cashAmt !== undefined ? tx.cashAmt
                : clean(tx.payment) === 'Cash' ? tx.amount : 0));
        row.expectedMfs = round2(row.expectedMfs + num(
            tx.mfsAmt !== null && tx.mfsAmt !== undefined ? tx.mfsAmt
                : clean(tx.payment) === 'MFS' ? tx.amount : 0));
        map.set(key, row);
    }
    return map;
}

// Roster: every approved agent shows once, even with zero day
// activity (Sumon missing bug: list was transactions-only, so an
// agent with no sale that day never appeared). Manager/Owner are
// approvers, not roster rows, unless they had day activity (then
// they are already in expected). Expected rows win (app cash);
// roster-only rows start at 0. Duplicate accounts merge by identity.
const normRole = normalizeRole;
// Normalized slugs only (normRole maps label variants first).
// admin/super_admin are NOT approver-only: Rafi holds cash too.
const APPROVER_ONLY_ROLES = ['manager', 'owner', 'center_manager'];
const isApprovedUser = (u) =>
    u?.approved !== false && u?.approved !== 'false'
    && u?.disabled !== true && u?.disabled !== 'true';

export function handoverRoster(users = [], expectedRows = []) {
    const rows = (expectedRows || []).map(r => ({ ...r, uids: [...(r.uids || [r.uid])] }));
    const seen = new Set(rows.map(r => identityKey(r.name, r.uid)));
    // Group duplicate accounts by identity BEFORE filtering: Sumon
    // vanished live because filtering per-account can drop every copy
    // (e.g. one duplicate pending, the other carrying a manager-role
    // label). A person is on the roster when ANY copy is approved and
    // not disabled, and not every copy is an approver-only role.
    const groups = new Map();
    for (const u of users || []) {
        const uid = clean(u?.uid || u?.id);
        if (!uid) continue;
        const name = clean(u.nickname) || clean(u.displayName)
            || clean(u.name) || clean(u.fullName);
        const key = identityKey(name, uid);
        const g = groups.get(key) || { name, members: [] };
        if (!g.name && name) g.name = name;
        g.members.push({ ...u, uid, role: normRole(u.role) });
        groups.set(key, g);
    }
    for (const [key, g] of groups) {
        const approved = g.members.filter(isApprovedUser);
        if (!approved.length) continue;
        if (approved.every(m => APPROVER_ONLY_ROLES.includes(m.role))
            && g.members.every(m => APPROVER_ONLY_ROLES.includes(m.role)
                || !isApprovedUser(m) && APPROVER_ONLY_ROLES.includes(m.role))) {
            // Pure approver (Razu/Rana): no roster row unless day
            // activity already put them in expectedRows. But if a
            // duplicate copy carries an agent role, the person holds
            // cash too — include them once (Sumon case).
            if (!g.members.some(m => !APPROVER_ONLY_ROLES.includes(m.role))) continue;
        }
        const uids = g.members.map(m => m.uid);
        if (seen.has(key)) continue;
        const primary = approved.find(m => !APPROVER_ONLY_ROLES.includes(m.role))
            || approved[0];
        // Live diag 31/12: roster 8 loaded, rows 5, Sumon missing.
        // His uid already sat in an expected row under another
        // agentName (desk-stamped tx), and the old seenUids skip
        // dropped the roster person entirely. Identity name wins:
        // a generic expected row for the same uid is renamed to the
        // roster person (expected cash stays with that row); a
        // differently-named expected row keeps its app cash and the
        // roster person still shows once, expected 0, primary uid
        // = own account uid.
        const generic = rows.find(r => uids.some(uid => r.uids.includes(uid))
            && identityKey(r.name, r.uid).startsWith('uid:'));
        seen.add(key);
        if (generic) {
            generic.name = g.name || generic.name;
            generic.uid = primary.uid;
            for (const uid of uids) if (!generic.uids.includes(uid)) generic.uids.push(uid);
            continue;
        }
        rows.push({ uid: primary.uid, uids, name: g.name || 'Agent',
            expectedCash: 0, expectedMfs: 0 });
    }
    return rows;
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
        errors.push('Nothing to approve.');
    }
    const receivedCash = amountCheck(
        input.receivedCash ?? record?.declaredCash, 'Received cash', errors);
    const receivedMfs = amountCheck(
        input.receivedMfs ?? record?.declaredMfs, 'Received MFS', errors);
    const corrected = record && (receivedCash !== round2(record.declaredCash)
        || receivedMfs !== round2(record.declaredMfs));
    const reason = clean(input.reason).slice(0, 120);
    if (corrected && reason.length < 3) {
        errors.push('Reason required — amount differs.');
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
        errors.push('Reason required — final count differs.');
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
    // Merge duplicate identities (same nickname, two uids) into one
    // row: expected/declared/received sum across underlying records.
    const groups = new Map();
    const group = (name, uid) => {
        // Identity name is primary, uid secondary: the same uid can
        // sit in an expected row under another agentName (desk stamp)
        // while the roster person (Sumon) is a separate row. Join by
        // uid only when names agree or one side is generic/unnamed —
        // never rename another person's row or swallow Sumon.
        const key = identityKey(name, uid);
        const named = !key.startsWith('uid:');
        const existing = [...groups.values()].find(g =>
            g.uids.includes(clean(uid))
            && (!named || identityKey(g.name, g.uids[0]) === key
                || identityKey(g.name, g.uids[0]).startsWith('uid:')));
        if (existing) {
            const n = clean(name);
            if (named && identityKey(existing.name, existing.uids[0]).startsWith('uid:')) {
                existing.name = n;
            }
            return existing;
        }
        if (!groups.has(key)) {
            groups.set(key, {
                uid: clean(uid), uids: [], name: 'Agent', records: [],
                expectedCash: 0, expectedMfs: 0, hasExpected: false
            });
        }
        const g = groups.get(key);
        if (clean(uid) && !g.uids.includes(clean(uid))) g.uids.push(clean(uid));
        const n = clean(name);
        if (n && n !== clean(uid) && n.toLowerCase() !== 'agent') g.name = n;
        return g;
    };
    for (const a of agentUids || []) {
        if (a && typeof a === 'object') {
            for (const uid of (a.uids?.length ? a.uids : [a.uid])) {
                const g = group(a.name, uid);
                if (!g.hasExpected) {
                    g.expectedCash = round2(a.expectedCash);
                    g.expectedMfs = round2(a.expectedMfs);
                    g.hasExpected = true;
                }
            }
        } else if (clean(a)) group('', a);
    }
    for (const r of records || []) {
        if (!clean(r?.uid)) continue;
        group(r.name, r.uid).records.push(r);
    }
    // Post-merge: a uid-only group renamed by its record (e.g.
    // unnamed transactions + record name "Shovon") can duplicate a
    // named group for the same person. Merge same-name groups:
    // uids/records combine, expected sums, one row per identity.
    const merged = new Map();
    for (const g of groups.values()) {
        const key = identityKey(g.name, g.uids[0]);
        const m = merged.get(key);
        if (!m) { merged.set(key, g); continue; }
        for (const uid of g.uids) if (!m.uids.includes(uid)) m.uids.push(uid);
        m.records.push(...g.records);
        if (g.hasExpected) {
            m.expectedCash = round2(m.expectedCash + g.expectedCash);
            m.expectedMfs = round2(m.expectedMfs + g.expectedMfs);
            m.hasExpected = true;
        }
    }
    const expected = [...merged.values()];
    const rows = expected.map(g => {
        const recs = g.records;
        const sum = (f) => round2(recs.reduce((s, r) => s + num(r[f]), 0));
        const allDone = g.uids.every(uid => recs.some(r =>
            clean(r.uid) === uid && ['approved', 'corrected'].includes(r.status)));
        const status = allDone
            ? (recs.some(r => r.status === 'corrected') ? 'corrected' : 'approved')
            : recs.some(r => r.status === 'declared') ? 'declared' : 'pending';
        const expectedCash = g.hasExpected ? g.expectedCash : sum('expectedCash');
        const expectedMfs = g.hasExpected ? g.expectedMfs : sum('expectedMfs');
        const declaredCash = recs.length ? sum('declaredCash') : null;
        const declaredMfs = recs.length ? sum('declaredMfs') : null;
        return {
            uid: g.uids[0], uids: g.uids, name: g.name, status,
            pendingUids: g.uids.filter(uid => !recs.some(r =>
                clean(r.uid) === uid && r.status !== 'pending')),
            expectedCash, expectedMfs, declaredCash, declaredMfs,
            receivedCash: recs.some(r => r.receivedCash != null)
                ? sum('receivedCash') : null,
            receivedMfs: recs.some(r => r.receivedMfs != null)
                ? sum('receivedMfs') : null,
            varianceCash: declaredCash === null ? null
                : round2(declaredCash - expectedCash),
            varianceMfs: declaredMfs === null ? null
                : round2(declaredMfs - expectedMfs)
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
            : expected.length === 0 ? 'No handover yet.'
            : pending.length ? `Waiting: ${[...new Map(pending.map(r =>
                [clean(r.name).toLowerCase(), r.name])).values()].join(', ')}`
            : 'Final count missing.'
    };
}
