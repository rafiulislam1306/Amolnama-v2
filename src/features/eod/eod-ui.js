// src/features/eod/eod-ui.js
// Phase 1 (read-only) EOD Reconciliation card in the Center tab.
// Hard rules (Eric, 2026-12-31):
// - Feature flag OFF = app exactly as today (this module renders nothing,
//   injects no styles, adds no listeners).
// - Read-only: no modify, no Final Submit, no Sheet write in Phase 1.
// - Raw AgentWise file is parsed on-device and never stored/uploaded.
// Flag sources: global/settings.eodReconciliation === true, or local
// preview override (?eod=1 or localStorage amolnama_eod_preview=1) so Eric
// can try it before the settings flag is ever turned on for staff.
//
// UI (eod-ui-optimize): phone-first 3-step flow (Date → File → Result),
// sticky summary bar, agent-grouped difference list with severity colours,
// All / Difference / Matched filter + search, staged progress, Bangla+
// English labels, 44px+ targets, focus-visible, aria-live result region.
// Filtering/searching re-renders only the list, never the whole card.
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
    matched: { label: 'Matched ✓', bn: 'Mileche', severity: 'ok' },
    'missing-entry': { label: 'Missing entry', bn: 'App-e entry nai', severity: 'bad' },
    'extra-entry': { label: 'Extra entry', bn: 'Report-e nai', severity: 'bad' },
    'qty-diff': { label: 'Qty diff', bn: 'Quantity mile na', severity: 'warn' },
    'amount-diff': { label: 'Amount diff', bn: 'Taka mile na', severity: 'warn' },
    'report-only': { label: 'Report → Sheet', bn: 'Report theke sheet-e', severity: 'info' },
    'app-only': { label: 'App only', bn: 'Sudhu app-e', severity: 'info' },
    'excluded-info': { label: 'Excluded (info)', bn: 'Bad deya', severity: 'muted' },
    'unmapped-agent': { label: 'Unmapped agent', bn: 'Agent chena jayni', severity: 'bad' }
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

