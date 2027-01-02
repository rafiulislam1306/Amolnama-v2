// src/features/month-setup-store.js
// Month Setup execution: Firestore state/audit + Apps Script endpoint.
// Lazy-loaded only when the Month Setup card is opened (flag OFF and
// closed card = no reads, no writes, staff unchanged).
//
// Flow (no half-states):
// 1. Fresh reads: month_setups/{current,next} + both last-day docs,
//    plus a lightweight endpoint probe: if the current month sheet
//    is missing, target is the current month from the previous
//    endpoint (Jan from Dec); otherwise target is next month and
//    Create stays blocked until its last day is Final Submitted.
// 2. Transaction claims status 'creating' with the deterministic
//    idempotency key month_{yyyy-mm} + audit. Already created /
//    verified / active returns the existing state, no second POST.
// 3. POST action monthRollover to the configured Sheet endpoint
//    (sheet-endpoint config; secret only in the request body, never
//    logged, displayed or stored). The script pre-checks, locks,
//    copies only, verifies, and rolls back a partial copy itself.
//    A duplicate target returns the existing sheet + verify report.
// 4. Result transaction stores status Created/Verified (Verified only
//    on a passing verify report) + audit who/when/result. Failure
//    stores Failed + audit; retry / Check status is idempotent.
// 5. Activate (Verified only, new endpoint confirmed) and Rollback
//    to the previous month are Firestore transactions + audit.
//    Rollback never deletes a workbook.
//
// Spark: open = 2 reads; create ~4 reads / 4 writes; check, activate,
// rollback ~2 reads / 2 writes. No listeners.
import { doc, getDoc, runTransaction } from 'firebase/firestore';
import { db } from '../config/firebase.js';
import { AppState } from '../core/state.js';
import { normalizeRole } from '../utils/roles.js';
import { endpointConfig } from '../utils/sheet-endpoint.js';
import { getBusinessISODate } from '../utils/helpers.js';
import {
    activeMonthKeyOf, buildMonthAudit, buildMonthRolloverPayload, buildMonthSetupDoc,
    buildMonthConnectPayload, buildMonthRepairPayload, buildMonthSharePayload, buildMonthStatusPayload,
    buildScriptVersionPayload, parseScriptVersionResult, canManageMonthSetup,
    canShareMonthSetup, deriveMonthSetup, monthContext, monthLabel,
    monthSetupPath, monthShareRecipient, normalizeSetupDoc, parseMonthKey,
    parseMonthConnectResult, parseMonthResult, parseMonthShareResult, planActivate, planCreate,
    planRollback, previousMonthKey
} from './month-setup.js';

export class MonthSetupError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'MonthSetupError';
        this.code = code || 'month-setup';
    }
}

const inFlight = new Set();

export function currentActor() {
    return {
        uid: AppState.currentUser?.uid || null,
        name: AppState.userNickname || AppState.userDisplayName || 'Unknown',
        role: normalizeRole(AppState.currentUserRole)
    };
}

function assertShareActor(actor) {
    assertActor(actor);
    if (!canShareMonthSetup(actor.role)) {
        throw new MonthSetupError('Admin only.');
    }
}

function assertActor(actor) {
    if (!actor.uid) throw new MonthSetupError('Not signed in.');
    if (AppState.isImpersonating) {
        throw new MonthSetupError('Return to your Admin account first.');
    }
    if (!canManageMonthSetup(actor.role)) {
        throw new MonthSetupError('Admin, Manager or Owner only.');
    }
}

function wrap(error, fallback) {
    if (error instanceof MonthSetupError) return error;
    const code = String(error?.code || '');
    if (code.includes('permission-denied')) {
        return new MonthSetupError(
            'Blocked by rules. Admin: publish updated rules. Nothing changed.', code);
    }
    if (code.includes('unavailable') || code.includes('network')) {
        return new MonthSetupError('Connection problem. Nothing changed.', code);
    }
    return new MonthSetupError(fallback || 'Could not save. Nothing changed.', code);
}

async function guard(key, fn) {
    if (inFlight.has(key)) throw new MonthSetupError('Saving…');
    inFlight.add(key);
    try { return await fn(); } finally { inFlight.delete(key); }
}

function scrub(text, secret) {
    let out = String(text || '');
    if (secret) out = out.split(secret).join('[hidden]');
    return out.slice(0, 300);
}

