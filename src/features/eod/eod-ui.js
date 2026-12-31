// src/features/eod/eod-ui.js
// Phase 1 (read-only) EOD Reconciliation card in the Center tab.
// Hard rules (Eric, 2026-12-31):
// - Feature flag OFF = app exactly as today (renders nothing, no styles,
//   no listeners).
// - Read-only: no modify, no Final Submit, no Sheet write in Phase 1.
// - Raw AgentWise file is parsed on-device and never stored/uploaded.
// Flag: global/settings.eodReconciliation, or preview override (?eod=1 /
// localStorage amolnama_eod_preview=1).
//
// UI (eod-ui-professional): professional English only, visual-first —
// numbers, badges and status colour carry the meaning; details on tap.
// Phone-first 3-step flow, sticky summary, agent groups, filter + search,
// 48px targets, focus-visible, aria-live result region. Filtering
// re-renders only the list, never the whole card.
import { AppState } from '../../core/state.js';
import { escapeHtml, formatToGBDate, getBusinessISODate, num } from '../../utils/helpers.js';

export const EOD_ROLES = ['admin', 'manager', 'owner', 'center_manager'];

export function isEodEnabled(state = AppState, loc = (typeof window !== 'undefined' ? window.location : null),
    storage = (typeof window !== 'undefined' ? window.localStorage : null)) {
    if (state && state.eodReconciliation === true) return true;
    try {
        if (loc && new URLSearchParams(loc.search || '').get('eod') === '1') return true;
        if (storage && storage.getItem('amolnama_eod_preview') === '1') return true;
    } catch (_) { /* storage unavailable: flag stays off */ }
    return false;
}

export function canUseEod(role) {
    return EOD_ROLES.includes(String(role || '').toLowerCase());
}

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
    'app-only': { label: 'App only', severity: 'info' },
    'excluded-info': { label: 'Excluded', severity: 'muted' },
    'unmapped-agent': { label: 'Unknown agent', severity: 'bad' }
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

function statusBadge(status) {
    const meta = STATUS_META[status] || { label: status, severity: 'muted' };
    const mark = meta.severity === 'ok' ? '✓ ' : meta.severity === 'bad' || meta.severity === 'warn' ? '⚠ ' : '';
    return `<span class="eod-badge" style="color:${SEV_COLOR[meta.severity]}">${mark}${escapeHtml(meta.label)}</span>`;
}

function rowHtml(r) {
    const sev = severityOf(r.status);
    const delta = isDifference(r)
        ? `<span class="eod-delta" style="color:${SEV_COLOR[sev]}">${signed(r.qtyDelta)} · ৳${signed(r.amountDelta)}</span>`
        : '<span></span>';
    return `<div class="eod-row sev-${sev}">
        <span class="item">${escapeHtml(r.item)}</span>${statusBadge(r.status)}
        <span class="eod-nums">Report <b>${fmt(r.reportQty)}</b> · ৳${fmt(r.reportAmount)} &nbsp;|&nbsp; App <b>${fmt(r.appQty)}</b> · ৳${fmt(r.appAmount)}</span>${delta}
        ${r.note ? `<details class="eod-note"><summary>Details</summary>${escapeHtml(r.note)}</details>` : ''}
    </div>`;
}

function listHtml(rows, { filter, query }) {
    const visible = filterRows(rows, { filter, query });
    if (!visible.length) {
        return `<div class="eod-empty">${filter === 'diff' && !query ? '✓ All matched' : 'No results'}</div>`;
    }
    return groupRowsByAgent(visible).map(g => `
        <details class="eod-group" ${g.diffCount ? 'open' : ''}>
            <summary>${escapeHtml(g.agent)}
                <span class="count ${g.diffCount ? 'eod-bad' : 'eod-ok'}">${g.diffCount ? `⚠ ${g.diffCount}` : '✓'} · ${g.rows.length}</span>
            </summary>
            ${g.rows.map(rowHtml).join('')}
        </details>`).join('');
}

