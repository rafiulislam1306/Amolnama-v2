import { normalizeRole } from '../../utils/roles.js';
// Cash Handover card — Center V4 group 1, closed by default.
// Agent: declare actual Cash+MFS. Manager/Owner/Admin: approve or
// correct each agent (tap name), enter final count. One clean card.
// No prompt dialogs, no diagnostic line, no extra reads.
import { AppState } from '../../core/state.js';
import { escapeHtml, getStrictDate, num } from '../../utils/helpers.js';
import {
    canApproveHandover, expectedByAgent, handoverRoster, handoverSummary
} from './handover.js';

const fmt = (n) => num(n).toLocaleString('en-US', { maximumFractionDigits: 2 });

// Closed header (V4 preview): manager sees progress + waiting
// count; agent sees own status. Progress bar fills the same way.
export function handoverHeader({ manager = false, done = 0, total = 0,
    ready = false, mineStatus = '' } = {}) {
    const waiting = Math.max(0, total - done);
    if (manager) {
        return {
            summary: `${done}/${total} approved`,
            subtitle: ready ? 'Ready'
                : waiting ? `Waiting: ${waiting} agent${waiting === 1 ? '' : 's'}`
                : 'Final count missing',
            percent: total ? Math.round((done / total) * 100) : 0
        };
    }
    const approved = ['approved', 'corrected'].includes(mineStatus);
    return {
        summary: approved ? '✓ Approved'
            : mineStatus === 'declared' ? 'Declared' : 'Pending',
        subtitle: 'Your handover',
        percent: approved ? 100 : mineStatus === 'declared' ? 50 : 0
    };
}
let storePromise = null;
const loadStore = () => storePromise || (storePromise = import('./handover-store.js').catch(err => { storePromise = null; throw err; }));

const STYLE = `<style>
.ho-card{background:var(--surface-color);border:1px solid var(--border-color);border-radius:24px;padding:0;margin-bottom:104px;overflow:hidden;box-shadow:0 8px 24px rgba(23,54,84,.07),0 1px 3px rgba(23,54,84,.05);box-sizing:border-box}
.ho-card.embedded{margin-bottom:13px}
.ho-prog-row{display:flex;justify-content:flex-end;padding:14px 16px 4px}
.ho-head{width:100%;min-height:66px;display:flex;align-items:center;gap:10px;background:none;border:0;padding:15px 18px 13px;cursor:pointer;color:var(--text-primary);text-align:left;font:inherit;box-sizing:border-box}
.ho-head-text{min-width:0}
.ho-head h3{margin:0;font-size:1.09rem;font-weight:850;letter-spacing:-.015em}
.ho-sub{display:block;color:var(--text-secondary);font-weight:650;font-size:.8rem;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ho-prog{margin-left:auto;font-weight:800;white-space:nowrap;font-size:.84rem;color:var(--text-secondary);text-align:right;background:var(--bg-color);border:1px solid var(--hairline,var(--border-color));padding:6px 10px;border-radius:999px;font-variant-numeric:tabular-nums}
.ho-chev{color:#94a3b8;display:inline-flex;width:18px;height:18px;flex:none;transition:transform .2s ease}
.ho-head[aria-expanded="true"] .ho-chev{transform:rotate(180deg)}
.ho-head:focus-visible{outline:3px solid #15803d;outline-offset:-3px}
.ho-bar{height:5px;background:var(--bg-color,#eef2f7);border-radius:99px;margin:0 18px 16px;overflow:hidden}
.ho-bar i{display:block;height:100%;background:#16a34a;border-radius:99px;transition:width .25s ease}
.ho-body{border-top:1px solid var(--hairline,var(--border-color));padding:6px 18px 16px}
.ho-alerts{padding:0 16px 14px}
.ho-row{display:flex;align-items:center;gap:12px;min-height:52px;padding:10px 2px;border-bottom:1px solid var(--border-color)}
.ho-name{font-weight:700;background:none;border:0;padding:6px 0;color:var(--text-primary);font:inherit;text-align:left;cursor:pointer;min-height:44px}
.ho-amt{margin-left:auto;color:var(--text-secondary);font-weight:700;white-space:nowrap}
.ho-approve{min-height:40px;border:0;border-radius:10px;background:#15803d;color:#fff;padding:0 14px;font-weight:800;cursor:pointer}
.ho-done{color:#15803d;font-weight:800}
.ho-pending{color:#94a3b8;font-weight:700;font-size:.85rem}
.ho-sec{border-top:1px solid var(--border-color);padding-top:12px;margin-top:4px}
.ho-sec h4{margin:0 0 8px;font-size:.95rem}
.ho-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}
.ho-field{display:block;min-width:0;font-size:.8rem;font-weight:700;color:var(--text-secondary)}
.ho-field input{display:block;width:100%;min-height:48px;border-radius:13px;font-size:16px;margin-top:5px;padding:8px 12px;border-radius:12px;border:1.5px solid var(--border-color);background:var(--bg-color,#fff);color:var(--text-primary);box-sizing:border-box}
.ho-field input:focus{outline:2px solid #15803d;outline-offset:1px}
.ho-primary{display:block;width:100%;min-height:50px;margin-top:14px;border:0;border-radius:14px;box-shadow:0 8px 18px rgba(21,128,61,.22);background:#15803d;color:#fff;font-weight:800;font-size:1rem;cursor:pointer}
.ho-primary:disabled{opacity:.45}
.ho-sheet{border:1px solid #15803d;border-radius:14px;padding:12px;margin:4px 0 10px}
.ho-sheet h4{margin:0 0 8px;font-size:.95rem}
.ho-actions{display:flex;gap:8px;margin-top:8px}
.ho-actions .ho-primary{margin-top:0;flex:1}
.ho-cancel{flex:1;min-height:50px;border:1px solid var(--border-color);border-radius:12px;background:none;color:var(--text-primary);font-weight:700;cursor:pointer}
.ho-ready{margin-top:8px;text-align:center;font-weight:800;color:#b45309;font-size:.9rem}
.ho-ready.ok{color:#15803d}
.ho-error{background:#fef2f2;color:#b91c1c;border-radius:10px;padding:9px 12px;margin-top:8px;font-weight:700;font-size:.9rem}
.ho-notice{background:#f0fdf4;color:#15803d;border-radius:10px;padding:9px 12px;margin-top:8px;font-weight:700;font-size:.9rem}
</style>`;