// POST JSON as text/plain (no CORS preflight; Apps Script cannot
// answer one). Copy + verify can take a while: 180s timeout, visible
// error, retry is idempotent. Returns the parsed reply even when
// ok:false so the verify report is recorded, not lost.
export async function postMonthEndpoint(config, payload, {
    fetchImpl = (typeof fetch !== 'undefined' ? fetch : null),
    timeoutMs = 180000
} = {}) {
    if (!fetchImpl) throw new MonthSetupError('Network unavailable.');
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
        if (error && error.name === 'AbortError') {
            throw new MonthSetupError(
                'Sheet timed out. Tap Check status — safe to repeat.');
        }
        throw new MonthSetupError(
            'Sheet unreachable. Check connection, then Check status.');
    } finally {
        if (timer) clearTimeout(timer);
    }
    let data = null;
    try { data = await response.json(); } catch (_) { data = null; }
    if (!data || typeof data !== 'object') {
        throw new MonthSetupError(
            'Sheet reply unreadable. Tap Check status — safe to repeat.');
    }
    if (data.error) data = { ...data, error: scrub(data.error, config.secret) };
    if (data.report) data = { ...data, report: scrub(data.report, config.secret) };
    return data;
}

// Lightweight active-workbook lookup for Stock In / Day Close
// guards: current + next setup docs only, no endpoint probe.
export async function loadActiveMonthKey(ctx = {}) {
    const monthCtx = contextOf(ctx);
    const [currentSnap, nextSnap] = await Promise.all([
        getDoc(doc(db, monthSetupPath(monthCtx.currentKey))),
        getDoc(doc(db, monthSetupPath(monthCtx.nextKey)))
    ]);
    return activeMonthKeyOf({
        currentKey: monthCtx.currentKey,
        currentSetup: currentSnap.exists() ? currentSnap.data() : null,
        nextSetup: nextSnap.exists() ? nextSnap.data() : null
    });
}

function contextOf(ctx = {}) {
    const monthCtx = monthContext(ctx.currentKey || ctx.todayISO || getBusinessISODate());
    if (!monthCtx) throw new MonthSetupError('Month not found.');
    return monthCtx;
}

// Reads on card open: current/next setup docs + previous/current
// last-day docs. Probe (endpoint configured, current not Active and
// not already in progress) asks the script whether the current
// month sheet exists — that decides recovery vs next-month target.
// Probe failure never blocks the card: target falls back to next.
export async function loadMonthSetup(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    try {
        const [currentSnap, nextSnap, prevDaySnap, daySnap] = await Promise.all([
            getDoc(doc(db, monthSetupPath(monthCtx.currentKey))),
            getDoc(doc(db, monthSetupPath(monthCtx.nextKey))),
            getDoc(doc(db, `reconciliations/${monthCtx.previousLastDayKey}`)),
            getDoc(doc(db, `reconciliations/${monthCtx.lastDayKey}`))
        ]);
        const currentSetup = currentSnap.exists()
            ? normalizeSetupDoc(currentSnap.data(), monthCtx.currentKey) : null;
        const nextSetup = nextSnap.exists()
            ? normalizeSetupDoc(nextSnap.data(), monthCtx.nextKey) : null;
        const previousLastDayState = prevDaySnap.exists() ? prevDaySnap.data() : null;
        const lastDayState = daySnap.exists() ? daySnap.data() : null;

        let currentSheetExists = ctx.currentSheetExists ?? null;
        let probeError = '';
        let scriptCheck = ctx.scriptCheck || null;
        if (!scriptCheck && config.configured) {
            try {
                const data = await postMonthEndpoint(config,
                    buildScriptVersionPayload(),
                    { fetchImpl: ctx.fetchImpl, timeoutMs: 30000 });
                scriptCheck = parseScriptVersionResult(data, config.url);
            } catch (error) {
                scriptCheck = parseScriptVersionResult(
                    { ok: false, error: error.message }, config.url);
            }
        }
        const inProgress = currentSetup && ['creating', 'created', 'verified',
            'rolled-back', 'failed'].includes(currentSetup.status);
        if (currentSheetExists === null && config.configured
            && !(currentSetup && currentSetup.status === 'active') && !inProgress) {
            try {
                const payload = buildMonthStatusPayload({
                    nextKey: monthCtx.currentKey,
                    currentKey: monthCtx.previousKey, actor, probe: true
                });
                const data = await postMonthEndpoint(config, payload,
                    { fetchImpl: ctx.fetchImpl, timeoutMs: 60000 });
                const probe = parseMonthResult(data, monthCtx.currentKey);
                if (probe.ok) currentSheetExists = probe.exists;
                else probeError = probe.error;
            } catch (error) {
                probeError = error.message || 'Sheet check failed.';
            }
        }

        const derived = deriveMonthSetup({
            currentKey: monthCtx.currentKey, currentSetup, nextSetup,
            currentSheetExists, lastDayState, previousLastDayState,
            endpointConfigured: config.configured,
            newEndpointConfirmed: ctx.newEndpointConfirmed === true,
            actorRole: actor.role
        });
        return {
            ...monthCtx,
            targetKey: derived.targetKey,
            targetLabel: derived.targetLabel,
            sourceKey: derived.sourceKey,
            sourceLabel: derived.sourceLabel,
            recovery: derived.recovery,
            setup: derived.setup,
            currentSetup,
            nextSetup,
            currentSheetExists,
            probeError,
            scriptCheck,
            lastDayState: derived.recovery ? previousLastDayState : lastDayState,
            previousLastDayState,
            endpointConfigured: config.configured,
            derived
        };
    } catch (error) {
        throw wrap(error, 'Could not load Month Setup.');
    }
}

