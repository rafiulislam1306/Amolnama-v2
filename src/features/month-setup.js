// src/features/month-setup.js
// Pure Month Setup logic: month sheet creation state machine.
// Normal path creates next month. Recovery path: if the current
// month sheet is missing (probe says so) and the endpoint still
// points at the previous month, create the current month from it
// (e.g. Jan 2027 from Dec 2026 on 2 Jan) — never skip to February.
// No DOM, no Firestore, no network. Execution lives in
// ./month-setup-store.js (lazy-loaded only when the card is opened);
// the card itself is ./month-setup-ui.js.
//
// Eric decision: Admin / Manager / Owner create the next month sheet
// in the app. Hard gate: the current month's last day must be Final
// Submitted, locked and Sheet-verified before Create is enabled —
// opening balances are only final then. Activation is a separate,
// later step: only a Verified sheet can become Active, and only
// after the new workbook endpoint + secret are saved in Settings
// (guided in the card; secret values are never shown or stored here).
// Rollback returns activation to the previous month; it never
// deletes a workbook (the script already trashes a partial copy when
// verification fails during creation).
import { isAdminRole, isManagerRole, normalizeRole } from '../utils/roles.js';

export const MONTH_STATUS_LABELS = {
    'not-ready': 'Not ready',
    ready: 'Ready',
    creating: 'Creating',
    created: 'Created',
    verified: 'Verified',
    active: 'Active',
    'rolled-back': 'Rolled back',
    failed: 'Failed'
};
export const MONTH_STATUSES = Object.keys(MONTH_STATUS_LABELS);
export const monthStatusLabel = (status) =>
    MONTH_STATUS_LABELS[status] || 'Not ready';

// Admin / Manager / Owner, normalized (incl. super_admin,
// center_manager and label variants like 'Super Admin').
export const canManageMonthSetup = isManagerRole;

// Optional sheet sharing is Admin-only (Eric decision, 2027-01-02).
// Create/activate never share automatically. After a sheet exists,
// Admin may share it from the app: shop Owner = Editor, Manager =
// Viewer. Recipients are fixed here and again in the central script;
// the app sends only the recipient key, never an arbitrary email.
export const canShareMonthSetup = isAdminRole;
export const MONTH_SHARE_RECIPIENTS = [
    {
        key: 'owner', label: 'Owner', permission: 'editor',
        permissionLabel: 'Editor', email: 'Grambanglarsp477@gmail.com'
    },
    {
        key: 'manager', label: 'Manager', permission: 'viewer',
        permissionLabel: 'Viewer', email: 'rajumdnurunnobi@gmail.com'
    }
];
export const monthShareRecipient = (key) =>
    MONTH_SHARE_RECIPIENTS.find(r => r.key === key) || null;