// Group rows by agent, differences first inside each group; agents with
// differences sort before fully-matched agents so problems are seen first.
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
.eod-card h3{font-size:1.15rem;font-weight:800;margin:0 0 4px}
.eod-sub{font-size:.85rem;color:var(--text-secondary);margin-bottom:12px}
.eod-steps{display:flex;gap:6px;margin:0 0 14px;padding:0;list-style:none}
.eod-steps li{flex:1;text-align:center;font-size:.78rem;font-weight:700;color:var(--text-secondary);padding:8px 2px;border-radius:10px;background:var(--background-color,transparent);border:1px solid var(--border-color)}
.eod-steps li[aria-current="step"]{color:#fff;background:#15803d;border-color:#15803d}
.eod-steps li.done{color:#15803d;border-color:#15803d}
.eod-controls{display:flex;gap:8px;flex-wrap:wrap;align-items:stretch}
.eod-controls input[type="date"]{min-height:48px;font-size:16px;padding:8px 10px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);flex:1;min-width:150px}
.eod-upload{min-height:48px;display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:10px 18px;border-radius:12px;background:#15803d;color:#fff;font-weight:800;cursor:pointer;flex:1;min-width:170px}
.eod-upload:focus-within{outline:3px solid #15803d;outline-offset:2px}
.eod-card button:focus-visible,.eod-card input:focus-visible,.eod-card summary:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.eod-progress{margin-top:14px;font-size:.9rem;color:var(--text-secondary)}
.eod-progress .bar{height:8px;border-radius:99px;background:var(--border-color);overflow:hidden;margin-top:8px}
.eod-progress .bar i{display:block;height:100%;background:#15803d;border-radius:99px;transition:width .25s ease}
.eod-error{margin-top:14px;border:1px solid #b91c1c;border-radius:12px;padding:12px;color:#b91c1c;font-weight:700}
.eod-error small{display:block;margin-top:4px;color:var(--text-secondary);font-weight:400}
.eod-summary{position:sticky;top:0;z-index:5;margin:14px -16px 0;padding:10px 16px;background:var(--surface-color);border-top:1px solid var(--border-color);border-bottom:1px solid var(--border-color);display:flex;flex-wrap:wrap;gap:6px 14px;font-size:.88rem;align-items:center}
.eod-summary .big{font-size:1rem;font-weight:800}
.eod-ok{color:#15803d}.eod-bad{color:#b91c1c}.eod-warn{color:#b45309}
.eod-proof{display:grid;grid-template-columns:repeat(auto-fit,minmax(105px,1fr));gap:8px;margin-top:12px}
.eod-proof div{border:1px solid var(--border-color);border-radius:12px;padding:9px 10px;font-size:.78rem;color:var(--text-secondary)}
.eod-proof strong{display:block;font-size:1rem;color:var(--text-primary)}
.eod-tools{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;align-items:center}
.eod-chip{min-height:44px;padding:8px 14px;border-radius:99px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);font-weight:700;cursor:pointer}
.eod-chip[aria-pressed="true"]{background:#15803d;color:#fff;border-color:#15803d}
.eod-search{min-height:44px;font-size:16px;flex:1;min-width:150px;padding:8px 12px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary)}
.eod-group{margin-top:12px;border:1px solid var(--border-color);border-radius:14px;overflow:hidden}
.eod-group>summary{min-height:48px;display:flex;align-items:center;gap:8px;padding:10px 14px;font-weight:800;cursor:pointer;list-style:none}
.eod-group>summary::-webkit-details-marker{display:none}
.eod-group .count{margin-left:auto;font-size:.8rem;font-weight:700}
.eod-row{display:grid;grid-template-columns:1fr auto;gap:2px 10px;padding:10px 14px;border-top:1px solid var(--border-color);border-left:5px solid var(--border-color);font-size:.88rem}
.eod-row.sev-bad{border-left-color:#b91c1c}.eod-row.sev-warn{border-left-color:#b45309}
.eod-row.sev-ok{border-left-color:#15803d}.eod-row.sev-info{border-left-color:#0369a1}
.eod-row .item{font-weight:700}
.eod-row .nums{color:var(--text-secondary);font-size:.82rem}
.eod-badge{font-weight:800;font-size:.78rem;white-space:nowrap;text-align:right}
.eod-badge small{display:block;font-weight:600;color:var(--text-secondary)}
.eod-note{grid-column:1/-1;font-size:.76rem;color:var(--text-secondary)}
.eod-empty{margin-top:14px;text-align:center;color:var(--text-secondary);padding:22px 10px;border:1px dashed var(--border-color);border-radius:14px}
.eod-excluded{margin-top:12px;font-size:.82rem;color:var(--text-secondary)}
.eod-actions{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap}
.eod-actions button{min-height:48px;padding:10px 16px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-secondary);font-weight:700;opacity:.6;flex:1;min-width:150px}
.eod-foot{margin-top:8px;font-size:.78rem;color:var(--text-secondary)}
@media (prefers-reduced-motion:reduce){.eod-progress .bar i{transition:none}}
`;
function ensureStyles() {
    if (document.getElementById('eod-styles')) return;
    const style = document.createElement('style');
    style.id = 'eod-styles';
    style.textContent = EOD_CSS;
    document.head.appendChild(style);
}

function statusBadge(status) {
    const meta = STATUS_META[status] || { label: status, bn: '', severity: 'muted' };
    const color = { ok: '#15803d', bad: '#b91c1c', warn: '#b45309', info: '#0369a1', muted: '#64748b' }[meta.severity];
    return `<span class="eod-badge" style="color:${color}">${escapeHtml(meta.label)}${meta.bn ? `<small>${escapeHtml(meta.bn)}</small>` : ''}</span>`;
}

function rowHtml(r) {
    const sev = severityOf(r.status);
    const delta = isDifference(r)
        ? `<div class="nums">Difference: qty ${signed(r.qtyDelta)} · ৳${signed(r.amountDelta)}</div>` : '';
    return `<div class="eod-row sev-${sev}">
        <span class="item">${escapeHtml(r.item)}</span>${statusBadge(r.status)}
        <span class="nums">Report: ${fmt(r.reportQty)} / ৳${fmt(r.reportAmount)} &nbsp;·&nbsp; App: ${fmt(r.appQty)} / ৳${fmt(r.appAmount)}</span><span></span>
        ${delta}${r.note ? `<div class="eod-note">${escapeHtml(r.note)}</div>` : ''}
    </div>`;
}

function listHtml(rows, { filter, query }) {
    const visible = filterRows(rows, { filter, query });
    if (!visible.length) {
        return `<div class="eod-empty">${filter === 'diff'
            ? '🎉 Difference nai — sob matched ✓'
            : 'Kichu paoa jayni — search/filter bodle dekho.'}</div>`;
    }
    return groupRowsByAgent(visible).map(g => `
        <details class="eod-group" ${g.diffCount ? 'open' : ''}>
            <summary>${escapeHtml(g.agent)}
                <span class="count ${g.diffCount ? 'eod-bad' : 'eod-ok'}">${g.diffCount ? `${g.diffCount} difference` : 'Sob matched ✓'} · ${g.rows.length} item</span>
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
                ? `⚠ ${diffs.length} difference` : '✓ Difference nai — sob matched'}</span>
            <span>Date: <strong>${escapeHtml(dateStr)}</strong></span>
            <span>Matched: <strong>${fmt(match.totals?.matchedCount)}</strong></span>
            <span>Report gross: <strong>৳${fmt(aggregate.recon?.reportGross)}</strong></span>
            <span>App sales: <strong>৳${fmt(match.totals?.appSalesAmount)}</strong></span>
        </div>
        <div class="eod-proof" aria-label="File proof">
            <div>File rows<strong>${fmt(proof.source)}</strong></div>
            <div>Counted<strong>${fmt(proof.counted)}</strong></div>
            <div>Duplicate (once)<strong>${fmt(proof.dup)}</strong></div>
            <div>Skipped<strong>${fmt(proof.skipped)}</strong></div>
            <div>File proof<strong class="${proof.balanced ? 'eod-ok' : 'eod-bad'}">${proof.balanced ? 'Balanced ✓' : 'NOT balanced ⚠'}</strong></div>
        </div>
        ${(aggregate.unmappedItems || []).length
            ? `<div class="eod-error">⚠ Unmapped item: ${(aggregate.unmappedItems || []).map(escapeHtml).join(', ')}<small>Ei item mapping-e nai — check koro.</small></div>` : ''}
        <div class="eod-tools">
            <button type="button" class="eod-chip" data-eod-filter="diff" aria-pressed="${state.filter === 'diff'}">Difference (${diffs.length})</button>
            <button type="button" class="eod-chip" data-eod-filter="all" aria-pressed="${state.filter === 'all'}">Sob (${rows.length})</button>
            <button type="button" class="eod-chip" data-eod-filter="matched" aria-pressed="false">Matched (${fmt(match.totals?.matchedCount)})</button>
            <input type="search" class="eod-search" data-eod-search placeholder="Agent / item khujo…" aria-label="Search agent or item">
        </div>
        <div data-eod-list>${listHtml(rows, state)}</div>
        ${(match.excluded || []).length ? `<div class="eod-excluded"><strong>Excluded (info only, Eric's rule):</strong>
            ${(match.excluded || []).map(e => `${escapeHtml(e.item)} × ${fmt(e.reportQty)}`).join(' · ')}</div>` : ''}
        <div class="eod-actions">
            <button type="button" disabled title="Phase 2">Modify (Phase 2)</button>
            <button type="button" disabled title="Phase 4">Final Submit → Sheet (Phase 4)</button>
        </div>
        <div class="eod-foot">Phase 1 read-only: kichu modify/submit hobe na. Raw file save hoy na, customer number dekha/save hoy na.</div>`;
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
    throw new Error('Sudhu .xlsx / .xls / .csv AgentWise file cholbe.');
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
            <h3>🌙 Day Close / EOD Reconciliation</h3>
            <div class="eod-sub">AgentWise report feed koro — app entry-r sathe auto cross-check hobe. <strong>Phase 1: read-only.</strong></div>
            <ol class="eod-steps" aria-label="EOD steps">
                <li data-eod-step="1" aria-current="step">1 · Date</li>
                <li data-eod-step="2">2 · File dao</li>
                <li data-eod-step="3">3 · Result</li>
            </ol>
            <div class="eod-controls">
                <input type="date" id="eod-date" aria-label="EOD date" value="${escapeHtml(getBusinessISODate())}">
                <label class="eod-upload">📄 AgentWise file dao
                    <input type="file" id="eod-file" accept=".xlsx,.xls,.csv" class="sr-only" style="position:absolute;opacity:0;width:1px;height:1px;">
                </label>
            </div>
            <div id="eod-result" aria-live="polite">
                <div class="eod-empty">Date select kore AgentWise file dao — difference thakle ekhane agent onujayi dekhabe.</div>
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
        result.innerHTML = `<div class="eod-progress" role="status">⏳ ${escapeHtml(label)}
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
            progress(20, 'File porchi…');
            const [{ findHeaderAndIndices, aggregateFiles }, { matchDay }, rows] = await Promise.all([
                import('./sales-core.js'),
                import('./matching.js'),
                readAgentWiseRows(file)
            ]);
            progress(55, 'Report hisab korchi…');
            const found = findHeaderAndIndices(rows);
            if (!found) throw new Error('AgentWise header paoa jayni — file-ta thik ache kina dekho.');
            const records = rows.slice(found.dataStartIndex)
                .filter(r => r && r.some(c => String(c ?? '').trim() !== ''));
            const aggregate = aggregateFiles(
                [{ indices: found.indices, records, sourceRowCount: records.length }], {});
            const otherDates = (aggregate.allDates || []).filter(d => d !== isoDate);
            if (otherDates.length) {
                throw new Error(`File-e onno date ache (${otherDates.join(', ')}) — selected date ${isoDate}. Thik date-er file dao.`);
            }
            progress(80, 'App entry-r sathe milacchi…');
            const transactions = await fetchDayTransactions(dateStr);
            const match = matchDay({ agentWiseSummary: aggregate.globalSummary, transactions, dateStr });
            setStep(3);
            renderEodResult(result, { dateStr, aggregate, match });
        } catch (err) {
            setStep(2);
            result.innerHTML = `<div class="eod-error" role="alert">⚠ ${escapeHtml(err.message || String(err))}
                <small>Kichu change hoyni — thik file/date diye abar try koro.</small></div>`;
        }
    });
}