export function renderEodResult(container, { dateStr, aggregate, match }) {
    const proof = proofState(aggregate.recon || {});
    const diffs = match.differences || [];
    const rows = match.rows || [];
    const state = { filter: diffs.length ? 'diff' : 'all', query: '' };
    container.innerHTML = `
        <div class="eod-summary" role="status">
            <span class="big ${diffs.length ? 'eod-bad' : 'eod-ok'}">${diffs.length
                ? `⚠ ${diffs.length} difference${diffs.length === 1 ? '' : 's'}` : '✓ All matched'}</span>
            <span class="muted">${escapeHtml(dateStr)}</span>
        </div>
        <div class="eod-tiles">
            <div class="eod-tile"><strong class="${diffs.length ? 'eod-bad' : 'eod-ok'}">${diffs.length}</strong><span>Differences</span></div>
            <div class="eod-tile"><strong>${fmt(match.totals?.matchedCount)}</strong><span>Matched</span></div>
            <div class="eod-tile"><strong>৳${fmt(aggregate.recon?.reportGross)}</strong><span>Report gross</span></div>
        </div>
        ${(aggregate.unmappedItems || []).length
            ? `<div class="eod-error" role="alert">⚠ Unmapped: ${(aggregate.unmappedItems || []).map(escapeHtml).join(', ')}</div>` : ''}
        <details class="eod-fold">
            <summary>File check <span class="${proof.balanced ? 'eod-ok' : 'eod-bad'}">${proof.balanced ? '✓' : '⚠'}</span>
                <span class="muted">${fmt(proof.source)} rows</span><span class="chev">▾</span></summary>
            <div class="eod-proof">
                <div>Rows<strong>${fmt(proof.source)}</strong></div>
                <div>Counted<strong>${fmt(proof.counted)}</strong></div>
                <div>Duplicates<strong>${fmt(proof.dup)}</strong></div>
                <div>Skipped<strong>${fmt(proof.skipped)}</strong></div>
                <div>App sales<strong>৳${fmt(match.totals?.appSalesAmount)}</strong></div>
            </div>
        </details>
        <div class="eod-tools">
            <button type="button" class="eod-chip" data-eod-filter="diff" aria-pressed="${state.filter === 'diff'}">Differences ${diffs.length}</button>
            <button type="button" class="eod-chip" data-eod-filter="all" aria-pressed="${state.filter === 'all'}">All ${rows.length}</button>
            <button type="button" class="eod-chip" data-eod-filter="matched" aria-pressed="false">Matched ${fmt(match.totals?.matchedCount)}</button>
            <input type="search" class="eod-search" data-eod-search placeholder="Search" aria-label="Search agent or item">
        </div>
        <div data-eod-list>${listHtml(rows, state)}</div>
        ${(match.excluded || []).length ? `<details class="eod-fold">
            <summary>Excluded<span class="chev">▾</span></summary>
            <div class="eod-excluded">${(match.excluded || []).map(e => `${escapeHtml(e.item)} × ${fmt(e.reportQty)}`).join(' · ')}</div>
        </details>` : ''}
        <div class="eod-actions">
            <button type="button" disabled title="Phase 2">Modify</button>
            <button type="button" disabled title="Phase 4">Final Submit</button>
        </div>`;
    const list = container.querySelector('[data-eod-list]');
    const rerender = () => { list.innerHTML = listHtml(rows, state); };
    container.querySelectorAll('[data-eod-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
            state.filter = btn.dataset.eodFilter;
            container.querySelectorAll('[data-eod-filter]').forEach(b =>
                b.setAttribute('aria-pressed', String(b === btn)));
            rerender();
        });
    });
    let searchTimer;
    container.querySelector('[data-eod-search]').addEventListener('input', (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { state.query = e.target.value; rerender(); }, 120);
    });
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
            <div class="eod-head"><h3>Day Close</h3><span class="eod-tag">Read-only</span></div>
            <ol class="eod-steps" aria-label="Steps">
                <li data-eod-step="1" aria-current="step">1 · Date</li>
                <li data-eod-step="2">2 · Report</li>
                <li data-eod-step="3">3 · Review</li>
            </ol>
            <div class="eod-controls">
                <input type="date" id="eod-date" aria-label="Date" value="${escapeHtml(getBusinessISODate())}">
                <label class="eod-upload">Upload report
                    <input type="file" id="eod-file" accept=".xlsx,.xls,.csv" class="sr-only" style="position:absolute;opacity:0;width:1px;height:1px;">
                </label>
            </div>
            <div id="eod-result" aria-live="polite">
                <div class="eod-empty">No report loaded</div>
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
    root.querySelector('#eod-date').addEventListener('change', () => setStep(2));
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
            const [{ findHeaderAndIndices, aggregateFiles }, { matchDay }, rows] = await Promise.all([
                import('./sales-core.js'),
                import('./matching.js'),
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
                throw new Error(`Wrong date in report: ${otherDates.join(', ')}. Selected: ${isoDate}.`);
            }
            progress(80, 'Matching…');
            const transactions = await fetchDayTransactions(dateStr);
            const match = matchDay({ agentWiseSummary: aggregate.globalSummary, transactions, dateStr });
            setStep(3);
            renderEodResult(result, { dateStr, aggregate, match });
        } catch (err) {
            setStep(2);
            result.innerHTML = `<div class="eod-error" role="alert">⚠ ${escapeHtml(err.message || String(err))}</div>`;
        }
    });
}