// Script handshake: the app must prove which deployed Apps Script
// version the saved endpoint URL actually runs before Connect.
// Pasting code does not update a Web App deployment by itself, and
// pasting into another workbook/project leaves the saved endpoint
// on the old code — both used to surface only as "Unknown mode".
export const REQUIRED_SCRIPT_VERSION = '2027-01-02.3';
export const CENTRAL_HOST_WORKBOOK = 'Dec 2026';
export function deploymentIdOf(url) {
    const match = /\/macros\/s\/([A-Za-z0-9_-]+)\/exec/.exec(String(url || ''));
    return match ? match[1] : '';
}
export const buildScriptVersionPayload = () => ({
    v: 1, action: 'scriptVersion', mode: 'scriptVersion'
});
export function parseScriptVersionResult(data, configuredUrl = '') {
    const savedDeploymentId = deploymentIdOf(configuredUrl);
    const suffix = savedDeploymentId ? savedDeploymentId.slice(-6) : '';
    const version = String((data && data.scriptVersion) || '').slice(0, 40);
    const capabilities = Array.isArray(data && data.capabilities)
        ? data.capabilities.map(String) : [];
    const deploymentId = String((data && data.deploymentId) || '').slice(0, 200);
    const workbookName = String((data && data.boundWorkbookName) || '').slice(0, 80);
    if (!data || data.ok !== true || !version) {
        return {
            ok: false, old: true, version: '', requiredVersion: REQUIRED_SCRIPT_VERSION,
            workbookName, deploymentSuffix: suffix,
            label: `Old script at saved endpoint${suffix ? ` · deployment …${suffix}` : ''}`,
            error: 'Saved endpoint is still running old script. '
                + 'Paste latest EodSubmit.gs in Dec 2026 > Extensions > Apps Script > EodSubmit file, '
                + `then Deploy > Manage deployments > Edit the deployment ending …${suffix || 'saved URL'} `
                + '> Version: New version > Deploy. Then tap Check script again.'
        };
    }
    if (version !== REQUIRED_SCRIPT_VERSION || !capabilities.includes('monthConnect') || !capabilities.includes('monthRepair')) {
        return {
            ok: false, old: true, version, requiredVersion: REQUIRED_SCRIPT_VERSION,
            workbookName, deploymentSuffix: suffix,
            label: `Script ${version} · update needed`,
            error: `Saved endpoint runs script ${version}, app needs ${REQUIRED_SCRIPT_VERSION}. `
                + 'Deploy a New version of the saved deployment, then tap Check script again.'
        };
    }
    if (savedDeploymentId && deploymentId && deploymentId !== savedDeploymentId) {
        return {
            ok: false, old: false, version, requiredVersion: REQUIRED_SCRIPT_VERSION,
            workbookName, deploymentSuffix: suffix,
            label: `Script ${version} · wrong deployment`,
            error: 'Script replied from a different deployment than the saved endpoint URL. '
                + 'Save the current Web App URL in Settings, then tap Check script again.'
        };
    }
    if (workbookName !== CENTRAL_HOST_WORKBOOK) {
        return {
            ok: false, old: false, version, requiredVersion: REQUIRED_SCRIPT_VERSION,
            workbookName, deploymentSuffix: suffix,
            label: `Script ${version} · wrong host${workbookName ? ` · ${workbookName}` : ''}`,
            error: 'Central script must live in Dec 2026, not TEST. Paste both script files in Dec 2026, deploy a new Web App, save its URL in Settings, then tap Check script again.'
        };
    }
    return {
        ok: true, old: false, version, requiredVersion: REQUIRED_SCRIPT_VERSION,
        workbookName, deploymentSuffix: suffix,
        label: `Script ${version} ✓${workbookName ? ` · ${workbookName}` : ''}`
            + `${suffix ? ` · deployment …${suffix}` : ''}`,
        error: ''
    };
}

function normalizeSharing(sharing) {
    const out = {};
    if (!sharing || typeof sharing !== 'object') return out;
    for (const recipient of MONTH_SHARE_RECIPIENTS) {
        const row = sharing[recipient.key];
        if (!row || typeof row !== 'object') continue;
        out[recipient.key] = {
            status: row.status === 'shared' ? 'shared' : 'not-shared',
            permission: recipient.permission,
            email: recipient.email,
            at: String(row.at || '').slice(0, 40),
            by: row.by && typeof row.by === 'object' ? row.by : null
        };
    }
    return out;
}

// Setting: same Day Close setting (default ON; explicit Settings OFF
// hides it), or preview override (?month=1 / ?eod=1). Agents never
// see Manager Tools, so this only affects Admin/Manager/Owner.
export function isMonthSetupEnabled(state = {},
    loc = (typeof window !== 'undefined' ? window.location : null),
    storage = (typeof window !== 'undefined' ? window.localStorage : null)) {
    try {
        const params = loc ? new URLSearchParams(loc.search || '') : null;
        if (params && (params.get('month') === '1' || params.get('eod') === '1')) return true;
        if (storage && (storage.getItem('amolnama_month_preview') === '1'
            || storage.getItem('amolnama_eod_preview') === '1')) return true;
    } catch (_) { /* storage unavailable: use the saved setting */ }
    return !state || state.eodReconciliation !== false;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function monthKeyOf(year, month) {
    return `${year}-${String(month).padStart(2, '0')}`;
}

export function parseMonthKey(key) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(key || '').trim());
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    if (year < 2020 || year > 2100 || month < 1 || month > 12) return null;
    return { year, month, key: monthKeyOf(year, month), label: `${MONTH_NAMES[month - 1]} ${year}` };
}

export const monthLabel = (key) => (parseMonthKey(key) || {}).label || String(key || '');

export function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function lastDayKey(monthKey) {
    const parsed = parseMonthKey(monthKey);
    if (!parsed) return '';
    return `${parsed.key}-${String(daysInMonth(parsed.year, parsed.month)).padStart(2, '0')}`;
}

export function shiftMonthKey(monthKey, delta) {
    const parsed = parseMonthKey(monthKey);
    if (!parsed) return '';
    const total = parsed.year * 12 + (parsed.month - 1) + delta;
    return monthKeyOf(Math.floor(total / 12), (total % 12) + 1);
}
export const nextMonthKey = (monthKey) => shiftMonthKey(monthKey, 1);
export const previousMonthKey = (monthKey) => shiftMonthKey(monthKey, -1);

