// src/features/eod/eod-ui.js
// EOD Reconciliation card in the Center tab (Phase 1 read-only match +
// Phase 2 modify/re-check).
// Hard rules (Eric, 2026-12-31):
// - Default ON for Admin/Manager/Owner; explicit Settings OFF renders
//   nothing. Modify modules are lazy-loaded only on action tap.
// - Modify: Admin/Manager/Owner only, reason required, snapshot before
//   first change, audit + undo per change, local re-check after each
//   change (Spark: no day refetch, no listeners).
// - Phase 3: Lock Day / Reopen (Admin) / accept variance.
// - Phase 4: Final Submit writes Sheet quantities via the Apps Script
//   endpoint (preview + checklist + double-confirm, read-back proof);
//   submitted-day Reopen (Admin) reverses the Sheet first. Submit
//   modules are lazy-loaded only on tap.
// - Raw AgentWise file is parsed on-device and never stored/uploaded.
// Setting: global/settings.dayCloseEnabled (default ON; explicit false
// = OFF), or preview override (?eod=1 / localStorage preview).
//
// UI (eod-ui-professional): professional English only, visual-first —
// numbers, badges and status colour carry the meaning; details on tap.
// Phone-first 3-step flow, sticky summary, agent groups, filter + search,
// 48px targets, focus-visible, aria-live result region. Filtering
// re-renders only the list, never the whole card.
import { AppState } from '../../core/state.js';
import {
    canReopenDay, isLockedState, lockChecklist, unresolvedDifferences, varianceKey
} from './lock.js';
import { escapeHtml, formatToGBDate, getBusinessISODate, num } from '../../utils/helpers.js';

import { MANAGER_ROLES, isManagerRole } from '../../utils/roles.js';
import { customDeviceModelNames } from '../device-models.js';
export const EOD_ROLES = MANAGER_ROLES;

export function isEodEnabled(state = AppState, loc = (typeof window !== 'undefined' ? window.location : null),
    storage = (typeof window !== 'undefined' ? window.localStorage : null)) {
    try {
        if (loc && new URLSearchParams(loc.search || '').get('eod') === '1') return true;
        if (storage && storage.getItem('amolnama_eod_preview') === '1') return true;
    } catch (_) { /* storage unavailable: use the saved setting */ }
    return !state || state.eodReconciliation !== false;
}

export const canUseEod = isManagerRole;