async function saveResult({ monthCtx, actor, act, status, result = null, error = '' }) {
    const at = new Date().toISOString();
    const setupRef = doc(db, monthSetupPath(monthCtx.targetKey));
    const audit = buildMonthAudit({
        act, nextKey: monthCtx.targetKey, status, actor, at,
        result: result
            ? `${result.targetName || monthCtx.targetLabel}${result.duplicate ? ' · existing' : ''}`
                + (result.verify
                    ? ` · opening ${result.verify.openingMatched}/${result.verify.openingTotal}` : '')
            : status,
        error
    });
    const auditRef = doc(db, `${monthSetupPath(monthCtx.targetKey)}/audit/${audit.key}`);
    return runTransaction(db, async (txn) => {
        const [setupSnap, auditSnap] = await Promise.all([txn.get(setupRef), txn.get(auditRef)]);
        const previous = setupSnap.exists() ? setupSnap.data() : null;
        const docData = buildMonthSetupDoc({
            nextKey: monthCtx.targetKey, currentKey: monthCtx.sourceKey,
            status, actor, at, previous, result, error
        });
        txn.set(setupRef, docData);
        if (!auditSnap.exists()) txn.set(auditRef, audit.doc);
        return normalizeSetupDoc(docData, monthCtx.targetKey);
    });
}

// Create the target month sheet (current recovery or next). Idempotent: existing Created/Verified/
// Active state returns as-is; a stale 'creating'/'failed' retries the
// same idempotency key and the script returns the existing sheet.
export async function createNextMonth(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    return guard(`month-create_${monthCtx.currentKey}`, async () => {
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        if (['created', 'verified', 'active'].includes(loaded.derived.status)) {
            return { setup: loaded.setup, derived: loaded.derived, duplicate: true };
        }
        const plan = planCreate(loaded.derived);
        // Stale 'creating' (crash/timeout) may retry the POST; the
        // script duplicate check makes it safe.
        if (!plan.ok && loaded.derived.status !== 'creating') {
            throw new MonthSetupError(plan.error);
        }
        // Even a stale-'creating' retry re-checks the last-day gate
        // (recovery creation is exempt: opening as-is, warned in UI).
        if (!loaded.derived.gateOk) {
            throw new MonthSetupError(loaded.derived.gate.reason);
        }
        if (!config.configured) throw new MonthSetupError(config.error);

        try {
            await saveResult({
                monthCtx: loaded, actor, act: 'create', status: 'creating'
            });
        } catch (error) {
            throw wrap(error, 'Could not start Month Setup. Nothing changed.');
        }

        let result;
        try {
            const payload = buildMonthRolloverPayload({
                nextKey: loaded.targetKey, currentKey: loaded.sourceKey, actor
            });
            const data = await postMonthEndpoint(config, payload,
                { fetchImpl: ctx.fetchImpl });
            result = parseMonthResult(data, loaded.targetKey);
            if (!result.ok) throw new MonthSetupError(scrub(result.error, config.secret));
        } catch (error) {
            const message = error instanceof MonthSetupError
                ? error.message : 'Month setup failed. Check status — safe to repeat.';
            try {
                await saveResult({
                    monthCtx: loaded, actor, act: 'create-failed', status: 'failed',
                    result: result && result.verify ? result : null,
                    error: scrub(message, config.secret)
                });
            } catch (_) { /* original error still shown; state stays Creating */ }
            throw new MonthSetupError(message);
        }

        try {
            const setup = await saveResult({
                monthCtx: loaded, actor,
                act: result.status === 'verified' ? 'verified' : 'created',
                status: result.status, result
            });
            return { setup, result, duplicate: result.duplicate };
        } catch (error) {
            throw wrap(error,
                'Sheet created, state not saved. Tap Check status — safe to repeat.');
        }
    });
}