// Current/next month from a business date ('YYYY-MM-DD'), a month key
// ('YYYY-MM') or a Date (read in UTC; callers pass the Dhaka business
// date string from getBusinessISODate()).
export function monthContext(input) {
    let currentKey = '';
    if (input instanceof Date && !Number.isNaN(input.getTime())) {
        currentKey = monthKeyOf(input.getUTCFullYear(), input.getUTCMonth() + 1);
    } else {
        const text = String(input || '').trim();
        const m = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(text);
        if (m) currentKey = monthKeyOf(Number(m[1]), Number(m[2]));
    }
    if (!parseMonthKey(currentKey)) return null;
    const nextKey = nextMonthKey(currentKey);
    const previousKey = previousMonthKey(currentKey);
    return {
        currentKey,
        currentLabel: monthLabel(currentKey),
        nextKey,
        nextLabel: monthLabel(nextKey),
        previousKey,
        previousLabel: monthLabel(previousKey),
        previousLastDayKey: lastDayKey(previousKey),
        lastDayKey: lastDayKey(currentKey)
    };
}

// One deterministic key per target month: retries, double taps and a
// second manager all converge on the same sheet, never a duplicate.
export const monthIdempotencyKey = (nextKey) => `month_${nextKey}`;
export const monthSetupPath = (nextKey) => `month_setups/${nextKey}`;

// Last-day gate. Input is the stored day state (reconciliations doc,
// normalized or raw) or an explicit {finalSubmitted, locked, verified}.
export function lastDayGate(lastDayState) {
    const s = lastDayState || {};
    const finalSubmitted = s.finalSubmitted === true || s.state === 'submitted';
    const locked = s.locked === true || s.state === 'submitted' || s.state === 'locked';
    const verified = s.verified === true || s.sheetVerified === true
        || (s.sheet && s.sheet.status === 'verified');
    const ok = finalSubmitted && locked && verified;
    return {
        ok,
        finalSubmitted,
        locked,
        verified,
        reason: ok ? ''
            : !finalSubmitted ? 'Last day not Final Submitted.'
            : !locked ? 'Last day not locked.'
            : 'Last day Sheet not verified.'
    };
}

// Opening-balance comparison (previous closing vs new opening).
// Duplicate item rows are summed; extra items in the new sheet count
// as mismatches. Empty expected list never verifies.
export function compareOpening(expected, actual) {
    const sumByItem = (rows) => {
        const map = new Map();
        for (const row of rows || []) {
            const item = String((row && row.item) || '').trim();
            if (!item) continue;
            const key = item.toLowerCase();
            const prev = map.get(key) || { item, qty: 0 };
            prev.qty += Number(row.qty) || 0;
            map.set(key, prev);
        }
        return map;
    };
    const expectedMap = sumByItem(expected);
    const actualMap = sumByItem(actual);
    const mismatches = [];
    let matched = 0;
    for (const [key, exp] of expectedMap) {
        const act = actualMap.has(key) ? actualMap.get(key).qty : 0;
        if (Math.abs(act - exp.qty) > 0.001) {
            mismatches.push({ item: exp.item, expected: exp.qty, actual: act });
        } else {
            matched++;
        }
    }
    for (const [key, act] of actualMap) {
        if (!expectedMap.has(key) && Math.abs(act.qty) > 0.001) {
            mismatches.push({ item: act.item, expected: 0, actual: act.qty });
        }
    }
    return {
        ok: expectedMap.size > 0 && mismatches.length === 0,
        matched,
        total: expectedMap.size,
        mismatches
    };
}

// Script verify report -> Verified only when opening fully matched,
// formulas clean, protection OK. 'Warnings' (e.g. negative opening
// carried as-is) still verifies; 'Failed' never does.
export function verifyReportOk(verify) {
    if (!verify || typeof verify !== 'object') return false;
    const total = Number(verify.openingTotal) || 0;
    return verify.status !== 'Failed'
        && total > 0
        && (Number(verify.openingMatched) || 0) === total
        && !(verify.mismatches || []).length
        && (Number(verify.formulaMismatches) || 0) === 0
        && (Number(verify.hiddenDailyTabs) || 0) === 0
        && verify.protectionOk !== false;
}