const fmt = (n) => num(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const signed = (n) => `${num(n) > 0 ? '+' : ''}${fmt(n)}`;

// ---- Pure view helpers (unit-tested, no DOM) -------------------------------
export const STATUS_META = {
    matched: { label: 'Matched', severity: 'ok' },
    'missing-entry': { label: 'Missing', severity: 'bad' },
    'extra-entry': { label: 'Extra', severity: 'bad' },
    'qty-diff': { label: 'Qty', severity: 'warn' },
    'amount-diff': { label: 'Amount', severity: 'warn' },
    'report-only': { label: 'To Sheet', severity: 'info' },
    'app-only': { label: 'App Only', severity: 'info' },
    'excluded-info': { label: 'Excluded', severity: 'muted' },
    'unmapped-agent': { label: 'Unknown Agent', severity: 'bad' }
};
export const severityOf = (status) => (STATUS_META[status] || {}).severity || 'muted';
export const isDifference = (row) => ['bad', 'warn'].includes(severityOf(row && row.status));

export function filterRows(rows, { filter = 'all', query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase();
    return (rows || []).filter(r => {
        if (filter === 'diff' && !isDifference(r)) return false;
        if (filter === 'matched' && r.status !== 'matched') return false;
        if (q && !`${r.agent} ${r.item}`.toLowerCase().includes(q)) return false;
        return true;
    });
}

// Agents with differences first; differences first inside each group.
export function groupRowsByAgent(rows) {
    const groups = new Map();
    for (const r of rows || []) {
        if (!groups.has(r.agent)) groups.set(r.agent, []);
        groups.get(r.agent).push(r);
    }
    const rank = { bad: 0, warn: 1, info: 2, muted: 3, ok: 4 };
    return [...groups.entries()]
        .map(([agent, list]) => {
            const sorted = [...list].sort((a, b) =>
                (rank[severityOf(a.status)] - rank[severityOf(b.status)])
                || String(a.item).localeCompare(String(b.item)));
            return { agent, rows: sorted, diffCount: sorted.filter(isDifference).length };
        })
        .sort((a, b) => (b.diffCount - a.diffCount) || String(a.agent).localeCompare(String(b.agent)));
}

export function proofState(recon = {}) {
    const counted = num(recon.countedRows), dup = num(recon.duplicateRows), skipped = num(recon.skippedRows);
    return {
        source: num(recon.sourceRows), counted, dup, skipped,
        balanced: num(recon.sourceRows) === counted + dup + skipped
    };
}

export function excludedSummary(rows) {
    const byItem = new Map();
    for (const row of rows || []) {
        const item = String(row.item || '').trim();
        if (!item) continue;
        const qty = num(row.reportQty) || num(row.appQty);
        byItem.set(item, (byItem.get(item) || 0) + qty);
    }
    return [...byItem.entries()]
        .map(([item, qty]) => ({ item, qty }))
        .sort((a, b) => a.item.localeCompare(b.item));
}

// ---- Scoped styles (injected once, only when EOD is enabled) --------------
const EOD_CSS = `
.eod-card{background:var(--surface-color);border:1px solid var(--border-color);border-radius:16px;padding:16px;margin-bottom:24px;box-shadow:0 2px 8px rgba(0,0,0,.02);color:var(--text-primary)}
.eod-head{display:flex;align-items:center;gap:8px;margin-bottom:12px}
.eod-head h3{font-size:1.1rem;font-weight:800;margin:0}
.eod-tag{margin-left:auto;font-size:.72rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--text-secondary);border:1px solid var(--border-color);border-radius:99px;padding:4px 10px}
.eod-steps{display:flex;gap:6px;margin:0 0 12px;padding:0;list-style:none}
.eod-steps li{flex:1;text-align:center;font-size:.8rem;font-weight:700;color:var(--text-secondary);padding:9px 2px;border-radius:10px;border:1px solid var(--border-color)}
.eod-steps li[aria-current="step"]{color:#fff;background:#15803d;border-color:#15803d}
.eod-steps li.done{color:#15803d;border-color:#15803d}
.eod-controls{display:flex;gap:8px;flex-wrap:wrap}
.eod-controls input[type="date"]{min-height:48px;font-size:16px;padding:8px 10px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);flex:1;min-width:150px}
.eod-upload{min-height:48px;display:inline-flex;align-items:center;justify-content:center;padding:10px 18px;border-radius:12px;background:#15803d;color:#fff;font-weight:800;cursor:pointer;flex:1;min-width:170px}
.eod-upload:focus-within{outline:3px solid #15803d;outline-offset:2px}
.eod-card button:focus-visible,.eod-card input:focus-visible,.eod-card summary:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.eod-progress{margin-top:14px;font-size:.9rem;font-weight:600;color:var(--text-secondary)}
.eod-progress .bar{height:8px;border-radius:99px;background:var(--border-color);overflow:hidden;margin-top:8px}
.eod-progress .bar i{display:block;height:100%;background:#15803d;border-radius:99px;transition:width .25s ease}
.eod-error{margin-top:14px;border:1px solid #b91c1c;border-radius:12px;padding:12px;color:#b91c1c;font-weight:700}
.eod-summary{position:sticky;top:0;z-index:5;margin:14px -16px 0;padding:10px 16px;background:var(--surface-color);border-top:1px solid var(--border-color);border-bottom:1px solid var(--border-color);display:flex;flex-wrap:wrap;gap:4px 16px;font-size:.88rem;align-items:center}
.eod-summary .big{font-size:1.05rem;font-weight:800}
.eod-summary .muted{color:var(--text-secondary)}
.eod-ok{color:#15803d}.eod-bad{color:#b91c1c}.eod-warn{color:#b45309}
.eod-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px}
.eod-tile{border:1px solid var(--border-color);border-radius:12px;padding:10px;text-align:center}
.eod-tile strong{display:block;font-size:1.15rem;line-height:1.2}
.eod-tile span{font-size:.72rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--text-secondary)}
.eod-fold{margin-top:12px;border:1px solid var(--border-color);border-radius:12px}
.eod-fold>summary{min-height:48px;display:flex;align-items:center;gap:8px;padding:10px 14px;font-weight:700;cursor:pointer;list-style:none}
.eod-fold>summary::-webkit-details-marker{display:none}
.eod-fold .chev{margin-left:auto;color:var(--text-secondary)}
.eod-proof{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:8px;padding:0 12px 12px}
.eod-proof div{border:1px solid var(--border-color);border-radius:12px;padding:9px 10px;font-size:.78rem;color:var(--text-secondary)}
.eod-proof strong{display:block;font-size:1rem;color:var(--text-primary)}
.eod-tools{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;align-items:center}
.eod-chip{min-height:48px;padding:8px 14px;border-radius:99px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);font-weight:700;cursor:pointer}
.eod-chip[aria-pressed="true"]{background:#15803d;color:#fff;border-color:#15803d}
.eod-search{min-height:48px;font-size:16px;flex:1;min-width:130px;padding:8px 12px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}
.eod-group{margin-top:12px;border:1px solid var(--border-color);border-radius:14px;overflow:hidden}
.eod-group>summary{min-height:48px;display:flex;align-items:center;gap:8px;padding:10px 14px;font-weight:800;cursor:pointer;list-style:none}
.eod-group>summary::-webkit-details-marker{display:none}
.eod-group .count{margin-left:auto;font-size:.8rem;font-weight:800;white-space:nowrap}
.eod-row{display:grid;grid-template-columns:1fr auto;gap:3px 10px;padding:11px 14px;border-top:1px solid var(--border-color);border-left:5px solid var(--border-color);font-size:.9rem}
.eod-row.sev-bad{border-left-color:#b91c1c}.eod-row.sev-warn{border-left-color:#b45309}
.eod-row.sev-ok{border-left-color:#15803d}.eod-row.sev-info{border-left-color:#0369a1}
.eod-row .item{font-weight:700}
.eod-nums{color:var(--text-secondary);font-size:.85rem;font-variant-numeric:tabular-nums}
.eod-nums b{color:var(--text-primary);font-weight:700}
.eod-delta{font-weight:800;font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
.eod-badge{font-weight:800;font-size:.75rem;letter-spacing:.03em;text-transform:uppercase;white-space:nowrap;text-align:right}
.eod-note{grid-column:1/-1;font-size:.8rem;color:var(--text-secondary)}
.eod-note>summary{min-height:32px;display:flex;align-items:center;cursor:pointer;font-weight:700;list-style:none}
.eod-note>summary::-webkit-details-marker{display:none}
.eod-empty{margin-top:14px;text-align:center;color:var(--text-secondary);font-weight:600;padding:26px 10px;border:1px dashed var(--border-color);border-radius:14px}
.eod-excluded{padding:0 14px 12px;font-size:.85rem;color:var(--text-secondary)}
.eod-actions{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap}
.eod-actions button{min-height:48px;padding:10px 16px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-secondary);font-weight:700;opacity:.6;flex:1;min-width:150px}
.eod-row-actions{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap;margin-top:4px}
.eod-act{min-height:48px;padding:8px 16px;border-radius:12px;border:1px solid #15803d;background:var(--surface-color);color:#15803d;font-weight:800;cursor:pointer}
.eod-act.danger{border-color:#b91c1c;color:#b91c1c}
.eod-act:disabled{opacity:.5;cursor:default}
.eod-locked{margin-top:14px;border:1px solid #b45309;border-radius:12px;padding:12px;font-weight:800;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.eod-locked .muted{color:var(--text-secondary);font-weight:600}
.eod-check{margin-top:12px;border:1px solid var(--border-color);border-radius:12px;padding:6px 14px}
.eod-check div{display:flex;gap:8px;align-items:center;min-height:40px;font-weight:700}
.eod-check .detail{margin-left:auto;color:#b91c1c;font-size:.82rem;text-align:right}
.eod-primary{min-height:52px;padding:10px 18px;border-radius:12px;border:1px solid #15803d;background:#15803d;color:#fff;font-weight:800;cursor:pointer;flex:1;min-width:150px}
.eod-primary:disabled{opacity:.45;cursor:default}
.eod-accepted{color:#15803d;font-weight:800;font-size:.75rem;text-transform:uppercase}
.eod-notice{margin-top:14px;border:1px solid #15803d;border-radius:12px;padding:12px;color:#15803d;font-weight:700}
.eod-sheet-back{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9600;display:flex;align-items:flex-end;justify-content:center}
.eod-sheet{background:var(--surface-color);color:var(--text-primary);width:100%;max-width:520px;border-radius:18px 18px 0 0;padding:18px;max-height:92vh;overflow:auto}
@media (min-width:640px){.eod-sheet-back{align-items:center}.eod-sheet{border-radius:18px}}
.eod-sheet h4{margin:0 0 4px;font-size:1.05rem;font-weight:800}
.eod-sheet .sub{color:var(--text-secondary);font-size:.88rem;margin-bottom:12px}
.eod-field{display:block;margin-bottom:12px;font-size:.8rem;font-weight:700;letter-spacing:.03em;text-transform:uppercase;color:var(--text-secondary)}
.eod-field input,.eod-field select{display:block;width:100%;min-height:48px;font-size:16px;margin-top:6px;padding:8px 12px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);box-sizing:border-box}
.eod-pay{display:flex;gap:8px;margin:6px 0 12px}
.eod-pay button{flex:1;min-height:48px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);font-weight:800;cursor:pointer}
.eod-pay button[aria-pressed="true"]{background:#15803d;color:#fff;border-color:#15803d}
.eod-entry{display:flex;gap:8px;align-items:center;min-height:48px;padding:8px 12px;border:1px solid var(--border-color);border-radius:12px;margin-bottom:8px;cursor:pointer;font-size:.92rem}
.eod-entry input{width:20px;height:20px;flex:none}
.eod-sheet-actions{display:flex;gap:8px;margin-top:4px}
.eod-sheet-actions button{flex:1;min-height:52px;border-radius:12px;font-weight:800;cursor:pointer;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}
.eod-sheet-actions .confirm{background:#15803d;border-color:#15803d;color:#fff}
.eod-sheet-actions .confirm.danger{background:#b91c1c;border-color:#b91c1c}
.eod-sheet-actions button:disabled{opacity:.55;cursor:default}
.eod-sheet-error{border:1px solid #b91c1c;border-radius:12px;padding:10px 12px;color:#b91c1c;font-weight:700;margin-bottom:12px}
.eod-preview{border:1px solid var(--border-color);border-radius:12px;padding:6px 14px;margin-bottom:12px;max-height:46vh;overflow:auto}
.eod-preview div{display:flex;gap:8px;align-items:center;min-height:36px;font-weight:600}
.eod-preview .qty{margin-left:auto;font-weight:800;font-variant-numeric:tabular-nums}
.eod-preview .src{color:var(--text-secondary);font-size:.78rem;font-weight:700;text-transform:uppercase;letter-spacing:.03em}
.eod-preview h5{margin:10px 0 2px;font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-secondary)}
.eod-submitted{margin-top:14px;border:1px solid #15803d;border-radius:12px;padding:12px;font-weight:800;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.eod-submitted .muted{color:var(--text-secondary);font-weight:600}
.eod-hist{padding:0 14px 12px}
.eod-hist-row{display:grid;grid-template-columns:1fr auto;gap:2px 10px;padding:10px 0;border-top:1px solid var(--border-color);font-size:.88rem}
.eod-hist-row .meta{color:var(--text-secondary);font-size:.8rem}
.eod-undo{min-height:48px;padding:8px 14px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);font-weight:800;cursor:pointer}
.eod-undo:disabled{opacity:.5}
@media (prefers-reduced-motion:reduce){.eod-progress .bar i{transition:none}}
`;
function ensureStyles() {
    if (document.getElementById('eod-styles')) return;
    const style = document.createElement('style');
    style.id = 'eod-styles';
    style.textContent = EOD_CSS;
    document.head.appendChild(style);
}

const SEV_COLOR = { ok: '#15803d', bad: '#b91c1c', warn: '#b45309', info: '#0369a1', muted: '#64748b' };

function statusBadge(status, row) {
    const meta = STATUS_META[status] || { label: status, severity: 'muted' };
    // Bundle-missing amount-diff (e.g. 3 Skitto report ৳804 = SIM ৳12 +
    // Bundle ৳792): name the cause on the badge, not a bare "Amount".
    const label = row && row.bundleMissing > 0 && status === 'amount-diff' ? 'Bundle missing' : meta.label;
    const mark = meta.severity === 'ok' ? '✓ ' : meta.severity === 'bad' || meta.severity === 'warn' ? '⚠ ' : '';
    return `<span class="eod-badge" style="color:${SEV_COLOR[meta.severity]}">${mark}${escapeHtml(label)}</span>`;
}

const ACTION_LABEL = { add: 'Add entry', modify: 'Modify', delete: 'Delete entry', accept: 'Accept' };

function rowHtml(r, rowIndex, actions, busy, accepted = false) {
    const sev = severityOf(r.status);
    const delta = isDifference(r)
        ? `<span class="eod-delta" style="color:${SEV_COLOR[sev]}">${signed(r.qtyDelta)} · ৳${signed(r.amountDelta)}</span>`
        : '<span></span>';
    const buttons = (actions || []).length ? `<span class="eod-row-actions">${actions.map(a =>
        `<button type="button" class="eod-act${a === 'delete' ? ' danger' : ''}" data-eod-action="${a}" data-eod-row="${rowIndex}" ${busy ? 'disabled' : ''}>${ACTION_LABEL[a]}</button>`).join('')}</span>` : '';
    return `<div class="eod-row sev-${sev}">
        <span class="item">${escapeHtml(r.item)}${accepted ? ' <span class="eod-accepted">✓ Accepted</span>' : ''}</span>${statusBadge(r.status, r)}
        <span class="eod-nums">Report <b>${fmt(r.reportQty)}</b> · ৳${fmt(r.reportAmount)} &nbsp;|&nbsp; App <b>${fmt(r.appQty)}</b> · ৳${fmt(r.appAmount)}</span>${delta}
        ${r.note && r.bundleMissing > 0 ? `<span class="eod-note">${escapeHtml(r.note)}</span>` : r.note ? `<details class="eod-note"><summary>Details</summary>${escapeHtml(r.note)}</details>` : ''}
        ${buttons}
    </div>`;
}

function listHtml(rows, { filter, query }, actionsFor, busy, acceptedKeys = new Set()) {
    const visible = filterRows(rows, { filter, query });
    if (!visible.length) {
        return `<div class="eod-empty">${filter === 'diff' && !query ? '✓ All matched' : 'No results'}</div>`;
    }
    const indexOf = new Map(rows.map((r, i) => [r, i]));
    return groupRowsByAgent(visible).map(g => `
        <details class="eod-group" ${g.diffCount ? 'open' : ''}>
            <summary>${escapeHtml(g.agent)}
                <span class="count ${g.diffCount ? 'eod-bad' : 'eod-ok'}">${g.diffCount ? `⚠ ${g.diffCount}` : '✓'} · ${g.rows.length}</span>
            </summary>
            ${g.rows.map(r => rowHtml(r, indexOf.get(r), actionsFor(r), busy, acceptedKeys.has(varianceKey(r)))).join('')}
        </details>`).join('');
}

// deps (modify logic + matchDay) are injected by initEodCard from lazy
// chunks; without them the result is read-only (no action buttons).
export function renderEodResult(container, { dateStr, aggregate, match, transactions = [], deps = null, dayState = null, onDayState = null }) {
    const proof = proofState(aggregate.recon || {});
    const canModify = Boolean(deps && deps.modify && deps.matchDay)
        && canUseEod(AppState.currentUserRole);
    const state = {
        filter: (match.differences || []).length ? 'diff' : 'all', query: '',
        match, transactions: [...transactions],
        busy: false, notice: '', error: '',
        history: null, historyOpen: false, historyError: '',
        dayState, variances: (dayState && dayState.variances) || [],
        snapshotState: { checked: false, exists: false, touched: new Set() }
    };
    const locked = () => isLockedState(state.dayState && state.dayState.state);
    const acceptedKeys = () => new Set(state.variances.map(v => v.key));
    const actionsFor = (r) => {
        if (!canModify || locked()) return [];
        const acts = deps.modify.actionsForRow(r);
        if (isDifference(r) && !acceptedKeys().has(varianceKey(r))) acts.push('accept');
        return acts;
    };
    let storePromise = null;
    const loadStore = () => storePromise || (storePromise = import('./modify-store.js').catch(err => { storePromise = null; throw err; }));
    let lockStorePromise = null;
    const loadLockStore = () => lockStorePromise || (lockStorePromise = import('./lock-store.js').catch(err => { lockStorePromise = null; throw err; }));
    let submitPromise = null;
    const loadSubmit = () => submitPromise || (submitPromise = Promise.all([
        import('./submit.js'), import('./submit-store.js')
    ]));
    const setDayState = (next) => {
        state.dayState = next;
        state.variances = (next && next.variances) || state.variances;
        if (onDayState) onDayState(next);
    };

    function historyHtml() {
        if (!canModify) return '';
        let body = '';
        if (state.historyError) {
            body = `<div class="eod-sheet-error" role="alert">⚠ ${escapeHtml(state.historyError)}</div>
                <button type="button" class="eod-undo" data-eod-history-retry>Retry</button>`;
        } else if (state.history === null) {
            body = '<div class="eod-excluded">Tap to load</div>';
        } else if (!state.history.length) {
            body = '<div class="eod-excluded">No changes yet</div>';
        } else {
            const undone = new Set(state.history.filter(h => h.act === 'undo').map(h => h.undoOf));
            const label = { add: 'Added', modify: 'Modified', delete: 'Deleted', undo: 'Undone', lock: 'Locked', reopen: 'Reopened', 'accept-variance': 'Accepted', submit: 'Submit started', 'sheet-write': 'Sheet verified', 'sheet-verify': 'Sheet check failed', 'sheet-reversal': 'Sheet reversed' };
            body = state.history.map(h => {
                const canUndo = !locked() && ['add', 'modify', 'delete'].includes(h.act) && !undone.has(h.key);
                return `<div class="eod-hist-row">
                    <span><b>${escapeHtml(label[h.act] || h.act)}</b> · ${escapeHtml(h.agent)} · ${escapeHtml(h.item)}<br>
                    <span class="meta">${fmt(h.before?.q)} · ৳${fmt(h.before?.a)} → ${h.after?.del ? 'Trash' : `${fmt(h.after?.q)} · ৳${fmt(h.after?.a)}`} · ${escapeHtml(h.reason || '')}<br>
                    ${escapeHtml(h.by?.name || '')} · ${escapeHtml(String(h.at || '').slice(0, 16).replace('T', ' '))}</span></span>
                    ${canUndo ? `<button type="button" class="eod-undo" data-eod-undo="${escapeHtml(h.key)}" ${state.busy ? 'disabled' : ''}>Undo</button>` : '<span></span>'}
                </div>`;
            }).join('');
        }
        return `<details class="eod-fold" data-eod-history ${state.historyOpen ? 'open' : ''}>
            <summary>History${state.history ? ` · ${state.history.length}` : ''}<span class="chev">▾</span></summary>
            <div class="eod-hist">${body}</div>
        </details>`;
    }

    function render() {
        const diffs = unresolvedDifferences(state.match, state.variances);
        const checklist = lockChecklist({
            match: state.match, proof, unmappedItems: aggregate.unmappedItems || [],
            variances: state.variances, dayState: state.dayState
        });
        const rows = state.match.rows || [];
        container.innerHTML = `
        <div class="eod-summary" role="status">
            <span class="big ${diffs.length ? 'eod-bad' : 'eod-ok'}">${diffs.length
                ? `⚠ ${diffs.length} difference${diffs.length === 1 ? '' : 's'}` : '✓ All matched'}</span>
            <span class="muted">${escapeHtml(dateStr)}</span>
        </div>
        <div class="eod-tiles">
            <div class="eod-tile"><strong class="${diffs.length ? 'eod-bad' : 'eod-ok'}">${diffs.length}</strong><span>Differences</span></div>
            <div class="eod-tile"><strong>${fmt(state.match.totals?.matchedCount)}</strong><span>Matched</span></div>
            <div class="eod-tile"><strong>৳${fmt(aggregate.recon?.reportGross)}</strong><span>Report Gross</span></div>
        </div>
        ${state.dayState?.state === 'submitted' ? `<div class="eod-submitted" role="status">✓ Submitted
            <span class="muted">Sheet tab ${escapeHtml(state.dayState.sheet?.tab || '')} · ${escapeHtml(state.dayState.by?.name || '')} · ${escapeHtml(String(state.dayState.at || '').slice(0, 16).replace('T', ' '))}</span>
            ${canReopenDay(AppState.currentUserRole)
                ? `<button type="button" class="eod-undo" data-eod-reopen ${state.busy ? 'disabled' : ''}>Reopen</button>`
                : '<span class="muted">Admin can reopen</span>'}
        </div>` : locked() ? `<div class="eod-locked" role="status">🔒 Locked${state.dayState.submitId ? ' · Pending Submit' : ''}
            <span class="muted">${escapeHtml(state.dayState.by?.name || '')} · ${escapeHtml(String(state.dayState.at || '').slice(0, 16).replace('T', ' '))}</span>
            ${canReopenDay(AppState.currentUserRole)
                ? `<button type="button" class="eod-undo" data-eod-reopen ${state.busy ? 'disabled' : ''}>Reopen</button>`
                : '<span class="muted">Admin can reopen</span>'}
        </div>` : ''}
        ${state.notice ? `<div class="eod-notice" role="status">✓ ${escapeHtml(state.notice)}</div>` : ''}
        ${state.error ? `<div class="eod-error" role="alert">⚠ ${escapeHtml(state.error)}</div>` : ''}
        ${(aggregate.unmappedItems || []).length
            ? `<div class="eod-error" role="alert">⚠ Unmapped: ${(aggregate.unmappedItems || []).map(escapeHtml).join(', ')}</div>` : ''}
        <details class="eod-fold">
            <summary>File Check <span class="${proof.balanced ? 'eod-ok' : 'eod-bad'}">${proof.balanced ? '✓' : '⚠'}</span>
                <span class="muted">${fmt(proof.source)} rows</span><span class="chev">▾</span></summary>
            <div class="eod-proof">
                <div>Rows<strong>${fmt(proof.source)}</strong></div>
                <div>Counted<strong>${fmt(proof.counted)}</strong></div>
                <div>Duplicates<strong>${fmt(proof.dup)}</strong></div>
                <div>Skipped<strong>${fmt(proof.skipped)}</strong></div>
                <div>App Sales<strong>৳${fmt(state.match.totals?.appSalesAmount)}</strong></div>
            </div>
        </details>
        <div class="eod-tools">
            <button type="button" class="eod-chip" data-eod-filter="diff" aria-pressed="${state.filter === 'diff'}">Differences ${diffs.length}</button>
            <button type="button" class="eod-chip" data-eod-filter="all" aria-pressed="${state.filter === 'all'}">All ${rows.length}</button>
            <button type="button" class="eod-chip" data-eod-filter="matched" aria-pressed="${state.filter === 'matched'}">Matched ${fmt(state.match.totals?.matchedCount)}</button>
            <input type="search" class="eod-search" data-eod-search placeholder="Search" aria-label="Search agent or item" value="${escapeHtml(state.query)}">
        </div>
        <div data-eod-list>${listHtml(rows, state, actionsFor, state.busy, acceptedKeys())}</div>
        ${(state.match.excluded || []).length ? `<details class="eod-fold">
            <summary>Excluded · ${fmt(excludedSummary(state.match.excluded).reduce((sum, e) => sum + e.qty, 0))}<span class="chev">▾</span></summary>
            <div class="eod-excluded">${excludedSummary(state.match.excluded).map(e => `${escapeHtml(e.item)} × ${fmt(e.qty)}`).join(' · ')}</div>
        </details>` : ''}
        ${historyHtml()}
        ${canModify && !locked() ? `<div class="eod-check" aria-label="Lock checklist">
            ${checklist.items.map(i => `<div><span class="${i.ok ? 'eod-ok' : 'eod-bad'}">${i.ok ? '✓' : '⚠'}</span>
                ${escapeHtml(i.label)}${i.detail ? `<span class="detail">${escapeHtml(i.detail)}</span>` : ''}</div>`).join('')}
            ${checklist.accepted ? `<div><span class="eod-ok">✓</span>Accepted Variances<span class="detail" style="color:var(--text-secondary)">${checklist.accepted}</span></div>` : ''}
        </div>` : ''}
        <div class="eod-actions">
            ${canModify && !locked()
                ? `<button type="button" class="eod-primary" data-eod-lock ${checklist.ok && !state.busy ? '' : 'disabled'}>🔒 Lock Day</button>` : ''}
            ${canModify && state.dayState?.state !== 'submitted'
                ? `<button type="button" class="eod-primary" data-eod-submit ${(checklist.ok || locked()) && !state.busy ? '' : 'disabled'}>Final Submit</button>` : ''}
        </div>`;
        bind();
    }

    function rerenderList() {
        const list = container.querySelector('[data-eod-list]');
        if (list) list.innerHTML = listHtml(state.match.rows || [], state, actionsFor, state.busy, acceptedKeys());
        bindActions();
    }

    function bindActions() {
        container.querySelectorAll('[data-eod-action]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (state.busy) return;
                try {
                    const row = (state.match.rows || [])[Number(btn.dataset.eodRow)];
                    if (!row) throw new Error('Row not found. Re-upload report.');
                    if (btn.dataset.eodAction === 'accept') openAcceptSheet(row);
                    else openSheet(btn.dataset.eodAction, row);
                } catch (err) {
                    state.error = err.message || 'Could not open. Try again.';
                    state.notice = '';
                    render();
                }
            });
        });
        container.querySelectorAll('[data-eod-history-retry]').forEach(btn => {
            btn.addEventListener('click', () => {
                state.history = null;
                state.historyError = '';
                state.historyOpen = true;
                render();
                container.querySelector('[data-eod-history]')?.dispatchEvent(new Event('toggle'));
            });
        });
        container.querySelectorAll('[data-eod-undo]').forEach(btn => {
            btn.addEventListener('click', () => {
                if (state.busy) return;
                try {
                    const audit = (state.history || []).find(h => h.key === btn.dataset.eodUndo);
                    if (!audit) throw new Error('Entry not found. Reload History.');
                    openUndoSheet(audit);
                } catch (err) {
                    state.error = err.message || 'Could not open. Try again.';
                    state.notice = '';
                    render();
                }
            });
        });
    }

    function bind() {
        container.querySelectorAll('[data-eod-filter]').forEach(btn => {
            btn.addEventListener('click', () => {
                state.filter = btn.dataset.eodFilter;
                container.querySelectorAll('[data-eod-filter]').forEach(b =>
                    b.setAttribute('aria-pressed', String(b === btn)));
                rerenderList();
            });
        });
        let searchTimer;
        container.querySelector('[data-eod-search]').addEventListener('input', (e) => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { state.query = e.target.value; rerenderList(); }, 120);
        });
        const historyEl = container.querySelector('[data-eod-history]');
        if (historyEl) {
            historyEl.addEventListener('toggle', async () => {
                state.historyOpen = historyEl.open;
                if (!historyEl.open || state.history !== null || state.busy) return;
                try {
                    const store = await loadStore();
                    state.history = await store.loadHistory(dateStr);
                    state.historyError = '';
                } catch (err) {
                    state.history = [];
                    state.historyError = String(err?.code || '').includes('permission-denied')
                        ? 'History blocked by rules. Admin: publish updated rules.'
                        : 'Could not load History.';
                }
                render();
            });
        }
        bindActions();
        container.querySelector('[data-eod-lock]')?.addEventListener('click', () => {
            if (!state.busy) openLockSheet();
        });
        container.querySelector('[data-eod-reopen]')?.addEventListener('click', () => {
            if (!state.busy) openReopenSheet();
        });
        container.querySelector('[data-eod-submit]')?.addEventListener('click', () => {
            if (!state.busy) openSubmitSheet();
        });
    }

    // After a change: apply locally and re-match locally. No refetch.
    function afterChange(plan, result, notice) {
        state.transactions = deps.modify.applyPlanToLocal(
            state.transactions, result.plan || plan, result.createdTx || null);
        state.match = deps.matchDay({
            agentWiseSummary: aggregate.globalSummary,
            transactions: state.transactions, dateStr
        });
        if (state.history !== null && result.audit) {
            state.history = [result.audit, ...state.history.filter(h => h.key !== result.audit.key)];
        }
        state.notice = notice;
        state.error = '';
        render();
    }

    function sheetShell(title, sub, bodyHtml, confirmLabel, danger) {
        const back = document.createElement('div');
        back.className = 'eod-sheet-back';
        back.innerHTML = `<div class="eod-sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
            <h4>${escapeHtml(title)}</h4><div class="sub">${escapeHtml(sub)}</div>
            <div data-sheet-error></div>
            ${bodyHtml}
            <div class="eod-sheet-actions">
                <button type="button" data-sheet-cancel>Cancel</button>
                <button type="button" class="confirm${danger ? ' danger' : ''}" data-sheet-confirm>${escapeHtml(confirmLabel)}</button>
            </div>
        </div>`;
        // Append to <body>, not the tab: .tab-content has a transform
        // animation (forwards), making it the containing block for fixed
        // descendants — inside the tab the sheet renders at the bottom of
        // the full scroll height, off-screen, backdrop swallowing taps.
        document.querySelectorAll('.eod-sheet-back').forEach(el => el.remove());
        document.body.appendChild(back);
        const close = () => back.remove();
        back.querySelector('[data-sheet-cancel]').addEventListener('click', () => {
            if (!state.busy) close();
        });
        back.addEventListener('click', (e) => { if (e.target === back && !state.busy) close(); });
        const showError = (message) => {
            back.querySelector('[data-sheet-error]').innerHTML =
                `<div class="eod-sheet-error" role="alert">⚠ ${escapeHtml(message)}</div>`;
        };
        return { back, close, showError, confirmBtn: back.querySelector('[data-sheet-confirm]') };
    }

    function openSheet(action, row) {
        const M = deps.modify;
        const isErs = row.item === 'ERS';
        const candidates = action === 'add' ? [] : M.candidateTxs(row, state.transactions, dateStr);
        if (action !== 'add' && !candidates.length) {
            state.error = 'No app entry. Re-upload report.';
            state.notice = '';
            render();
            return;
        }
        let selected = action === 'modify' ? M.defaultModifyTx(row, candidates)
            : [...candidates].sort((a, b) => num(b.qty, 1) - num(a.qty, 1))[0] || null;
        const prefill = action === 'add' ? M.addPrefill(row)
            : action === 'modify' ? M.modifyPrefill(row, selected)
            : { qty: selected?.qty, amount: selected?.amount };
        let payment = 'Cash';
        const title = `${ACTION_LABEL[action]} · ${row.agent}`;
        const sub = `${row.item} · Report ${fmt(row.reportQty)} · ৳${fmt(row.reportAmount)} | App ${fmt(row.appQty)} · ৳${fmt(row.appAmount)}`;
        const entryPicker = candidates.length > 1
            ? `<div>${candidates.map(tx => `<label class="eod-entry">
                <input type="radio" name="eod-entry" value="${escapeHtml(tx.docId)}" ${selected && tx.docId === selected.docId ? 'checked' : ''}>
                <span>${escapeHtml(tx.time || '')} · ${fmt(tx.qty)} × ${escapeHtml(tx.name || row.item)} · ৳${fmt(tx.amount)} · ${escapeHtml(tx.payment || '')}</span>
            </label>`).join('')}</div>`
            : candidates.length === 1
                ? `<div class="sub">Entry: ${escapeHtml(selected.time || '')} · ${fmt(selected.qty)} × ${escapeHtml(selected.name || row.item)} · ৳${fmt(selected.amount)} · ${escapeHtml(selected.payment || '')}</div>`
                : '';
        const qtyField = action === 'delete' || isErs ? '' : `<label class="eod-field">Qty
            <input type="number" data-sheet-qty inputmode="numeric" min="1" step="1" value="${escapeHtml(prefill.qty)}"></label>`;
        const amountField = action === 'delete' ? '' : `<label class="eod-field">Amount (৳)
            <input type="number" data-sheet-amount inputmode="decimal" min="0" step="0.01" value="${escapeHtml(prefill.amount)}"></label>`;
        const payField = action === 'add' ? `<div class="eod-field">Payment
            <div class="eod-pay">
                <button type="button" data-sheet-pay="Cash" aria-pressed="true">Cash</button>
                <button type="button" data-sheet-pay="MFS" aria-pressed="false">MFS</button>
            </div></div>` : '';
        const warn = action === 'delete'
            ? '<div class="sub">Moves to Trash. Undo in History.</div>' : '';
        const { back, close, showError, confirmBtn } = sheetShell(title, sub,
            `${entryPicker}${warn}${qtyField}${amountField}${payField}
            <label class="eod-field">Reason (required)
                <input type="text" data-sheet-reason maxlength="120" placeholder="Short reason" autocomplete="off"></label>`,
            ACTION_LABEL[action], action === 'delete');
        back.querySelectorAll('[data-sheet-pay]').forEach(btn => {
            btn.addEventListener('click', () => {
                payment = btn.dataset.sheetPay;
                back.querySelectorAll('[data-sheet-pay]').forEach(b =>
                    b.setAttribute('aria-pressed', String(b === btn)));
            });
        });
        back.querySelectorAll('input[name="eod-entry"]').forEach(radio => {
            radio.addEventListener('change', () => {
                selected = candidates.find(tx => tx.docId === radio.value) || selected;
                if (action === 'modify' && selected) {
                    const p = M.modifyPrefill(row, selected);
                    const qEl = back.querySelector('[data-sheet-qty]');
                    const aEl = back.querySelector('[data-sheet-amount]');
                    if (qEl) qEl.value = p.qty;
                    if (aEl) aEl.value = p.amount;
                }
            });
        });
        confirmBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const reason = back.querySelector('[data-sheet-reason]').value;
            const reasonCheck = M.validateReason(reason);
            if (!reasonCheck.ok) { showError(reasonCheck.error); return; }
            const qty = Number(back.querySelector('[data-sheet-qty]')?.value);
            const amount = Number(back.querySelector('[data-sheet-amount]')?.value);
            const plan = action === 'add' ? M.planAdd({ row, qty, amount, payment })
                : action === 'modify' ? M.planModify({ row, tx: selected, qty, amount })
                : M.planDelete({ row, tx: selected });
            if (!plan.ok) { showError(plan.error); return; }
            state.busy = true;
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Saving…';
            try {
                const store = await loadStore();
                const result = await store.executePlan({
                    dateStr, row, match: state.match,
                    transactions: state.transactions,
                    snapshotState: state.snapshotState, locked: locked()
                }, plan, reason);
                state.busy = false;
                close();
                afterChange(plan, result, result.duplicate
                    ? 'Already saved · re-checked' : 'Saved · re-checked');
            } catch (err) {
                state.busy = false;
                confirmBtn.disabled = false;
                confirmBtn.textContent = ACTION_LABEL[action];
                showError(err.message || String(err));
            }
        });
    }

    function openUndoSheet(audit) {
        const { back, close, showError, confirmBtn } = sheetShell(
            `Undo · ${audit.agent}`,
            `${audit.item} · ${fmt(audit.before?.q)} · ৳${fmt(audit.before?.a)} → ${audit.after?.del ? 'Trash' : `${fmt(audit.after?.q)} · ৳${fmt(audit.after?.a)}`}`,
            `<label class="eod-field">Reason (optional)
                <input type="text" data-sheet-reason maxlength="120" placeholder="Undo" autocomplete="off"></label>`,
            'Undo', false);
        confirmBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const reason = back.querySelector('[data-sheet-reason]').value;
            state.busy = true;
            confirmBtn.disabled = true;
            confirmBtn.textContent = 'Saving…';
            try {
                const store = await loadStore();
                const result = await store.executeUndo({
                    dateStr, match: state.match,
                    transactions: state.transactions,
                    snapshotState: state.snapshotState, locked: locked()
                }, audit, reason);
                state.busy = false;
                close();
                afterChange(result.plan, result, 'Undone · re-checked');
            } catch (err) {
                state.busy = false;
                confirmBtn.disabled = false;
                confirmBtn.textContent = 'Undo';
                showError(err.message || String(err));
            }
        });
    }

    function openAcceptSheet(row) {
        const { back, close, showError, confirmBtn } = sheetShell(
            `Accept · ${row.agent}`,
            `${row.item} · Report ${fmt(row.reportQty)} · ৳${fmt(row.reportAmount)} | App ${fmt(row.appQty)} · ৳${fmt(row.appAmount)}`,
            `<label class="eod-field">Reason (required)
                <input type="text" data-sheet-reason maxlength="120" placeholder="Short reason" autocomplete="off"></label>`,
            'Accept', false);
        confirmBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const reason = back.querySelector('[data-sheet-reason]').value;
            state.busy = true; confirmBtn.disabled = true; confirmBtn.textContent = 'Saving…';
            try {
                const store = await loadLockStore();
                const result = await store.acceptVariance(
                    { dateStr, dayState: state.dayState }, row, reason);
                state.variances = result.variances;
                if (state.dayState) state.dayState = { ...state.dayState, variances: result.variances };
                state.busy = false; close();
                state.notice = 'Variance Accepted'; state.error = '';
                render();
            } catch (err) {
                state.busy = false; confirmBtn.disabled = false;
                confirmBtn.textContent = 'Accept';
                showError(err.message || String(err));
            }
        });
    }

    function openLockSheet() {
        const checklist = lockChecklist({
            match: state.match, proof, unmappedItems: aggregate.unmappedItems || [],
            variances: state.variances, dayState: state.dayState
        });
        if (!checklist.ok) {
            state.error = checklist.items.find(i => !i.ok)?.detail || 'Checklist incomplete.';
            render(); return;
        }
        const { close, showError, confirmBtn } = sheetShell(
            'Lock Day', `${dateStr} · Entries locked after this. Admin can reopen.`,
            `<div class="eod-check">${checklist.items.map(i =>
                `<div><span class="eod-ok">✓</span>${escapeHtml(i.label)}</div>`).join('')}</div>`,
            '🔒 Lock Day', false);
        confirmBtn.addEventListener('click', async () => {
            if (state.busy) return;
            state.busy = true; confirmBtn.disabled = true; confirmBtn.textContent = 'Locking…';
            try {
                const store = await loadLockStore();
                const result = await store.lockDay({
                    dateStr, match: state.match, aggregate, proof,
                    unmappedItems: aggregate.unmappedItems || [],
                    variances: state.variances, dayState: state.dayState
                });
                setDayState(result.dayState);
                state.busy = false; close();
                state.notice = result.alreadyLocked ? 'Already Locked' : 'Day Locked';
                state.error = '';
                render();
            } catch (err) {
                state.busy = false; confirmBtn.disabled = false;
                confirmBtn.textContent = '🔒 Lock Day';
                showError(err.message || String(err));
            }
        });
    }

    function openReopenSheet() {
        const hasSubmit = Boolean(state.dayState && state.dayState.submitId);
        const { back, close, showError, confirmBtn } = sheetShell(
            'Reopen Day',
            hasSubmit
                ? `${dateStr} · Sheet restored first, then entries can change.`
                : `${dateStr} · Entries can change again.`,
            `<label class="eod-field">Reason (required)
                <input type="text" data-sheet-reason maxlength="120" placeholder="Short reason" autocomplete="off"></label>`,
            'Reopen Day', false);
        confirmBtn.addEventListener('click', async () => {
            if (state.busy) return;
            const reason = back.querySelector('[data-sheet-reason]').value;
            state.busy = true; confirmBtn.disabled = true; confirmBtn.textContent = 'Saving…';
            try {
                let result;
                if (hasSubmit) {
                    const [, submitStore] = await loadSubmit();
                    result = await submitStore.reopenSubmittedDay(
                        { dateStr, dayState: state.dayState }, reason);
                } else {
                    const store = await loadLockStore();
                    result = await store.reopenDay(
                        { dateStr, dayState: state.dayState }, reason);
                }
                setDayState(result.dayState);
                state.busy = false; close();
                state.notice = hasSubmit ? 'Sheet Restored · Day Reopened' : 'Day Reopened';
                state.error = '';
                render();
            } catch (err) {
                state.busy = false; confirmBtn.disabled = false;
                confirmBtn.textContent = 'Reopen Day';
                showError(err.message || String(err));
            }
        });
    }

    // Final Submit: Sheet preview + checklist, then a second confirm
    // with the summary. Nothing is written before the second confirm.
    async function openSubmitSheet() {
        let submitModule;
        try {
            [submitModule] = await loadSubmit();
        } catch (err) {
            state.error = 'Final Submit could not load. Check connection.';
            state.notice = '';
            render();
            return;
        }
        const config = submitModule.endpointConfig(AppState);
        const version = submitModule.submitVersion(state.dayState);
        let handoverSummary = null;
        try {
            const [ho, hoStore] = await Promise.all([
                import('./handover.js'), import('./handover-store.js')]);
            const loaded = await hoStore.loadHandovers(dateStr);
            const expected = ho.expectedByAgent(state.transactions, dateStr);
            handoverSummary = ho.handoverSummary(
                loaded.records, ho.handoverRoster(loaded.rosterUsers || [], [...expected.values()]), loaded.finalCount);
        } catch (err) {
            handoverSummary = { ready: false, sheetHandovers: [],
                detail: 'Cash Handover could not load.' };
        }
        const { payload, errors: buildErrors, sheetUnmapped } =
            submitModule.buildSubmitPayload({
                dateStr, match: state.match, transactions: state.transactions, version, handoverSummary
            });
        const checklist = submitModule.submitChecklist({
            match: state.match, proof,
            unmappedItems: aggregate.unmappedItems || [],
            variances: state.variances, dayState: state.dayState, config, payload,
            payloadErrors: [...buildErrors, ...submitModule.validatePayload(payload)],
            sheetUnmapped, handoverSummary
        });
        const knownModels = [
            ...Object.values(AppState.globalCatalog || {}).map(i => i && i.name),
            ...(AppState.globalInventoryGroups || []),
            // Models created through Stock In on this device are known;
            // any other unknown model still warns below.
            ...customDeviceModelNames()
        ];
        const unknownDevices = submitModule.unknownDeviceModels(payload, knownModels);
        const unknownWarning = unknownDevices.length
            ? `<div class="eod-warn" role="alert">⚠ Unknown model: ${unknownDevices.map(escapeHtml).join(', ')} — profit wrong until Stock In.</div>`
            : '';
        const qtyRows = (items) => items.filter(i => i.qty > 0).map(i =>
            `<div>${escapeHtml(i.name)}<span class="src">${escapeHtml(i.source)}</span><span class="qty">${fmt(i.qty)}</span></div>`).join('')
            || '<div><span class="src">None</span></div>';
        const preview = `
            <div class="eod-check" style="margin:0 0 12px">${checklist.items.map(i =>
                `<div><span class="${i.ok ? 'eod-ok' : 'eod-bad'}">${i.ok ? '✓' : '⚠'}</span>
                ${escapeHtml(i.label)}${i.detail ? `<span class="detail">${escapeHtml(i.detail)}</span>` : ''}</div>`).join('')}
            </div>
            <div class="eod-preview" aria-label="Sheet preview">
                <h5>Products · Sheet tab ${escapeHtml(payload.tab)}</h5>${qtyRows(payload.products)}
                <h5>Services</h5>${qtyRows(payload.services)}
                <div>ERS Amount<span class="src">Report</span><span class="qty">৳${fmt(payload.ersAmount)}</span></div>
                ${payload.devices.length ? `<h5>Devices</h5>${payload.devices.map(d =>
                    `<div>${escapeHtml(d.item)}<span class="src">${escapeHtml(d.source)}</span><span class="qty">${fmt(d.qty)} × ৳${fmt(d.price)}</span></div>`).join('')}` : ''}
                <div><span class="src">Zero clears old Sheet values</span></div>
                <h5>Handovers</h5>${payload.handovers.length ? payload.handovers.map(h =>
                    `<div>${escapeHtml(h.name)}<span class="src">App</span><span class="qty">৳${fmt(h.amount)}</span></div>`).join('')
                    : '<div><span class="src">None</span></div>'}
            </div>`;
        const { back, close, showError, confirmBtn } = sheetShell(
            'Final Submit', `${dateStr} · Sheet tab ${payload.tab} will be replaced.`,
            `<div data-submit-body>${unknownWarning}${preview}</div>`, 'Continue', false);
        confirmBtn.disabled = !checklist.ok;
        let step = 1;
        confirmBtn.addEventListener('click', async () => {
            if (state.busy || !checklist.ok) return;
            if (step === 1) {
                step = 2;
                back.querySelector('[data-submit-body]').innerHTML = `
                    <div class="eod-preview">
                        <div>Products<span class="qty">${fmt(payload.totals.productQty)}</span></div>
                        <div>Services<span class="qty">${fmt(payload.totals.serviceQty)}</span></div>
                        <div>Deactivation<span class="src">Report</span><span class="qty">${fmt(payload.deactivationQty)}</span></div>
                        <div>My SIM<span class="src">App</span><span class="qty">${fmt(payload.mysimQty)}</span></div>
                        <div>ERS Amount<span class="qty">৳${fmt(payload.ersAmount)}</span></div>
                        <div>Devices<span class="src">App</span><span class="qty">${fmt(payload.totals.deviceQty)}</span></div>
                        <div>Handovers<span class="src">App</span><span class="qty">৳${fmt(payload.totals.handoverAmount)}</span></div>
                        <div>Accepted Variances<span class="qty">${fmt(state.variances.length)}</span></div>
                    </div>${unknownWarning}
                    <div class="sub">Locks day, writes Sheet, verifies. Admin can reopen.</div>`;
                confirmBtn.textContent = 'Final Submit';
                return;
            }
            state.busy = true; confirmBtn.disabled = true;
            confirmBtn.textContent = 'Submitting…';
            try {
                const [, submitStore] = await loadSubmit();
                const result = await submitStore.finalSubmit({
                    dateStr, match: state.match, aggregate, proof,
                    unmappedItems: aggregate.unmappedItems || [],
                    variances: state.variances, transactions: state.transactions,
                    dayState: state.dayState, handoverSummary
                });
                setDayState(result.dayState);
                state.busy = false; close();
                state.notice = result.alreadySubmitted
                    ? 'Already Submitted' : 'Submitted · Sheet Verified';
                state.error = '';
                render();
            } catch (err) {
                state.busy = false; confirmBtn.disabled = false;
                confirmBtn.textContent = 'Final Submit';
                showError(err.message || String(err));
                // A failed submit leaves the day locked; reflect that
                // behind the sheet so Cancel shows the true state.
                try {
                    const store = await loadLockStore();
                    const fresh = await store.loadDayState(dateStr);
                    if (fresh) setDayState(fresh);
                } catch (_) { /* error already shown; state refresh is best-effort */ }
                back.querySelector('[data-sheet-cancel]')
                    ?.addEventListener('click', () => render(), { once: true });
            }
        });
    }

    render();
}

