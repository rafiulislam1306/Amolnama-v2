// src/features/month-setup-ui.js
// Month Setup — Manager Tools row panel in Center V4 (embedded:
// no own card/header; the row shows status). Standalone card mode
// stays closed by default with a header summary.
// Admin / Manager / Owner only (normalized roles incl. super_admin).
// Flag OFF (?month=1 / existing EOD flag) or other roles: renders
// nothing. No Firestore reads until the card is first opened; the
// store is lazy-loaded then. Professional short English only.
// Secret values are never shown, typed or stored in this card — the
// guided steps point to Settings, where they already live.
import { AppState } from '../core/state.js';
import { escapeHtml, getBusinessISODate } from '../utils/helpers.js';
import { endpointConfig } from '../utils/sheet-endpoint.js';
import {
    canManageMonthSetup, canShareMonthSetup, deriveMonthSetup,
    isMonthSetupEnabled, monthContext
} from './month-setup.js';

export { isMonthSetupEnabled };

const STYLE = `<style>
.ms-card{background:var(--surface-color);border:1px solid var(--border-color);border-radius:18px;padding:14px 16px;margin-bottom:10px;box-shadow:0 2px 8px rgba(0,0,0,.02);color:var(--text-primary)}
.ms-head{width:100%;min-height:44px;display:flex;align-items:center;gap:8px;background:none;border:0;padding:2px;cursor:pointer;color:var(--text-primary);text-align:left;font:inherit}
.ms-head h3{margin:0;font-size:1rem;font-weight:800}
.ms-tag{font-size:.72rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--text-secondary);border:1px solid var(--border-color);border-radius:99px;padding:4px 10px;white-space:nowrap}
.ms-pill{margin-left:auto;font-size:.78rem;font-weight:800;padding:4px 10px;border-radius:99px;white-space:nowrap;background:var(--bg-color,#f8fafc);border:1px solid var(--border-color)}
.ms-pill.ok{color:#15803d;border-color:#15803d}.ms-pill.warn{color:#b45309;border-color:#b45309}.ms-pill.bad{color:#b91c1c;border-color:#b91c1c}
.ms-chev{color:#94a3b8;display:inline-flex;width:18px;height:18px;flex:none;transition:transform .2s ease}.ms-head[aria-expanded="true"] .ms-chev{transform:rotate(180deg)}
.ms-sub{color:var(--text-secondary);font-size:.86rem;font-weight:600;margin-top:2px}
.ms-steps{list-style:none;margin:12px 0;padding:0;border:1px solid var(--border-color);border-radius:12px}
.ms-steps li{display:flex;gap:8px;align-items:center;min-height:44px;padding:6px 12px;font-weight:700;font-size:.92rem}
.ms-steps li+li{border-top:1px solid var(--border-color)}
.ms-steps .detail{margin-left:auto;color:var(--text-secondary);font-size:.8rem;font-weight:600;text-align:right}
.ms-ok{color:#15803d}.ms-bad{color:#b91c1c}.ms-warn{color:#b45309}
.ms-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.ms-actions button{flex:1;min-width:150px;min-height:52px;border-radius:12px;font-weight:800;cursor:pointer;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}
.ms-actions .primary{background:#15803d;border-color:#15803d;color:#fff}
.ms-actions .danger{border-color:#b91c1c;color:#b91c1c}
.ms-actions button:disabled{opacity:.45;cursor:default}
.ms-reason{color:var(--text-secondary);font-size:.86rem;font-weight:600;margin-top:8px}
.ms-guide{border:1px solid var(--border-color);border-radius:12px;padding:10px 14px;margin-top:12px;font-size:.9rem}
.ms-guide h4{margin:0 0 6px;font-size:.92rem}
.ms-guide ol{margin:0;padding-left:20px;color:var(--text-secondary);font-weight:600}
.ms-guide li{margin:4px 0}
.ms-confirm{display:flex;gap:8px;align-items:center;min-height:48px;margin-top:10px;font-weight:700;font-size:.92rem;cursor:pointer}
.ms-confirm input{width:20px;height:20px;flex:none}
.ms-error{margin-top:12px;border:1px solid #b91c1c;border-radius:12px;padding:12px;color:#b91c1c;font-weight:700}
.ms-script{margin-top:10px;border:1px solid var(--border-color);border-radius:12px;padding:10px 12px;font-weight:800;display:flex;gap:8px;align-items:center;flex-wrap:wrap}.ms-script button{margin-left:auto;min-height:44px;border-radius:10px;padding:0 14px;font-weight:800;cursor:pointer;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}.ms-next{margin-top:10px;border-radius:12px;padding:10px 12px;background:rgba(21,128,61,.08);font-weight:800}
.ms-notice{margin-top:12px;border:1px solid #15803d;border-radius:12px;padding:12px;color:#15803d;font-weight:700}
.ms-meta{color:var(--text-secondary);font-size:.84rem;font-weight:600;margin-top:10px}
.ms-meta a{color:#0369a1;font-weight:800}
.ms-share{border:1px solid var(--border-color);border-radius:12px;padding:10px 14px;margin-top:12px}
.ms-share h4{margin:0 0 4px;font-size:.92rem}
.ms-share-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px 10px;min-height:52px;padding:6px 0}
.ms-share-row+.ms-share-row{border-top:1px solid var(--border-color)}
.ms-share-main{min-width:170px;flex:1 1 170px}
.ms-share-name{font-weight:800;font-size:.92rem}
.ms-share-detail{color:var(--text-secondary);font-size:.8rem;font-weight:600;overflow-wrap:break-word}
.ms-share-status{font-size:.8rem;font-weight:800;white-space:nowrap}
.ms-share button{min-height:44px;border-radius:10px;padding:0 14px;font-weight:800;cursor:pointer;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}
.ms-share button:disabled{opacity:.45;cursor:default}
.ms-card button:focus-visible,.ms-card input:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.ms-embedded{color:var(--text-primary)}
.ms-embedded button:focus-visible,.ms-embedded input:focus-visible{outline:3px solid #15803d;outline-offset:2px}
</style>`;