export function normalizeSetupDoc(data, nextKey) {
    if (!data || typeof data !== 'object') return null;
    const status = MONTH_STATUSES.includes(data.status) ? data.status : 'not-ready';
    return {
        monthKey: parseMonthKey(data.monthKey) ? data.monthKey : nextKey,
        fromMonthKey: data.fromMonthKey || previousMonthKey(nextKey),
        status,
        idempotencyKey: data.idempotencyKey || monthIdempotencyKey(nextKey),
        targetName: String(data.targetName || monthLabel(nextKey)).slice(0, 60),
        url: typeof data.url === 'string' && data.url.startsWith('https://')
            ? data.url.slice(0, 300) : '',
        duplicate: data.duplicate === true,
        verify: data.verify && typeof data.verify === 'object' ? data.verify : null,
        report: String(data.report || '').slice(0, 600),
        error: String(data.error || '').slice(0, 300),
        activeMonthKey: data.activeMonthKey || '',
        attempts: Number(data.attempts) || 0,
        createdBy: data.createdBy || null,
        createdAt: data.createdAt || '',
        updatedBy: data.updatedBy || null,
        updatedAt: data.updatedAt || '',
        activatedBy: data.activatedBy || null,
        activatedAt: data.activatedAt || '',
        rolledBackBy: data.rolledBackBy || null,
        rolledBackAt: data.rolledBackAt || '',
        sharing: normalizeSharing(data.sharing)
    };
}