async function readAgentWiseRows(file) {
    const name = String(file.name || '').toLowerCase();
    if (name.endsWith('.csv') || name.endsWith('.txt')) {
        const { parseCSV } = await import('./sales-core.js');
        return parseCSV(await file.text());
    }
    if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
        // Bundled SheetJS, lazy chunk — no CDN, works offline after first load.
        const XLSX = await import('xlsx');
        const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
        const rows = [];
        for (const sheetName of wb.SheetNames) {
            const sheetRows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: '' });
            rows.push(...sheetRows);
        }
        return rows;
    }
    throw new Error('Unsupported file. Use .xlsx, .xls or .csv.');
}

async function fetchDayTransactions(dateStr) {
    const reportPicker = document.getElementById('report-date-picker');
    if (reportPicker && formatToGBDate(reportPicker.value || getBusinessISODate()) === dateStr
        && Array.isArray(AppState.transactions)) {
        return AppState.transactions;
    }
    const [{ db }, { collection, query, where, getDocs }] = await Promise.all([
        import('../../config/firebase.js'),
        import('firebase/firestore')
    ]);
    const snap = await getDocs(query(collection(db, 'transactions'), where('dateStr', '==', dateStr)));
    return snap.docs.map(d => ({ ...d.data(), docId: d.id }));
}