const PILL_CLASS = {
    'not-ready': 'warn', ready: 'ok', creating: 'warn', created: 'warn',
    verified: 'ok', active: 'ok', 'rolled-back': 'warn', failed: 'bad'
};

let storePromise = null;
const loadStore = () => storePromise || (storePromise = import('./month-setup-store.js').catch(err => { storePromise = null; throw err; }));

// Embedded panel opener, set by initMonthSetupCard. Center calls
// this when the Month Setup row first opens — no reads before.
let openPanelImpl = null;
export function openMonthSetupPanel() {
    return openPanelImpl ? openPanelImpl() : Promise.resolve();
}

export function initMonthSetupCard({ embedded = false } = {}) {
    const root = document.getElementById('month-setup-root');
    if (!root) return;
    if (!isMonthSetupEnabled(AppState) || !canManageMonthSetup(AppState.currentUserRole)
        || !AppState.currentUser || AppState.isApproved === false) {
        root.style.display = 'none';
        root.innerHTML = '';
        delete root.dataset.msInit;
        openPanelImpl = null;
        return;
    }
    root.style.display = '';
    if (root.dataset.msInit === '1') return;
    root.dataset.msInit = '1';

    const todayISO = getBusinessISODate();
    const monthCtx = monthContext(todayISO);
    // Embedded: panel visibility is the row's job. Standalone:
    // closed by default, every Center open.
    let cardOpen = embedded;
    let loaded = null; // {setup, lastDayState} after first open
    let loading = false;
    let loadFailed = false;
    let busy = false;
    let error = '';
    let notice = '';
    let confirmAction = ''; // create|activate|rollback|share:month:recipient
    let newEndpointConfirmed = false;

    const derived = () => deriveMonthSetup({
        currentKey: monthCtx.currentKey,
        currentSetup: loaded ? loaded.currentSetup : undefined,
        nextSetup: loaded ? loaded.nextSetup : undefined,
        currentSheetExists: loaded ? loaded.currentSheetExists : null,
        lastDayState: loaded ? loaded.lastDayState : null,
        previousLastDayState: loaded ? loaded.previousLastDayState : null,
        endpointConfigured: endpointConfig(AppState).configured,
        newEndpointConfirmed,
        actorRole: AppState.currentUserRole
    });

    function headerSummary(d) {
        if (!loaded) return 'Tap to check';
        if (d.status === 'active') return `${d.targetLabel} Active`;
        if (d.status === 'rolled-back') return `Rolled back to ${d.sourceLabel}`;
        if (d.canCreate) return `Ready to create ${d.targetLabel}`;
        return d.createReason || d.statusLabel;
    }

    function render() {
        const d = derived();
        const setup = d.setup;
        const steps = d.steps.map(step => `<li>
            <span class="${step.ok ? 'ms-ok' : 'ms-warn'}">${step.ok ? '✓' : '○'}</span>
            ${escapeHtml(step.label)}
            ${step.detail ? `<span class="detail">${escapeHtml(step.detail)}</span>` : ''}
        </li>`).join('');
        const verify = setup && setup.verify;
        const shareConfirm = /^share:(\d{4}-\d{2}):(owner|manager)$/
            .exec(confirmAction || '');
        const shareConfirmTarget = shareConfirm
            ? d.shareTargets.find(row => row.monthKey === shareConfirm[1]) : null;
        const shareConfirmRecipient = shareConfirmTarget
            ? shareConfirmTarget.recipients.find(r => r.key === shareConfirm[2]) : null;
        const confirmLabel = shareConfirmRecipient
            ? `Confirm share ${shareConfirmTarget.label} to ${shareConfirmRecipient.label}`
            : {
                create: `Confirm create ${d.targetLabel}`,
                connect: `Confirm connect ${d.connectSourceLabel} sheet`,
                repair: `Confirm repair ${d.targetLabel} from ${d.sourceLabel}`,
                activate: `Confirm activate ${d.targetLabel}`,
                rollback: `Confirm rollback to ${d.rollbackSourceLabel}`
            }[confirmAction];

        // Row status in Manager Tools (no extra reads).
        try {
            window.dispatchEvent(new CustomEvent('amolnama:month-setup-status', {
                detail: { label: loaded ? d.statusLabel : 'Check' }
            }));
        } catch (_) { /* status stays Check */ }
        const shareSection = canShareMonthSetup(AppState.currentUserRole)
            && d.shareTargets.length ? d.shareTargets.map(target => `
            <div class="ms-share" aria-label="Optional sharing ${escapeHtml(target.label)}">
                <h4>Share ${escapeHtml(target.label)} sheet · Optional</h4>
                <div class="ms-share-detail">Admin only. Nothing is shared automatically.</div>
                ${target.recipients.map(recipient => `<div class="ms-share-row">
                    <div class="ms-share-main">
                        <div class="ms-share-name">${escapeHtml(recipient.label)} · ${escapeHtml(recipient.permissionLabel)}</div>
                        <div class="ms-share-detail">${escapeHtml(recipient.email)}</div>
                    </div>
                    <span class="ms-share-status ${recipient.shared ? 'ms-ok' : 'ms-warn'}">${escapeHtml(recipient.statusLabel)}</span>
                    <button type="button" data-ms-share="${escapeHtml(target.monthKey)}:${escapeHtml(recipient.key)}" ${target.canShare && !busy ? '' : 'disabled'}>${recipient.shared ? 'Share again' : `Share ${escapeHtml(recipient.label)}`}</button>
                </div>`).join('')}
            </div>`).join('') : '';
        root.innerHTML = `${STYLE}
        <div class="${embedded ? 'ms-embedded' : 'ms-card'}" data-ms-card data-ms-open="${cardOpen}">
            ${embedded ? '' : `<button type="button" class="ms-head" data-ms-toggle aria-expanded="${cardOpen}">
                <h3>Month Setup</h3>
                <span class="ms-pill ${PILL_CLASS[d.status] || ''}">${escapeHtml(loaded ? d.statusLabel : 'Check')}</span>
                <span class="ms-chev" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>
            </button>`}
            ${cardOpen ? `<div class="ms-sub">${escapeHtml(headerSummary(d))}</div><div class="ms-next">${escapeHtml(loaded && loaded.scriptCheck && !loaded.scriptCheck.ok ? 'Next: paste both scripts in Dec 2026, deploy, save URL in Settings, then Check script.' : (d.nextStep || ''))}</div>${loaded && loaded.scriptCheck ? `<div class="ms-script"><span class="${loaded.scriptCheck.ok ? 'ms-ok' : 'ms-bad'}">${escapeHtml(loaded.scriptCheck.label)}</span><button type="button" data-ms-script-check ${busy ? 'disabled' : ''}>Check script</button></div>${loaded.scriptCheck.ok ? '' : `<div class="ms-error" role="alert">⚠ ${escapeHtml(loaded.scriptCheck.error)}</div>`}` : ''}` : ''}
            ${error ? `<div class="ms-error" role="alert">⚠ ${escapeHtml(error)}</div>` : ''}
            ${notice ? `<div class="ms-notice" role="status">✓ ${escapeHtml(notice)}</div>` : ''}
            ${cardOpen ? `
            ${loading ? '<div class="ms-meta" role="status">Loading…</div>'
            : loadFailed ? `<div class="ms-actions">
                <button type="button" data-ms-retry>Retry</button>
            </div>` : `
            <ol class="ms-steps" aria-label="Month setup steps">${steps}</ol>
            ${d.recoveryWarning ? `<div class="ms-reason">⚠ ${escapeHtml(d.recoveryWarning)}</div>` : ''}
            ${loaded && loaded.probeError ? `<div class="ms-reason">Sheet check failed. Reopen to retry.</div>` : ''}
            ${verify ? `<div class="ms-meta">Opening ${verify.openingMatched}/${verify.openingTotal} matched · Formula mismatches ${verify.formulaMismatches} · Protection ${verify.protectionOk ? 'OK' : 'check needed'}${setup.duplicate ? ' · Existing sheet' : ''}</div>` : ''}
            ${setup && setup.url ? `<div class="ms-meta"><a href="${escapeHtml(setup.url)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(setup.targetName)} sheet</a></div>` : ''}
            ${setup && setup.updatedBy ? `<div class="ms-meta">Last: ${escapeHtml(d.statusLabel)} · ${escapeHtml(setup.updatedBy.name || '')} · ${escapeHtml(String(setup.updatedAt || '').slice(0, 16).replace('T', ' '))}</div>` : ''}
            ${shareSection}
            ${d.canRollback ? `<div class="ms-guide">
                <h4>Rollback</h4>
                <ol>
                    <li>Tap Rollback below.</li>
                    <li>The ${escapeHtml(d.rollbackMonthLabel)} sheet is kept, not deleted.</li>
                </ol>
            </div>` : ''}
            ${confirmAction ? `<div class="ms-actions">
                <button type="button" class="primary" data-ms-confirm ${busy ? 'disabled' : ''}>${busy ? 'Working…' : escapeHtml(confirmLabel)}</button>
                <button type="button" data-ms-cancel ${busy ? 'disabled' : ''}>Cancel</button>
            </div>` : `<div class="ms-actions">
                <button type="button" class="primary" data-ms-create ${d.canCreate && !busy ? '' : 'disabled'}>Create ${escapeHtml(d.targetLabel)} Sheet</button>
                ${d.canCheckStatus ? `<button type="button" data-ms-check ${busy ? 'disabled' : ''}>Check Status</button>` : ''}
                ${d.canRepair ? `<button type="button" class="primary" data-ms-repair ${busy || !(loaded && loaded.scriptCheck && loaded.scriptCheck.ok) ? 'disabled' : ''}>Repair ${escapeHtml(d.targetLabel)} from ${escapeHtml(d.sourceLabel)}</button>` : ''}
                ${['created', 'verified', 'rolled-back'].includes(d.status)
                    ? `<button type="button" class="primary" data-ms-activate ${d.canActivate && !busy ? '' : 'disabled'}>Activate ${escapeHtml(d.targetLabel)}</button>` : ''}
                ${d.canRollback ? `<button type="button" class="danger" data-ms-rollback ${busy ? 'disabled' : ''}>Rollback to ${escapeHtml(d.rollbackSourceLabel)}</button>` : ''}
            </div>
            ${!d.canCreate && d.createReason ? `<div class="ms-reason">${escapeHtml(d.createReason)}</div>` : ''}
            ${['created', 'verified', 'rolled-back'].includes(d.status) && !d.canActivate && d.activateReason
                ? `<div class="ms-reason">${escapeHtml(d.activateReason)}</div>` : ''}`}
            `}
            ` : ''}
        </div>`;
        bind(d);
    }

    async function refresh() {
        const store = await loadStore();
        loaded = await store.loadMonthSetup({ todayISO });
    }

    async function act(fn, okNotice) {
        if (busy) return;
        busy = true;
        error = '';
        notice = '';
        render();
        try {
            const store = await loadStore();
            await fn(store);
            await refresh();
            notice = okNotice;
            confirmAction = '';
        } catch (err) {
            error = err.message || String(err);
            confirmAction = '';
            try { await refresh(); } catch (_) { /* error already shown */ }
        } finally {
            busy = false;
            render();
        }
    }

    async function ensureLoaded() {
        if (loaded || loading) return;
        loading = true;
        loadFailed = false;
        error = '';
        render();
        try {
            await refresh();
        } catch (err) {
            loadFailed = true;
            error = err.message || 'Could not load Month Setup.';
        } finally {
            loading = false;
            render();
        }
    }
    openPanelImpl = ensureLoaded;

    function bind(d) {
        root.querySelector('[data-ms-toggle]')?.addEventListener('click', async () => {
            cardOpen = !cardOpen;
            render();
            if (cardOpen) await ensureLoaded();
        });
        root.querySelector('[data-ms-retry]')?.addEventListener('click', ensureLoaded);
        root.querySelector('[data-ms-script-check]')?.addEventListener('click', async () => {
            if (busy) return;
            busy = true; error = ''; notice = ''; render();
            try { await refresh(); notice = loaded.scriptCheck && loaded.scriptCheck.ok ? loaded.scriptCheck.label : ''; }
            catch (err) { error = err.message || String(err); }
            finally { busy = false; render(); }
        });
        root.querySelector('[data-ms-endpoint-confirm]')?.addEventListener('change', (e) => {
            newEndpointConfirmed = e.target.checked === true;
            render();
        });
        root.querySelector('[data-ms-create]')?.addEventListener('click', () => {
            if (d.canCreate) { confirmAction = 'create'; render(); }
        });
        root.querySelector('[data-ms-repair]')?.addEventListener('click', () => {
            if (d.canRepair) { confirmAction = 'repair'; render(); }
        });
        root.querySelector('[data-ms-activate]')?.addEventListener('click', () => {
            if (d.canActivate) { confirmAction = 'activate'; render(); }
        });
        root.querySelector('[data-ms-rollback]')?.addEventListener('click', () => {
            if (d.canRollback) { confirmAction = 'rollback'; render(); }
        });
        root.querySelectorAll('[data-ms-share]')?.forEach(button => {
            button.addEventListener('click', () => {
                confirmAction = `share:${button.dataset.msShare}`;
                render();
            });
        });
        root.querySelector('[data-ms-cancel]')?.addEventListener('click', () => {
            confirmAction = '';
            render();
        });
        root.querySelector('[data-ms-check]')?.addEventListener('click', () => {
            act(store => store.checkMonthStatus({ todayISO }), 'Status updated');
        });
        root.querySelector('[data-ms-confirm]')?.addEventListener('click', () => {
            const now = derived();
            if (confirmAction === 'create') {
                act(store => store.createNextMonth({ todayISO }),
                    `${now.targetLabel} sheet ready`);
            } else if (confirmAction === 'repair') {
                act(store => store.repairMonthSheet({ todayISO }),
                    `${now.targetLabel} repaired from ${now.sourceLabel}`);
            } else if (confirmAction === 'activate') {
                act(store => store.activateMonthSetup({ todayISO, newEndpointConfirmed }),
                    `${now.targetLabel} Active`);
            } else if (confirmAction.startsWith('share:')) {
                const [, monthKey, recipient] = confirmAction.split(':');
                act(store => store.shareMonthSheet({ todayISO, monthKey, recipient }),
                    'Sheet shared');
            } else if (confirmAction === 'rollback') {
                act(store => store.rollbackMonthSetup({ todayISO }),
                    `Rolled back to ${now.rollbackSourceLabel}.`);
            }
        });
    }

    render();
}