export function initHandoverCard({ embedded = false, startClosed = false } = {}) {
    const root = document.getElementById('cash-handover-root');
    if (!root || !AppState.currentUser || AppState.isApproved === false) return;
    const dateStr = getStrictDate();
    const me = {
        uid: AppState.realUser?.uid || AppState.currentUser.uid,
        name: AppState.userNickname || AppState.userDisplayName || 'Me',
        role: normalizeRole(AppState.currentUserRole)
    };
    const manager = canApproveHandover(me.role);
    let records = [], finalCount = null, rosterUsers = [], rosterError = '';
    let busy = false, error = '', notice = '', sheetRow = -1, showFinalReason = false;
    // Prominent Center-top card: closed by default, own header toggle.
    let cardOpen = embedded && !startClosed;
    const draft = {}; // typed values survive re-render
    const expected = expectedByAgent(AppState.transactions || [], dateStr);
    const mineExpected = [...expected.values()]
        .find(r => r.name === me.name && (r.uids || [r.uid]).includes(me.uid))
        || [...expected.values()].find(r => (r.uids || [r.uid]).includes(me.uid))
        || { uid: me.uid, uids: [me.uid], name: me.name, expectedCash: 0, expectedMfs: 0 };
    const summary = () => handoverSummary(records, handoverRoster(rosterUsers, [...expected.values()]), finalCount);
    const rowFor = (uid) => summary().rows.find(r => r.name === me.name && (r.uids || [r.uid]).includes(uid))
        || summary().rows.find(r => (r.uids || [r.uid]).includes(uid));

    const chevron = '<span class="ho-chev" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>';
    const capture = () => root.querySelectorAll('[data-ho-draft]').forEach(el => { draft[el.dataset.hoDraft] = el.value; });
    const dv = (k, fallback = '') => escapeHtml(draft[k] ?? fallback ?? '');

    function sheetHtml(r, ri) {
        if (sheetRow !== ri) return '';
        return `<div class="ho-sheet" role="group" aria-label="Received amount from ${escapeHtml(r.name)}">
            <h4>${escapeHtml(r.name)}</h4>
            <div class="ho-grid">
                <label class="ho-field">Cash (৳)<input type="number" data-ho-draft="sheet-cash" inputmode="decimal" min="0" step="0.01" value="${dv('sheet-cash', r.declaredCash ?? '')}" placeholder="Actual amount"></label>
                <label class="ho-field">MFS (৳)<input type="number" data-ho-draft="sheet-mfs" inputmode="decimal" min="0" step="0.01" value="${dv('sheet-mfs', r.declaredMfs ?? 0)}" placeholder="Actual amount"></label>
            </div>
            <label class="ho-field">Reason<input type="text" data-ho-draft="sheet-reason" maxlength="120" value="${dv('sheet-reason')}" placeholder="Short reason"></label>
            <div class="ho-actions">
                <button type="button" class="ho-primary" data-ho-sheet-save="${ri}" ${busy ? 'disabled' : ''}>Save</button>
                <button type="button" class="ho-cancel" data-ho-sheet-cancel ${busy ? 'disabled' : ''}>Cancel</button>
            </div></div>`;
    }

    function render() {
        capture();
        const s = summary();
        const mine = rowFor(me.uid);
        const done = s.rows.filter(r => ['approved', 'corrected'].includes(r.status)).length;
        const waiting = s.rows.length - done;
        const header = handoverHeader({ manager, done,
            total: s.rows.length, ready: s.ready, mineStatus: mine?.status });
        const summaryText = header.summary;
        const rows = manager ? s.rows.map((r, ri) => {
            const amount = r.receivedCash ?? r.declaredCash;
            const action = ['approved', 'corrected'].includes(r.status)
                ? '<span class="ho-done" aria-label="Approved">✓</span>'
                : r.status === 'declared'
                    ? `<button type="button" class="ho-approve" data-ho-approve="${ri}" ${busy ? 'disabled' : ''}>Approve</button>`
                    : '<span class="ho-pending">Pending</span>';
            return `<div class="ho-row">
                <button type="button" class="ho-name" data-ho-sheet="${ri}" title="Correct amount">${escapeHtml(r.name)}</button>
                <span class="ho-amt">${amount === null || amount === undefined ? '—' : `৳${fmt(amount)}`}</span>${action}
            </div>${sheetHtml(r, ri)}`;
        }).join('') : '';
        root.innerHTML = `${STYLE}
        <div class="ho-card${embedded ? ' embedded' : ''}" data-ho-card data-ho-open="${cardOpen}">
            ${embedded && !startClosed
                ? `<div class="ho-prog-row"><span class="ho-prog">${summaryText}</span></div>`
                : `<button type="button" class="ho-head" data-ho-card-toggle aria-expanded="${cardOpen}" aria-controls="cash-handover-body">
                <span class="ho-head-text"><h3>Cash Handover</h3><span class="ho-sub">${escapeHtml(header.subtitle)}</span></span>
                <span class="ho-prog">${summaryText}</span>
                ${chevron}
            </button>
            ${cardOpen ? '' : `<div class="ho-bar" role="progressbar" aria-label="Handover progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${header.percent}"><i style="width:${header.percent}%"></i></div>`}`}
            ${!cardOpen && (error || notice || rosterError) ? `<div class="ho-alerts">
            ${error ? `<div class="ho-error" role="alert">⚠ ${escapeHtml(error)}</div>` : ''}
            ${notice ? `<div class="ho-notice" role="status">✓ ${escapeHtml(notice)}</div>` : ''}
            ${rosterError ? `<div class="ho-error" role="alert">⚠ ${escapeHtml(rosterError)}</div>` : ''}
            </div>` : ''}
            ${cardOpen ? `<div class="ho-body" id="cash-handover-body">
            ${error ? `<div class="ho-error" role="alert">⚠ ${escapeHtml(error)}</div>` : ''}
            ${notice ? `<div class="ho-notice" role="status">✓ ${escapeHtml(notice)}</div>` : ''}
            ${rosterError ? `<div class="ho-error" role="alert">⚠ ${escapeHtml(rosterError)}</div>` : ''}
            ${manager ? rows : ''}
            <div class="ho-sec"><h4>Your handover</h4>
                <div class="ho-grid">
                    <label class="ho-field">Cash given (৳)<input type="number" id="ho-cash" data-ho-draft="mine-cash" inputmode="decimal" min="0" step="0.01" value="${dv('mine-cash', mine?.declaredCash ?? '')}" placeholder="0"></label>
                    <label class="ho-field">MFS given (৳)<input type="number" id="ho-mfs" data-ho-draft="mine-mfs" inputmode="decimal" min="0" step="0.01" value="${dv('mine-mfs', mine?.declaredMfs ?? '')}" placeholder="0"></label>
                </div>
                <button type="button" class="ho-primary" id="ho-declare" ${busy ? 'disabled' : ''}>Declare</button>
            </div>
            ${manager ? `<div class="ho-sec"><h4>Final count</h4>
                <label class="ho-field">Counted cash<input type="number" id="ho-final-cash" data-ho-draft="final-cash" inputmode="decimal" min="0" step="0.01" value="${dv('final-cash', s.finalCashCount ?? '')}" placeholder="0"></label>
                ${showFinalReason ? `<label class="ho-field">Reason<input type="text" id="ho-final-reason" data-ho-draft="final-reason" maxlength="120" value="${dv('final-reason')}" placeholder="Short reason"></label>` : ''}
                <button type="button" class="ho-primary" id="ho-final" ${busy ? 'disabled' : ''}>Save</button>
                <div class="ho-ready${s.ready ? ' ok' : ''}">${s.ready ? '✓ Ready' : waiting ? `Waiting: ${waiting} agent${waiting === 1 ? '' : 's'}` : 'Final count missing'}</div>
            </div>` : ''}
            </div>` : ''}
        </div>`;
        bind(s);
    }

    async function act(fn, okNotice) {
        if (busy) return;
        capture(); busy = true; error = ''; render();
        try {
            await fn(await loadStore());
            const loaded = await (await loadStore()).loadHandovers(dateStr);
            records = loaded.records; finalCount = loaded.finalCount;
            rosterUsers = loaded.rosterUsers || rosterUsers; rosterError = loaded.rosterError || '';
            notice = okNotice; sheetRow = -1;
            delete draft['sheet-cash']; delete draft['sheet-mfs']; delete draft['sheet-reason'];
        } catch (err) { error = err.message || String(err); notice = ''; }
        finally { busy = false; render(); }
    }
    const val = (id) => root.querySelector(id)?.value;

    function bind(s) {
        root.querySelector('[data-ho-card-toggle]')?.addEventListener('click', () => {
            capture(); cardOpen = !cardOpen; render();
        });
        root.querySelector('#ho-declare')?.addEventListener('click', () => {
            const declaredCash = val('#ho-cash'), declaredMfs = val('#ho-mfs');
            act(store => store.declareHandover(dateStr,
                { ...mineExpected, uid: me.uid, name: me.name }, { declaredCash, declaredMfs }),
            'Declaration saved');
        });
        root.querySelectorAll('[data-ho-approve]').forEach(btn =>
            btn.addEventListener('click', () => {
                const r = s.rows[Number(btn.dataset.hoApprove)];
                act(async (store) => {
                    for (const uid of r.uids || [r.uid]) {
                        if ((r.pendingUids || []).includes(uid)) {
                            await store.declareHandover(dateStr,
                                { uid, name: r.name, expectedCash: 0, expectedMfs: 0 },
                                { declaredCash: 0, declaredMfs: 0 });
                        }
                        await store.approveHandover(dateStr, uid, {});
                    }
                }, 'Approved');
            }));
        root.querySelectorAll('[data-ho-sheet]').forEach(btn =>
            btn.addEventListener('click', () => {
                const ri = Number(btn.dataset.hoSheet);
                const r = s.rows[ri];
                sheetRow = sheetRow === ri ? -1 : ri;
                draft['sheet-cash'] = r.declaredCash ?? '';
                draft['sheet-mfs'] = r.declaredMfs ?? 0;
                draft['sheet-reason'] = '';
                render();
                root.querySelector('[data-ho-draft="sheet-cash"]')?.focus();
            }));
        root.querySelector('[data-ho-sheet-cancel]')?.addEventListener('click', () => { sheetRow = -1; render(); });
        root.querySelector('[data-ho-sheet-save]')?.addEventListener('click', (e) => {
            const r = s.rows[Number(e.currentTarget.dataset.hoSheetSave)];
            capture();
            const cash = draft['sheet-cash'], mfs = draft['sheet-mfs'], reason = draft['sheet-reason'] || '';
            act(async (store) => {
                for (const u of r.uids || [r.uid]) {
                    const primary = u === r.uid;
                    if ((r.pendingUids || []).includes(u)) {
                        await store.declareHandover(dateStr,
                            { uid: u, name: r.name,
                              expectedCash: primary ? r.expectedCash : 0,
                              expectedMfs: primary ? r.expectedMfs : 0 },
                            { declaredCash: primary ? cash : 0, declaredMfs: primary ? mfs : 0 });
                    }
                    await store.approveHandover(dateStr, u, {
                        receivedCash: primary ? cash : 0,
                        receivedMfs: primary ? mfs : 0, reason });
                }
            }, 'Saved');
        });
        root.querySelector('#ho-final')?.addEventListener('click', () => {
            capture();
            const input = { finalCashCount: val('#ho-final-cash'),
                finalMfsCount: s.finalMfsCount, reason: draft['final-reason'] || '' };
            if (input.finalCashCount !== '' && num(input.finalCashCount) !== num(s.approvedCash)
                && String(input.reason).trim().length < 3) {
                showFinalReason = true; error = 'Reason required — final count differs.'; render();
                root.querySelector('#ho-final-reason')?.focus(); return;
            }
            act(store => store.saveFinalCount(dateStr, summary(), input), 'Final count saved');
        });
    }

    render();
    loadStore().then(store => store.loadHandovers(dateStr)).then(loaded => {
        records = loaded.records; finalCount = loaded.finalCount;
        rosterUsers = loaded.rosterUsers || []; rosterError = loaded.rosterError || ''; render();
    }).catch(err => {
        error = String(err?.code || '').includes('permission-denied')
            ? 'Cash Handover blocked by rules. Admin: publish updated rules.'
            : 'Cash Handover could not load.';
        render();
    });
}