export function initEodCard() {
    const root = document.getElementById('eod-reconciliation-root');
    if (!root) return;
    if (!isEodEnabled() || !canUseEod(AppState.currentUserRole)) {
        root.style.display = 'none';
        root.innerHTML = '';
        return;
    }
    if (root.dataset.eodInit === '1') { root.style.display = ''; return; }
    root.dataset.eodInit = '1';
    root.style.display = '';
    ensureStyles();
    root.innerHTML = `
        <div class="eod-card">
            <div class="eod-head"><h3>Day Close</h3></div>
            <ol class="eod-steps" aria-label="Steps">
                <li data-eod-step="1" aria-current="step">1 · Date</li>
                <li data-eod-step="2">2 · Report</li>
                <li data-eod-step="3">3 · Review</li>
            </ol>
            <div class="eod-controls">
                <input type="date" id="eod-date" aria-label="Date" value="${escapeHtml(getBusinessISODate())}">
                <label class="eod-upload">Upload Report
                    <input type="file" id="eod-file" accept=".xlsx,.xls,.csv" class="sr-only" style="position:absolute;opacity:0;width:1px;height:1px;">
                </label>
            </div>
            <div id="eod-day-state"></div>
            <div id="eod-result" aria-live="polite">
                <div class="eod-empty">No Report Loaded</div>
            </div>
        </div>`;
    const fileInput = root.querySelector('#eod-file');
    const result = root.querySelector('#eod-result');
    const setStep = (n) => root.querySelectorAll('[data-eod-step]').forEach(li => {
        const step = Number(li.dataset.eodStep);
        li.classList.toggle('done', step < n);
        if (step === n) li.setAttribute('aria-current', 'step');
        else li.removeAttribute('aria-current');
    });
    // Day state: 1 doc read per date, cached. Locked days show clearly
    // even before a report is uploaded. Read failure is shown, never
    // silently treated as unlocked for lock actions (store re-checks).
    const dayStateCache = new Map();
    const dayStateEl = root.querySelector('#eod-day-state');
    const showDayState = (dateStr, dayState) => {
        // Manager Tools row status (same read, no extra fetch).
        try {
            window.dispatchEvent(new CustomEvent('amolnama:day-close-status', {
                detail: { dateStr, label: dayState && dayState.state === 'submitted'
                    ? 'Submitted' : dayState && dayState.locked
                    ? 'Locked' : 'Not started' }
            }));
        } catch (_) { /* row keeps Not started */ }
        dayStateEl.innerHTML = dayState && dayState.state === 'submitted'
            ? `<div class="eod-submitted" role="status">✓ Submitted · ${escapeHtml(dateStr)}
                <span class="muted">${escapeHtml(dayState.by?.name || '')}</span></div>`
            : dayState && dayState.locked
                ? `<div class="eod-locked" role="status">🔒 Locked · ${escapeHtml(dateStr)}
                    <span class="muted">${escapeHtml(dayState.by?.name || '')}</span></div>` : '';
    };
    const loadDayStateFor = async (dateStr) => {
        if (dayStateCache.has(dateStr)) {
            showDayState(dateStr, dayStateCache.get(dateStr));
            return dayStateCache.get(dateStr);
        }
        try {
            const store = await import('./lock-store.js');
            const dayState = await store.loadDayState(dateStr);
            dayStateCache.set(dateStr, dayState);
            showDayState(dateStr, dayState);
            return dayState;
        } catch (err) {
            try {
                window.dispatchEvent(new CustomEvent('amolnama:day-close-status',
                    { detail: { dateStr, label: 'Check' } }));
            } catch (_) { /* row keeps Not started */ }
            dayStateEl.innerHTML = `<div class="eod-error" role="alert">⚠ ${escapeHtml(err.message || 'Could not load day state.')}</div>`;
            return null;
        }
    };
    loadDayStateFor(formatToGBDate(root.querySelector('#eod-date').value || getBusinessISODate()));
    root.querySelector('#eod-date').addEventListener('change', (e) => {
        setStep(2);
        loadDayStateFor(formatToGBDate(e.target.value || getBusinessISODate()));
    });
    const progress = (pct, label) => {
        result.innerHTML = `<div class="eod-progress" role="status">${escapeHtml(label)}
            <div class="bar" aria-hidden="true"><i style="width:${pct}%"></i></div></div>`;
    };
    fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        setStep(2);
        try {
            const isoDate = root.querySelector('#eod-date').value || getBusinessISODate();
            const dateStr = formatToGBDate(isoDate);
            progress(20, 'Reading report…');
            const [{ findHeaderAndIndices, aggregateFiles }, { matchDay }, modify, rows] = await Promise.all([
                import('./sales-core.js'),
                import('./matching.js'),
                import('./modify.js'),
                readAgentWiseRows(file)
            ]);
            progress(55, 'Calculating…');
            const found = findHeaderAndIndices(rows);
            if (!found) throw new Error('Invalid AgentWise report.');
            const records = rows.slice(found.dataStartIndex)
                .filter(r => r && r.some(c => String(c ?? '').trim() !== ''));
            const aggregate = aggregateFiles(
                [{ indices: found.indices, records, sourceRowCount: records.length }], {});
            const otherDates = (aggregate.allDates || []).filter(d => d !== isoDate);
            if (otherDates.length) {
                throw new Error(`Report date ${otherDates.join(', ')} · Selected ${isoDate}.`);
            }
            progress(80, 'Matching…');
            const [transactions, dayState] = await Promise.all([
                fetchDayTransactions(dateStr), loadDayStateFor(dateStr)
            ]);
            const match = matchDay({ agentWiseSummary: aggregate.globalSummary, transactions, dateStr });
            setStep(3);
            renderEodResult(result, {
                dateStr, aggregate, match, transactions,
                deps: { modify, matchDay }, dayState,
                onDayState: (next) => { dayStateCache.set(dateStr, next); showDayState(dateStr, next); }
            });
        } catch (err) {
            setStep(2);
            result.innerHTML = `<div class="eod-error" role="alert">⚠ ${escapeHtml(err.message || String(err))}</div>`;
        }
    });
}
