// src/features/month-setup-store.js
// Month Setup execution: Firestore state/audit + Apps Script endpoint.
// Lazy-loaded only when the Month Setup card is opened (flag OFF and
// closed card = no reads, no writes, staff unchanged).
//
// Flow (no half-states):
// 1. Fresh reads: month_setups/{next} + last-day reconciliations doc.
//    Create is blocked until last day Final Submitted/locked/verified.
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
    buildMonthAudit, buildMonthRolloverPayload, buildMonthSetupDoc,
    buildMonthStatusPayload, canManageMonthSetup, deriveMonthSetup,
    monthContext, monthSetupPath, normalizeSetupDoc, parseMonthResult,
    planActivate, planCreate, planRollback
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

function contextOf(ctx = {}) {
    const monthCtx = monthContext(ctx.currentKey || ctx.todayISO || getBusinessISODate());
    if (!monthCtx) throw new MonthSetupError('Month not found.');
    return monthCtx;
}

// 2 reads: setup doc + last-day state. Called only on card open.
export async function loadMonthSetup(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    try {
        const [setupSnap, daySnap] = await Promise.all([
            getDoc(doc(db, monthSetupPath(monthCtx.nextKey))),
            getDoc(doc(db, `reconciliations/${monthCtx.lastDayKey}`))
        ]);
        const setup = setupSnap.exists()
            ? normalizeSetupDoc(setupSnap.data(), monthCtx.nextKey) : null;
        const lastDayState = daySnap.exists() ? daySnap.data() : null;
        const config = ctx.config || endpointConfig(AppState);
        return {
            ...monthCtx,
            setup,
            lastDayState,
            endpointConfigured: config.configured,
            derived: deriveMonthSetup({
                currentKey: monthCtx.currentKey, setup, lastDayState,
                endpointConfigured: config.configured,
                newEndpointConfirmed: ctx.newEndpointConfirmed === true
            })
        };
    } catch (error) {
        throw wrap(error, 'Could not load Month Setup.');
    }
}

async function saveResult({ monthCtx, actor, act, status, result = null, error = '' }) {
    const at = new Date().toISOString();
    const setupRef = doc(db, monthSetupPath(monthCtx.nextKey));
    const audit = buildMonthAudit({
        act, nextKey: monthCtx.nextKey, status, actor, at,
        result: result
            ? `${result.targetName || monthCtx.nextLabel}${result.duplicate ? ' · existing' : ''}`
                + (result.verify
                    ? ` · opening ${result.verify.openingMatched}/${result.verify.openingTotal}` : '')
            : status,
        error
    });
    const auditRef = doc(db, `${monthSetupPath(monthCtx.nextKey)}/audit/${audit.key}`);
    return runTransaction(db, async (txn) => {
        const [setupSnap, auditSnap] = await Promise.all([txn.get(setupRef), txn.get(auditRef)]);
        const previous = setupSnap.exists() ? setupSnap.data() : null;
        const docData = buildMonthSetupDoc({
            nextKey: monthCtx.nextKey, currentKey: monthCtx.currentKey,
            status, actor, at, previous, result, error
        });
        txn.set(setupRef, docData);
        if (!auditSnap.exists()) txn.set(auditRef, audit.doc);
        return normalizeSetupDoc(docData, monthCtx.nextKey);
    });
}

// Create the next month sheet. Idempotent: existing Created/Verified/
// Active state returns as-is; a stale 'creating'/'failed' retries the
// same idempotency key and the script returns the existing sheet.
export async function createNextMonth(ctx = {}) {
    const actor = ctx.actor || currentActor();
    assertActor(actor);
    const monthCtx = contextOf(ctx);
    const config = ctx.config || endpointConfig(AppState);
    return guard(`month-create_${monthCtx.nextKey}`, async () => {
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
        // Even a stale-'creating' retry re-checks the last-day gate:
        // if the day was reopened, opening is no longer final.
        if (!loaded.derived.gate.ok) {
            throw new MonthSetupError(loaded.derived.gate.reason);
        }
        if (!config.configured) throw new MonthSetupError(config.error);

        try {
            await saveResult({
                monthCtx, actor, act: 'create', status: 'creating'
            });
        } catch (error) {
            throw wrap(error, 'Could not start Month Setup. Nothing changed.');
        }

        let result;
        try {
            const payload = buildMonthRolloverPayload({
                nextKey: monthCtx.nextKey, currentKey: monthCtx.currentKey, actor
            });
            const data = await postMonthEndpoint(config, payload,
                { fetchImpl: ctx.fetchImpl });
            result = parseMonthResult(data, monthCtx.nextKey);
            if (!result.ok) throw new MonthSetupError(scrub(result.error, config.secret));
        } catch (error) {
            const message = error instanceof MonthSetupError
                ? error.message : 'Month setup failed. Check status — safe to repeat.';
            try {
                await saveResult({
                    monthCtx, actor, act: 'create-failed', status: 'failed',
                    result: result && result.verify ? result : null,
                    error: scrub(message, config.secret)
                });
            } catch (_) { /* original error still shown; state stays Creating */ }
            throw new MonthSetupError(message);
        }

        try {
            const setup = await saveResult({
                monthCtx, actor,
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
    return guard(`month-status_${monthCtx.nextKey}`, async () => {
        // Verified/Active is final: later Stock In rows in the new
        // sheet must never downgrade it via a status re-check.
        const loaded = await loadMonthSetup({ ...ctx, actor, config });
        if (['verified', 'active'].includes(loaded.derived.status)) {
            return { setup: loaded.setup, exists: true, duplicate: true };
        }
        const payload = buildMonthStatusPayload({
            nextKey: monthCtx.nextKey, currentKey: monthCtx.currentKey, actor
        });
        const data = await postMonthEndpoint(config, payload,
            { fetchImpl: ctx.fetchImpl });
        const result = parseMonthResult(data, monthCtx.nextKey);
        if (!result.ok) {
            throw new MonthSetupError(scrub(result.error, config.secret));
        }
        if (!result.exists) {
            const setup = await saveResult({
                monthCtx, actor, act: 'create-failed', status: 'failed',
                error: 'Sheet not found. Create again — safe to repeat.'
            }).catch((error) => { throw wrap(error, 'Could not save Month Setup state.'); });
            return { setup, result, exists: false };
        }
        try {
            const setup = await saveResult({
                monthCtx, actor,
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
    return guard(`month-${act}_${monthCtx.nextKey}`, async () => {
        const loaded = await loadMonthSetup({
            ...ctx, actor,
            newEndpointConfirmed: ctx.newEndpointConfirmed === true
        });
        const plan = act === 'activate'
            ? planActivate(loaded.derived) : planRollback(loaded.derived);
        if (!plan.ok) throw new MonthSetupError(plan.error);
        try {
            const setup = await saveResult({
                monthCtx, actor, act, status: plan.nextStatus || plan.status
            });
            return { setup, plan };
        } catch (error) {
            throw wrap(error, 'Could not save Month Setup. Nothing changed.');
        }
    });
}

// Activate only from Verified, after the new endpoint + secret are
// saved in Settings and confirmed in the card.
export const activateMonthSetup = (ctx = {}) => transition(ctx, 'activate');

// Rollback activation to the previous month. The workbook is kept;
// guided text in the card restores the previous endpoint + secret.
export const rollbackMonthSetup = (ctx = {}) => transition(ctx, 'rollback');
