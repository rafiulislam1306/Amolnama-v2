// src/features/eod/eod-ui.js
// Phase 1 (read-only) EOD Reconciliation card in the Center tab.
// Hard rules (Eric, 2026-12-31):
// - Feature flag OFF = app exactly as today (this module renders nothing).
// - Read-only: no modify, no Final Submit, no Sheet write in Phase 1.
// - Raw AgentWise file is parsed on-device and never stored/uploaded.
// Flag sources: global/settings.eodReconciliation === true, or local
// preview override (?eod=1 or localStorage amolnama_eod_preview=1) so Eric
// can try it before the settings flag is ever turned on for staff.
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

function statusBadge(status) {
    const map = {
        matched: ['#15803d', 'Matched ✓'],
        'missing-entry': ['#b91c1c', 'Missing entry'],
        'extra-entry': ['#b91c1c', 'Extra entry'],
        'qty-diff': ['#b45309', 'Qty diff'],
        'amount-diff': ['#b45309', 'Amount diff'],
        'report-only': ['#0369a1', 'Report → Sheet'],
        'app-only': ['#0369a1', 'App only'],
        'excluded-info': ['#64748b', 'Excluded (info)'],
        'unmapped-agent': ['#b91c1c', 'Unmapped agent']
    };
    const [color, label] = map[status] || ['#64748b', status];
    return `<span style="color:${color};font-weight:700;font-size:0.78rem;">${escapeHtml(label)}</span>`;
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
    throw new Error('Only .xlsx / .xls / .csv AgentWise files are supported.');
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

export function renderEodResult(container, { dateStr, aggregate, match }) {
    const recon = aggregate.recon || {};
    const balanced = recon.sourceRows === (recon.countedRows + recon.duplicateRows + recon.skippedRows);
    const diffs = match.differences || [];
    const rowsHtml = (match.rows || []).map(r => `
        <div style="display:grid;grid-template-columns:1.2fr 1.4fr 0.8fr 0.8fr 1fr;gap:6px;padding:7px 0;border-bottom:1px solid var(--border-color);font-size:0.85rem;align-items:center;">
            <span style="font-weight:700;">${escapeHtml(r.agent)}</span>
            <span>${escapeHtml(r.item)}</span>
            <span title="AgentWise">R: ${fmt(r.reportQty)} / ৳${fmt(r.reportAmount)}</span>
            <span title="Amolnama">A: ${fmt(r.appQty)} / ৳${fmt(r.appAmount)}</span>
            <span>${statusBadge(r.status)}${r.note ? `<div style="font-size:0.72rem;color:var(--text-secondary);">${escapeHtml(r.note)}</div>` : ''}</span>
        </div>`).join('');
    const excludedHtml = (match.excluded || []).length ? `
        <div style="margin-top:12px;font-size:0.82rem;color:var(--text-secondary);">
            <strong>Excluded (info only, Eric's rule):</strong>
            ${(match.excluded || []).map(e => `${escapeHtml(e.item)} × ${fmt(e.reportQty)}`).join(' · ')}
        </div>` : '';
    container.innerHTML = `
        <div style="margin-top:14px;">
            <div style="display:flex;flex-wrap:wrap;gap:8px;font-size:0.85rem;">
                <span>📄 Rows: <strong>${fmt(recon.sourceRows)}</strong></span>
                <span>Counted: <strong>${fmt(recon.countedRows)}</strong></span>
                <span>Duplicate (once): <strong>${fmt(recon.duplicateRows)}</strong></span>
                <span>Skipped: <strong>${fmt(recon.skippedRows)}</strong></span>
                <span>Report gross: <strong>৳${fmt(recon.reportGross)}</strong></span>
                <span style="color:${balanced ? '#15803d' : '#b91c1c'};font-weight:800;">${balanced ? 'File proof balanced ✓' : '⚠ File proof NOT balanced'}</span>
            </div>
            <div style="margin-top:8px;font-size:0.9rem;">
                ${diffs.length === 0
                    ? '<strong style="color:#15803d;">Difference nai — sob matched ✓</strong>'
                    : `<strong style="color:#b91c1c;">${diffs.length} difference</strong> — niche agent onujayi dekho.`}
                <span style="color:var(--text-secondary);">Date: ${escapeHtml(dateStr)} · Matched: ${fmt(match.totals?.matchedCount)} · App sales: ৳${fmt(match.totals?.appSalesAmount)}</span>
            </div>
            ${(aggregate.unmappedItems || []).length ? `<div style="margin-top:8px;color:#b45309;font-weight:700;font-size:0.85rem;">⚠ Unmapped item: ${(aggregate.unmappedItems || []).map(escapeHtml).join(', ')}</div>` : ''}
            <div style="margin-top:10px;">${rowsHtml || '<div style="color:var(--text-secondary);">No rows.</div>'}</div>
            ${excludedHtml}
            <div style="display:flex;gap:8px;margin-top:16px;flex-wrap:wrap;">
                <button type="button" disabled title="Phase 2" style="min-height:44px;padding:10px 16px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-secondary);font-weight:700;opacity:0.6;">Modify (Phase 2)</button>
                <button type="button" disabled title="Phase 4" style="min-height:44px;padding:10px 16px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-secondary);font-weight:700;opacity:0.6;">Final Submit → Sheet (Phase 4)</button>
            </div>
            <div style="margin-top:8px;font-size:0.78rem;color:var(--text-secondary);">Phase 1 read-only: kichu modify/submit hobe na. Raw file save hoy na.</div>
        </div>`;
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
    root.innerHTML = `
        <div style="background:var(--surface-color);border:1px solid var(--border-color);border-radius:16px;padding:16px;margin-bottom:24px;box-shadow:0 2px 8px rgba(0,0,0,0.02);">
            <h3 style="font-size:1.15rem;font-weight:800;color:var(--text-primary);margin:0 0 4px 0;">🌙 Day Close / EOD Reconciliation</h3>
            <div style="font-size:0.85rem;color:var(--text-secondary);margin-bottom:12px;">AgentWise report feed koro — app entry-r sathe auto cross-check hobe. <strong>Phase 1: read-only.</strong></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                <input type="date" id="eod-date" aria-label="EOD date" value="${escapeHtml(getBusinessISODate())}"
                    style="min-height:44px;font-size:16px;padding:8px 10px;border-radius:12px;border:1px solid var(--border-color);background:var(--surface-color);color:var(--text-primary);">
                <label style="min-height:44px;display:inline-flex;align-items:center;padding:10px 16px;border-radius:12px;background:#15803d;color:#fff;font-weight:800;cursor:pointer;">
                    📄 AgentWise file dao
                    <input type="file" id="eod-file" accept=".xlsx,.xls,.csv" style="display:none;">
                </label>
            </div>
            <div id="eod-result" aria-live="polite"></div>
        </div>`;
    const fileInput = root.querySelector('#eod-file');
    const result = root.querySelector('#eod-result');
    fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        result.innerHTML = '<div style="margin-top:12px;color:var(--text-secondary);">⏳ Cross-check cholche…</div>';
        try {
            const isoDate = root.querySelector('#eod-date').value || getBusinessISODate();
            const dateStr = formatToGBDate(isoDate);
            const [{ findHeaderAndIndices, aggregateFiles }, { matchDay }] = await Promise.all([
                import('./sales-core.js'),
                import('./matching.js')
            ]);
            const rows = await readAgentWiseRows(file);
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
            const transactions = await fetchDayTransactions(dateStr);
            const match = matchDay({ agentWiseSummary: aggregate.globalSummary, transactions, dateStr });
            renderEodResult(result, { dateStr, aggregate, match });
        } catch (err) {
            result.innerHTML = `<div style="margin-top:12px;color:#b91c1c;font-weight:700;">⚠ ${escapeHtml(err.message || String(err))}</div>
                <div style="font-size:0.82rem;color:var(--text-secondary);">Kichu change hoyni — abar try koro.</div>`;
        }
    });
}