// Full derived state for the card + store guards. Pure: every input
// is explicit (stored setup doc, last-day state, endpoint presence,
// manual new-endpoint confirmation).
export function deriveMonthSetup({
    todayISO, currentKey, setup = null, currentSetup = undefined,
    nextSetup = undefined, currentSheetExists = null,
    lastDayState = null, previousLastDayState = null,
    endpointConfigured = false, newEndpointConfirmed = false, actorRole = ''
} = {}) {
    const ctx = monthContext(currentKey || todayISO);
    if (!ctx) return null;
    const currentDoc = currentSetup === undefined
        ? null : normalizeSetupDoc(currentSetup, ctx.currentKey);
    const nextDoc = normalizeSetupDoc(
        nextSetup === undefined ? setup : nextSetup, ctx.nextKey);
    // Recovery: current sheet missing (probe) or its setup already
    // started, and it is not Active yet. Otherwise normal next month.
    const recovery = Boolean(currentSetup !== undefined
        && (!currentDoc || currentDoc.status !== 'active')
        && (currentSheetExists === false
            || (currentDoc && ['creating', 'created', 'verified',
                'rolled-back', 'failed'].includes(currentDoc.status))));
    const targetKey = recovery ? ctx.currentKey : ctx.nextKey;
    const targetLabel = recovery ? ctx.currentLabel : ctx.nextLabel;
    const sourceKey = recovery ? ctx.previousKey : ctx.currentKey;
    const sourceLabel = recovery ? ctx.previousLabel : ctx.currentLabel;
    const gateDayKey = recovery ? ctx.previousLastDayKey : ctx.lastDayKey;
    const doc = recovery ? currentDoc : nextDoc;
    const gate = lastDayGate(recovery
        ? (previousLastDayState === null ? lastDayState : previousLastDayState)
        : lastDayState);
    // Recovery creation is allowed before the source last day is
    // Final Submitted (the current month must operate), but the card
    // warns opening uses the source sheet as-is. Duplicate check +
    // opening verify in the script still apply unchanged.
    const gateOk = gate.ok || recovery;
    const verified = Boolean(doc && verifyReportOk(doc.verify)
        && ['verified', 'active', 'rolled-back'].includes(doc.status));

    let status;
    if (doc && ['creating', 'created', 'verified', 'active', 'rolled-back', 'failed'].includes(doc.status)) {
        status = doc.status;
        // A stored 'verified' whose report no longer passes is only Created.
        if (status === 'verified' && !verifyReportOk(doc.verify)) status = 'created';
    } else {
        status = gateOk && endpointConfigured ? 'ready' : 'not-ready';
    }

    const canCreate = (status === 'ready' || status === 'failed')
        && gateOk && endpointConfigured;
    const createReason = canCreate ? ''
        : status === 'creating' ? 'Creating… Check status if this takes long.'
        : ['created', 'verified', 'active'].includes(status) ? 'Sheet already created.'
        : status === 'rolled-back' ? 'Rolled back. Activate again, or check status.'
        : !gateOk ? gate.reason
        : !endpointConfigured ? 'Sheet endpoint not set up. Admin: add URL + secret in Settings.'
        : 'Not ready.';
    const recoveryWarning = recovery && !gate.ok
        ? `${sourceLabel} last day not Final Submitted. Opening uses ${sourceLabel} sheet as-is.`
        : '';

    // Central endpoint: one deployment routes every month, so no
    // new endpoint/secret setup is needed to activate.
    const canActivate = verified && status !== 'active';
    const activateReason = status === 'active' ? 'Already Active.'
        : !verified ? 'Activate only after Verified.'
        : '';

    // Rollback is always available for the active month, even when
    // the card target has moved on to next month (Jan Active on
    // 2 Jan, target Feb Not ready -> Rollback to Dec still shows).
    const targetRollback = status === 'active' || status === 'verified';
    const currentRollback = !recovery && currentDoc
        && currentDoc.status === 'active';
    const canRollback = targetRollback || currentRollback;
    const rollbackMonthKey = targetRollback ? targetKey : ctx.currentKey;
    const rollbackMonthLabel = targetRollback ? targetLabel : ctx.currentLabel;
    const rollbackSourceKey = targetRollback ? sourceKey : ctx.previousKey;
    const rollbackSourceLabel = targetRollback ? sourceLabel : ctx.previousLabel;
    const rollbackState = {
        status: 'rolled-back',
        monthKey: rollbackMonthKey,
        monthLabel: rollbackMonthLabel,
        activeMonthKey: rollbackSourceKey,
        sourceKey: rollbackSourceKey,
        sourceLabel: rollbackSourceLabel,
        previousLabel: rollbackSourceLabel
    };

    // Optional Admin-only sharing targets: the active current sheet
    // (Jan Active while the card target is Feb) and/or a created
    // target sheet. Nothing is shared by create/activate itself.
    const shareDocs = [];
    const addShareDoc = (key, label, setupDoc) => {
        if (!setupDoc || shareDocs.some(row => row.monthKey === key)) return;
        if (!['created', 'verified', 'active', 'rolled-back'].includes(setupDoc.status)) return;
        shareDocs.push({ monthKey: key, label, setup: setupDoc });
    };
    if (!recovery) addShareDoc(ctx.currentKey, ctx.currentLabel, currentDoc);
    addShareDoc(targetKey, targetLabel, doc);
    const canShare = canShareMonthSetup(actorRole) && endpointConfigured;
    const shareTargets = shareDocs.map(row => ({
        monthKey: row.monthKey,
        label: row.label,
        status: row.setup.status,
        url: row.setup.url || '',
        canShare,
        recipients: MONTH_SHARE_RECIPIENTS.map(recipient => {
            const shared = row.setup.sharing
                && row.setup.sharing[recipient.key]
                && row.setup.sharing[recipient.key].status === 'shared';
            return {
                ...recipient,
                shared: Boolean(shared),
                statusLabel: shared ? 'Shared' : 'Not shared',
                sharedAt: shared ? row.setup.sharing[recipient.key].at : ''
            };
        })
    }));

    const steps = [
        {
            id: 'last-day', label: `Last day Final Submitted · ${gateDayKey}`,
            ok: gate.ok, detail: gate.ok ? 'Locked · Verified'
                : recovery ? 'Recovery: opening as-is' : gate.reason
        },
        {
            id: 'create', label: `Create ${targetLabel} sheet`,
            ok: ['created', 'verified', 'active', 'rolled-back'].includes(status),
            detail: status === 'creating' ? 'Creating…'
                : status === 'failed' ? (doc && doc.error) || 'Failed. Retry is safe.'
                : ''
        },
        {
            id: 'verify', label: 'Opening verified',
            ok: verified || status === 'active',
            detail: doc && doc.verify
                ? `${Number(doc.verify.openingMatched) || 0}/${Number(doc.verify.openingTotal) || 0} matched`
                : ''
        },
        {
            id: 'endpoint', label: 'Central endpoint connected',
            ok: endpointConfigured === true,
            detail: 'Same endpoint for every month.'
        },
        {
            id: 'activate', label: `Activate ${targetLabel}`,
            ok: status === 'active',
            detail: status === 'rolled-back' ? `Rolled back to ${sourceLabel}` : ''
        }
    ];

    const nextStep = status === 'failed'
        ? 'Next: tap Check Status. Retry is safe.'
        : status === 'creating' ? 'Next: wait, then tap Check Status.'
        : ['created', 'verified'].includes(status)
            ? `Next: Activate ${targetLabel}.`
        : status === 'rolled-back'
            ? `Next: Day Close ${gateDayKey} submit, Repair ${targetLabel}, then Activate ${targetLabel}.`
        : status === 'active' || canRollback
            ? 'Next: Day Close submit. Month Setup done.'
        : canCreate ? `Next: Create ${targetLabel} sheet.`
        : createReason ? `Next: ${createReason}` : 'Next: Check Status.';

    return {
        ...ctx,
        nextStep,
        recovery,
        targetKey,
        targetLabel,
        sourceKey,
        sourceLabel,
        gateDayKey,
        // Back-compat aliases: target month.
        nextKey: targetKey,
        nextLabel: targetLabel,
        setup: doc,
        gate,
        gateOk,
        recoveryWarning,
        status,
        statusLabel: monthStatusLabel(status),
        verified,
        canCreate,
        createReason,
        canCheckStatus: ['creating', 'created', 'failed', 'rolled-back'].includes(status),
        canActivate,
        activateReason,
        canRollback,
        rollbackMonthKey,
        rollbackMonthLabel,
        rollbackSourceKey,
        rollbackSourceLabel,
        rollbackState,
        canShare,
        shareTargets,
        canConnectSource: false,
        canRepair: canShareMonthSetup(actorRole) && endpointConfigured && status === 'rolled-back',
        connectSourceKey: sourceKey,
        connectSourceLabel: sourceLabel,
        idempotencyKey: monthIdempotencyKey(targetKey),
        steps
    };
}