// Ask the script whether the target sheet exists + verify report.
// Recovers Creating/Failed/Created state without creating anything.
export async function checkMonthStatus(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    if (!config.configured) throw new MonthSetupError(config.error);
    return guard(`month-status_${monthCtx.currentKey}`, async () => {
        // Verified/Active is final: later Stock In rows in the new
        // sheet must never downgrade it via a status re-check.
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        if (['verified', 'active'].includes(loaded.derived.status)) {
            return { setup: loaded.setup, exists: true, duplicate: true };
        }
        const payload = buildMonthStatusPayload({
            nextKey: loaded.targetKey, currentKey: loaded.sourceKey, actor
        });
        const data = await postMonthEndpoint(config, payload,
            { fetchImpl: ctx.fetchImpl });
        const result = parseMonthResult(data, loaded.targetKey);
        if (!result.ok) {
            throw new MonthSetupError(scrub(result.error, config.secret));
        }
        if (!result.exists) {
            const setup = await saveResult({
                monthCtx: loaded, actor, act: 'create-failed', status: 'failed',
                error: 'Sheet not found. Create again — safe to repeat.'
            }).catch((error) => { throw wrap(error, 'Could not save Month Setup state.'); });
            return { setup, result, exists: false };
        }
        try {
            const setup = await saveResult({
                monthCtx: loaded, actor,
                act: result.status === 'verified' ? 'verified' : 'created',
                status: result.status, result
            });
            return { setup, result, exists: true, duplicate: true };
        } catch (error) {
            throw wrap(error, 'Sheet found, state not saved. Check status again.');
        }
    });
}

async function transition(ctx, act) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    return guard(`month-${act}_${monthCtx.currentKey}`, async () => {
        const loaded = await loadMonthSetup({
            ...ctx, actor,
            newEndpointConfirmed: ctx.newEndpointConfirmed === true
        });
        const plan = act === 'activate'
            ? planActivate(loaded.derived) : planRollback(loaded.derived);
        if (!plan.ok) throw new MonthSetupError(plan.error);
        try {
            const saveCtx = act === 'rollback' ? {
                ...loaded,
                targetKey: plan.monthKey,
                targetLabel: plan.monthLabel,
                sourceKey: plan.sourceKey,
                sourceLabel: plan.sourceLabel
            } : loaded;
            const setup = await saveResult({
                monthCtx: saveCtx, actor, act, status: plan.nextStatus || plan.status
            });
            return { setup, plan };
        } catch (error) {
            throw wrap(error, 'Could not save Month Setup. Nothing changed.');
        }
    });
}

// Admin-only: register the existing real source workbook (exact
// month title) in the central endpoint registry. No sharing, no
// data write; script validates title/month/tabs before registering.
export async function connectMonthSource(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertShareActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    if (!config.configured) throw new MonthSetupError(config.error);
    return guard(`month-connect_${monthCtx.currentKey}`, async () => {
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        if (!loaded.derived.canConnectSource) throw new MonthSetupError('Admin only.');
        if (!loaded.scriptCheck || !loaded.scriptCheck.ok) {
            throw new MonthSetupError(loaded.scriptCheck
                ? loaded.scriptCheck.error
                : 'Script check failed. Tap Check script again.');
        }
        const payload = buildMonthConnectPayload({
            nextKey: loaded.targetKey, currentKey: loaded.sourceKey, actor
        });
        const data = await postMonthEndpoint(config, payload,
            { fetchImpl: ctx.fetchImpl, timeoutMs: 60000 });
        const result = parseMonthConnectResult(data, loaded.sourceKey);
        if (!result.ok) throw new MonthSetupError(scrub(result.error, config.secret));
        return { result, sourceLabel: loaded.sourceLabel };
    });
}