// Which workbook is Active right now, from current/next setup docs.
// Rolled-back Jan means Dec is Active even though today is January:
// writes must follow this, never silently route by today's date.
export function activeMonthKeyOf({ currentKey, currentSetup = null, nextSetup = null } = {}) {
    const ctx = monthContext(currentKey);
    if (!ctx) return '';
    const current = normalizeSetupDoc(currentSetup, ctx.currentKey);
    const next = normalizeSetupDoc(nextSetup, ctx.nextKey);
    if (next && next.status === 'active') return ctx.nextKey;
    if (current && current.status === 'active') return ctx.currentKey;
    if (current && current.status === 'rolled-back'
        && parseMonthKey(current.activeMonthKey)) return current.activeMonthKey;
    if (next && next.status === 'rolled-back'
        && parseMonthKey(next.activeMonthKey)) return next.activeMonthKey;
    return '';
}

export function activeMonthGuard(dateKey, activeMonthKey) {
    const active = parseMonthKey(activeMonthKey);
    if (!active) return '';
    const month = String(dateKey || '').slice(0, 7);
    if (month === active.key) return '';
    return `Active sheet is ${active.label}. Use a ${active.label} date, `
        + `or Activate ${monthLabel(month)} first. Nothing was written.`;
}

export function planCreate(derived) {
    if (!derived) return { ok: false, error: 'Month not found.' };
    if (!derived.canCreate) return { ok: false, error: derived.createReason || 'Not ready.' };
    return { ok: true, nextStatus: 'creating', idempotencyKey: derived.idempotencyKey };
}

export function planActivate(derived) {
    if (!derived) return { ok: false, error: 'Month not found.' };
    if (!derived.canActivate) return { ok: false, error: derived.activateReason || 'Not Verified.' };
    return { ok: true, nextStatus: 'active', activeMonthKey: derived.targetKey || derived.nextKey };
}

export function planRollback(derived) {
    if (!derived) return { ok: false, error: 'Month not found.' };
    if (!derived.canRollback) {
        return { ok: false, error: 'Rollback only from an Active or Verified month.' };
    }
    return { ok: true, ...derived.rollbackState };
}

// Endpoint payloads. The secret is added by the store at POST time
// only; it is never part of these builders, logs or stored docs.
export function buildMonthPayload(action, { nextKey, currentKey, actor = {}, probe = false } = {}) {
    const parsed = parseMonthKey(nextKey);
    if (!parsed) return null;
    return {
        v: 1,
        action,
        mode: action,
        monthKey: parsed.key,
        year: parsed.year,
        month: parsed.month,
        fromMonthKey: currentKey || previousMonthKey(parsed.key),
        ...(probe ? { probe: true } : {}),
        idempotencyKey: monthIdempotencyKey(parsed.key),
        by: String(actor.name || '').slice(0, 80),
        actor: {
            uid: String(actor.uid || '').slice(0, 128),
            name: String(actor.name || '').slice(0, 80),
            role: normalizeRole(actor.role).slice(0, 40)
        }
    };
}
export const buildMonthRolloverPayload = (input) => buildMonthPayload('monthRollover', input);
export const buildMonthStatusPayload = (input) => buildMonthPayload('monthStatus', input);
export const buildMonthConnectPayload = (input) => buildMonthPayload('monthConnect', input);
export const buildMonthRepairPayload = (input) => buildMonthPayload('monthRepair', input);
export function parseMonthConnectResult(data, sourceKey) {
    const parsed = parseMonthKey(sourceKey);
    if (!parsed || !data || data.ok !== true || data.connected !== true
        || data.sourceMonthKey !== parsed.key) {
        const raw = String((data && data.error) || 'Connect failed. Nothing changed.');
        // Old deployed script predates monthConnect and answers
        // "Unknown mode." — name the exact fix instead of the jargon.
        const error = /unknown mode/i.test(raw)
            ? 'Saved endpoint is still running old script. Tap Check script in Month Setup for the exact deployment to update.'
            : raw;
        return { ok: false, error: error.slice(0, 300) };
    }
    return { ok: true, connected: true, sourceMonthKey: parsed.key,
        targetName: String(data.targetName || parsed.label).slice(0, 60),
        url: typeof data.url === 'string' && data.url.startsWith('https://') ? data.url.slice(0, 300) : '' };
}
export function buildMonthSharePayload({ monthKey, recipient, actor = {} } = {}) {
    const parsed = parseMonthKey(monthKey);
    const target = monthShareRecipient(recipient);
    if (!parsed || !target) return null;
    return {
        v: 1,
        action: 'monthShare',
        mode: 'monthShare',
        monthKey: parsed.key,
        year: parsed.year,
        month: parsed.month,
        fromMonthKey: previousMonthKey(parsed.key),
        recipient: target.key,
        idempotencyKey: monthIdempotencyKey(parsed.key),
        by: String(actor.name || '').slice(0, 80),
        actor: {
            uid: String(actor.uid || '').slice(0, 128),
            name: String(actor.name || '').slice(0, 80),
            role: normalizeRole(actor.role).slice(0, 40)
        }
    };
}

export function parseMonthShareResult(data, monthKey, recipient) {
    const parsed = parseMonthKey(monthKey);
    const target = monthShareRecipient(recipient);
    if (!parsed || !target || !data || typeof data !== 'object') {
        return { ok: false, error: 'Share reply unreadable. Nothing confirmed.' };
    }
    if (data.monthKey && data.monthKey !== parsed.key) {
        return { ok: false, error: 'Share reply is for another month. Nothing changed.' };
    }
    if (data.recipient && data.recipient !== target.key) {
        return { ok: false, error: 'Share reply is for another recipient. Nothing changed.' };
    }
    if (data.ok !== true || data.shared !== true
        || data.permission !== target.permission) {
        return {
            ok: false,
            error: String(data.error || 'Share failed. Nothing confirmed.').slice(0, 300)
        };
    }
    return {
        ok: true,
        shared: true,
        recipient: target.key,
        permission: target.permission,
        email: target.email,
        targetName: String(data.targetName || parsed.label).slice(0, 60),
        url: typeof data.url === 'string' && data.url.startsWith('https://')
            ? data.url.slice(0, 300) : ''
    };
}

// Whitelist-parse the script reply. Anything else (incl. any secret
// echo) is dropped. Status: verified only on a passing verify report.
export function parseMonthResult(data, nextKey) {
    if (!data || typeof data !== 'object') {
        return { ok: false, error: 'Sheet reply unreadable. Check status — safe to repeat.' };
    }
    const parsed = parseMonthKey(nextKey);
    const targetName = String(data.targetName || (parsed && parsed.label) || '').slice(0, 60);
    if (data.monthKey && parsed && data.monthKey !== parsed.key) {
        return { ok: false, error: 'Sheet reply is for another month. Nothing changed.' };
    }
    if (data.ok !== true) {
        return {
            ok: false,
            exists: data.exists === true,
            duplicate: data.duplicate === true,
            targetName,
            verify: sanitizeVerify(data.verify),
            report: String(data.report || '').slice(0, 600),
            error: String(data.error || 'Month setup failed. Nothing was confirmed.').slice(0, 300)
        };
    }
    const verify = sanitizeVerify(data.verify);
    const exists = data.exists !== false;
    return {
        ok: true,
        exists,
        sourceMonthKey: parseMonthKey(data.sourceMonthKey)
            ? data.sourceMonthKey : '',
        duplicate: data.duplicate === true,
        targetName,
        url: typeof data.url === 'string' && data.url.startsWith('https://')
            ? data.url.slice(0, 300) : '',
        verify,
        report: String(data.report || '').slice(0, 600),
        status: !exists ? 'failed' : verifyReportOk(verify) ? 'verified' : 'created'
    };
}