// Admin-only Jan repair: old Jan (created from TEST, no submitted
// daily data — script guards this) is renamed/kept, fresh Jan is
// created from real Dec and registered. Run after Dec 31 submit.
export async function repairMonthSheet(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertShareActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    if (!config.configured) throw new MonthSetupError(config.error);
    return guard(`month-repair_${monthCtx.currentKey}`, async () => {
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        if (!loaded.derived.canRepair) throw new MonthSetupError('Repair is available only while rolled back to the previous month.');
        if (!loaded.scriptCheck || !loaded.scriptCheck.ok) throw new MonthSetupError(loaded.scriptCheck ? loaded.scriptCheck.error : 'Script check failed. Tap Check script again.');
        if (!loaded.derived.gate.ok) throw new MonthSetupError('First Final Submit the last day of ' + loaded.sourceLabel + '. Nothing changed.');
        const payload = buildMonthRepairPayload({ nextKey: loaded.targetKey, currentKey: loaded.sourceKey, actor });
        const data = await postMonthEndpoint(config, payload, { fetchImpl: ctx.fetchImpl });
        const result = parseMonthResult(data, loaded.targetKey);
        if (!result.ok) throw new MonthSetupError(scrub(result.error, config.secret));
        const setup = await saveResult({ monthCtx: loaded, actor, act: 'repair', status: result.status, result });
        return { setup, result };
    });
}

// Optional Admin-only sharing after create/activate. Create and
// Activate never call this. The script owns the fixed recipient
// emails/permissions; the app sends only owner|manager.
export async function shareMonthSheet(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertShareActor(actor);
    const parsed = parseMonthKey(ctx.monthKey);
    const recipient = monthShareRecipient(ctx.recipient);
    if (!parsed || !recipient) throw new MonthSetupError('Share target not found.');
    const config = ctx.config || endpointConfig(AppState);
    if (!config.configured) throw new MonthSetupError(config.error);
    return guard(`month-share_${parsed.key}_${recipient.key}`, async () => {
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        const target = loaded.derived.shareTargets
            .find(row => row.monthKey === parsed.key);
        if (!target) {
            throw new MonthSetupError('Create the month sheet first.');
        }
        const payload = buildMonthSharePayload({
            monthKey: parsed.key, recipient: recipient.key, actor
        });
        const data = await postMonthEndpoint(config, payload,
            { fetchImpl: ctx.fetchImpl, timeoutMs: 60000 });
        const result = parseMonthShareResult(data, parsed.key, recipient.key);
        if (!result.ok) {
            throw new MonthSetupError(scrub(result.error, config.secret));
        }
        const at = new Date().toISOString();
        const setupRef = doc(db, monthSetupPath(parsed.key));
        const audit = buildMonthAudit({
            act: `share-${recipient.key}`,
            nextKey: parsed.key,
            status: target.status,
            actor,
            at,
            result: `${recipient.label} · ${recipient.permissionLabel}`
        });
        const auditRef = doc(db,
            `${monthSetupPath(parsed.key)}/audit/${audit.key}`);
        try {
            const setup = await runTransaction(db, async (txn) => {
                const [setupSnap, auditSnap] = await Promise.all([
                    txn.get(setupRef), txn.get(auditRef)
                ]);
                if (!setupSnap.exists()) {
                    throw new MonthSetupError('Month sheet state not found.');
                }
                const previous = setupSnap.data();
                const docData = buildMonthSetupDoc({
                    nextKey: parsed.key,
                    currentKey: previous.fromMonthKey
                        || previousMonthKey(parsed.key),
                    status: previous.status,
                    actor,
                    at,
                    previous,
                    shareResult: result
                });
                txn.set(setupRef, docData);
                if (!auditSnap.exists()) txn.set(auditRef, audit.doc);
                return normalizeSetupDoc(docData, parsed.key);
            });
            return { setup, result, monthLabel: monthLabel(parsed.key) };
        } catch (error) {
            throw wrap(error,
                'Sheet shared, status not saved. Tap Share again — safe to repeat.');
        }
    });
}

// Activate only from Verified, after the new endpoint + secret are
// saved in Settings and confirmed in the card.
export const activateMonthSetup = (ctx = {}) => transition(ctx, 'activate');

// Rollback activation to the previous month. The workbook is kept;
// guided text in the card restores the previous endpoint + secret.
export const rollbackMonthSetup = (ctx = {}) => transition(ctx, 'rollback');