function sanitizeVerify(verify) {
    if (!verify || typeof verify !== 'object') return null;
    return {
        status: String(verify.status || '').slice(0, 20),
        openingMatched: Number(verify.openingMatched) || 0,
        openingTotal: Number(verify.openingTotal) || 0,
        mismatches: (Array.isArray(verify.mismatches) ? verify.mismatches : [])
            .slice(0, 20).map(m => String(m).slice(0, 160)),
        formulaMismatches: Number(verify.formulaMismatches) || 0,
        protectionOk: verify.protectionOk !== false,
        missingEditors: (Array.isArray(verify.missingEditors) ? verify.missingEditors : [])
            .slice(0, 20).map(e => String(e).slice(0, 120)),
        missingViewers: (Array.isArray(verify.missingViewers) ? verify.missingViewers : [])
            .slice(0, 20).map(e => String(e).slice(0, 120)),
        hiddenDailyTabs: Number(verify.hiddenDailyTabs) || 0,
        warnings: (Array.isArray(verify.warnings) ? verify.warnings : [])
            .slice(0, 20).map(w => String(w).slice(0, 200))
    };
}

// Stored doc + audit builders (store writes these in transactions).
export function buildMonthSetupDoc({
    nextKey, currentKey, status, actor, at, previous = null, result = null,
    error = '', shareResult = null
}) {
    const prev = normalizeSetupDoc(previous, nextKey);
    const doc = {
        v: 1,
        monthKey: nextKey,
        fromMonthKey: currentKey || previousMonthKey(nextKey),
        status,
        idempotencyKey: monthIdempotencyKey(nextKey),
        targetName: (result && result.targetName) || (prev && prev.targetName) || monthLabel(nextKey),
        url: (result && result.url) || (prev && prev.url) || '',
        duplicate: result ? result.duplicate === true : Boolean(prev && prev.duplicate),
        verify: result ? result.verify : (prev ? prev.verify : null),
        report: result ? result.report : (prev ? prev.report : ''),
        error: String(error || '').slice(0, 300),
        activeMonthKey: status === 'active' ? nextKey
            : status === 'rolled-back' ? (currentKey || previousMonthKey(nextKey))
            : (prev ? prev.activeMonthKey : ''),
        attempts: (prev ? prev.attempts : 0) + (status === 'creating' ? 1 : 0),
        createdBy: (prev && prev.createdBy) || actor,
        createdAt: (prev && prev.createdAt) || at,
        updatedBy: actor,
        updatedAt: at,
        activatedBy: status === 'active' ? actor : (prev ? prev.activatedBy : null),
        activatedAt: status === 'active' ? at : (prev ? prev.activatedAt : ''),
        rolledBackBy: status === 'rolled-back' ? actor : (prev ? prev.rolledBackBy : null),
        rolledBackAt: status === 'rolled-back' ? at : (prev ? prev.rolledBackAt : '')
    };
    const sharing = { ...(prev ? prev.sharing : {}) };
    if (shareResult && monthShareRecipient(shareResult.recipient)) {
        const recipient = monthShareRecipient(shareResult.recipient);
        sharing[recipient.key] = {
            status: 'shared',
            permission: recipient.permission,
            email: recipient.email,
            at,
            by: actor
        };
        if (shareResult.url) doc.url = shareResult.url;
        if (shareResult.targetName) doc.targetName = shareResult.targetName;
    }
    // Omit when empty: Manager create/activate docs stay unchanged;
    // rules allow a sharing change only by Admin.
    if (Object.keys(sharing).length) doc.sharing = sharing;
    return doc;
}

export function buildMonthAudit({ act, nextKey, status, actor, at, result = '', error = '' }) {
    // Create/verify audits are deterministic (idempotent retry does not
    // duplicate them); activate/rollback can repeat, so they carry time.
    const repeatable = ['activate', 'rollback', 'create-failed', 'share-owner', 'share-manager', 'repair'].includes(act);
    const key = repeatable
        ? `${act}_${nextKey}_${String(at).replace(/[^0-9]/g, '').slice(0, 14)}`
        : `${act}_${nextKey}`;
    return {
        key,
        doc: {
            v: 1,
            act,
            monthKey: nextKey,
            status,
            result: String(result || '').slice(0, 300),
            error: String(error || '').slice(0, 300),
            by: actor,
            at
        }
    };
}
