import { normalizeRole } from '../../utils/roles.js';
// Cash Handover card — Center tab, closed by default, compact.
// Agent: declare actual Cash+MFS. Manager/Owner/Admin: approve or
// correct each agent, enter final count. Numbers first, detail on tap.
// No prompt dialogs, no diagnostic line, no extra reads.
import { AppState } from '../../core/state.js';
import { escapeHtml, getStrictDate, num } from '../../utils/helpers.js';
import {
    canApproveHandover, expectedByAgent, handoverRoster, handoverSummary
} from './handover.js';

const fmt = (n) => num(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const signed = (n) => `${num(n) > 0 ? '+' : ''}${fmt(n)}`;
let storePromise = null;
const loadStore = () => storePromise || (storePromise = import('./handover-store.js'));

const STYLE = `<style>
.ho-card{padding:14px}
.ho-head{width:100%;min-height:52px;display:flex;align-items:center;gap:8px;background:none;border:0;padding:2px;cursor:pointer;color:var(--text-primary);text-align:left;font:inherit}
.ho-head h3{margin:0;font-size:1.05rem}
.ho-prog{margin-left:auto;font-weight:800;font-size:.85rem;color:var(--text-secondary);white-space:nowrap}
.ho-wait{color:#b45309;font-weight:700;font-size:.82rem;margin-top:2px}
.ho-wait.ready{color:#15803d}
.ho-bar{height:6px;border-radius:99px;background:var(--border-color);margin:10px 0;overflow:hidden}
.ho-bar i{display:block;height:100%;background:#15803d;border-radius:99px;transition:width .25s}
.ho-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px}
.ho-tile{background:var(--bg-color,#f8fafc);border:1px solid var(--border-color);border-radius:12px;padding:8px 10px;min-width:0}
.ho-tile small{display:block;color:var(--text-secondary);font-size:.68rem;font-weight:800;letter-spacing:.04em;text-transform:uppercase}
.ho-tile b{font-size:.95rem;white-space:nowrap}
.ho-mine{border:1px solid var(--border-color);border-radius:12px;padding:10px;margin-bottom:12px}
.ho-mine-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:.88rem;color:var(--text-secondary);margin-bottom:8px}
.ho-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.ho-row{border-top:1px solid var(--border-color)}
.ho-rowbtn{width:100%;min-height:52px;display:flex;align-items:center;gap:8px;background:none;border:0;padding:8px 2px;cursor:pointer;color:var(--text-primary);text-align:left;font:inherit}
.ho-name{font-weight:800;min-width:64px}
.ho-badge{font-size:.72rem;font-weight:800;padding:3px 8px;border-radius:99px;white-space:nowrap}
.ho-badge.pending{background:#fef2f2;color:#b91c1c}.ho-badge.declared{background:#fffbeb;color:#b45309}
.ho-badge.approved{background:#f0fdf4;color:#15803d}.ho-badge.corrected{background:#fffbeb;color:#b45309}
.ho-amt{margin-left:auto;text-align:right;font-weight:800;white-space:nowrap}
.ho-amt small{display:block;color:var(--text-secondary);font-weight:600;font-size:.72rem}
.ho-chev{color:var(--text-secondary);font-weight:800}
.ho-detail{padding:2px 2px 12px;color:var(--text-secondary);font-size:.86rem}
.ho-detail .ho-grid{margin-bottom:8px}
.ho-actions{display:flex;gap:8px;flex-wrap:wrap}
.ho-actions button{flex:1;min-width:130px}
.ho-sheet{border:1px solid #15803d;border-radius:14px;padding:12px;margin:4px 0 12px;background:var(--surface-color)}
.ho-sheet h4{margin:0 0 10px;font-size:.95rem}
.ho-final{position:sticky;bottom:84px;z-index:5;background:var(--surface-color);border:1px solid var(--border-color);border-radius:14px;padding:10px;margin-top:12px;box-shadow:0 6px 20px rgba(0,0,0,.08)}
.ho-ready{font-weight:800;margin-top:8px;font-size:.9rem}
.ho-card input{min-height:48px}
.ho-card button{min-height:48px}
</style>`;

export function initHandoverCard() {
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
    let busy = false, error = '', notice = '', openRow = -1, sheetRow = -1;
    let cardOpen = false; // closed by default, every Center open
    const draft = {}; // typed values survive re-render
    const expected = expectedByAgent(AppState.transactions || [], dateStr);
    const mineExpected = [...expected.values()]
        .find(r => r.name === me.name && (r.uids || [r.uid]).includes(me.uid))
        || [...expected.values()].find(r => (r.uids || [r.uid]).includes(me.uid))
        || { uid: me.uid, uids: [me.uid], name: me.name, expectedCash: 0, expectedMfs: 0 };
    const summary = () => handoverSummary(records, handoverRoster(rosterUsers, [...expected.values()]), finalCount);
    const rowFor = (uid) => summary().rows.find(r => r.name === me.name && (r.uids || [r.uid]).includes(uid))
        || summary().rows.find(r => (r.uids || [r.uid]).includes(uid));

    const badge = (r) => `<span class="ho-badge ${r.status}">${
        { approved: '✓ Approved', corrected: '✓ Corrected', declared: '⏳ Waiting', pending: '⚠ Pending' }[r.status]}</span>`;
    const capture = () => root.querySelectorAll('[data-ho-draft]').forEach(el => { draft[el.dataset.hoDraft] = el.value; });
    const dv = (k, fallback = '') => escapeHtml(draft[k] ?? fallback ?? '');

    function sheetHtml(r, ri) {
        if (sheetRow !== ri) return '';
        return `<div class="ho-sheet" role="group" aria-label="Received amount from ${escapeHtml(r.name)}">
            <h4>Received from ${escapeHtml(r.name)}</h4>
            <div class="ho-grid">
                <label class="eod-field">Cash (৳)<input type="number" data-ho-draft="sheet-cash" inputmode="decimal" min="0" step="0.01" value="${dv('sheet-cash', r.declaredCash ?? '')}" placeholder="Actual amount"></label>
                <label class="eod-field">MFS (৳)<input type="number" data-ho-draft="sheet-mfs" inputmode="decimal" min="0" step="0.01" value="${dv('sheet-mfs', r.declaredMfs ?? 0)}" placeholder="Actual amount"></label>
            </div>
            <label class="eod-field">Reason if different<input type="text" data-ho-draft="sheet-reason" maxlength="120" value="${dv('sheet-reason')}" placeholder="Short reason"></label>
            <div class="ho-actions">
                <button type="button" class="eod-primary" data-ho-sheet-save="${ri}" ${busy ? 'disabled' : ''}>Save</button>
                <button type="button" class="eod-undo" data-ho-sheet-cancel ${busy ? 'disabled' : ''}>Cancel</button>
            </div></div>`;
    }

    function render() {
        capture();
        const s = summary();
        const mine = rowFor(me.uid);
        const done = s.rows.filter(r => ['approved', 'corrected'].includes(r.status)).length;
        const appCash = s.rows.reduce((t, r) => t + num(r.expectedCash), 0);
        const declared = s.rows.reduce((t, r) => t + num(r.declaredCash), 0);
        const rows = manager ? s.rows.map((r, ri) => {
            const open = openRow === ri;
            const received = r.receivedCash ?? r.declaredCash;
            return `<div class="ho-row">
              <button type="button" class="ho-rowbtn" data-ho-toggle="${ri}" aria-expanded="${open}">
                <span class="ho-name">${escapeHtml(r.name)}</span>${badge(r)}
                <span class="ho-amt">${received === null || received === undefined ? '—' : `৳${fmt(received)}`}
                  <small>App ৳${fmt(r.expectedCash)}${r.varianceCash ? ` · ${signed(r.varianceCash)}` : ''}</small></span>
                <span class="ho-chev">${open ? '⌃' : '⌄'}</span>
              </button>
              ${open ? `<div class="ho-detail">
                <div class="ho-grid">
                  <span>Cash given<br><b>${r.declaredCash === null ? '—' : `৳${fmt(r.declaredCash)}`}</b>${r.varianceCash !== null ? ` <span>(${signed(r.varianceCash)})</span>` : ''}</span>
                  <span>MFS given<br><b>${r.declaredMfs === null ? '—' : `৳${fmt(r.declaredMfs)}`}</b>${r.varianceMfs !== null ? ` <span>(${signed(r.varianceMfs)})</span>` : ''}</span>
                  <span>App cash<br><b>৳${fmt(r.expectedCash)}</b></span>
                  <span>App MFS<br><b>৳${fmt(r.expectedMfs)}</b></span>
                </div>
                ${r.status === 'declared' ? `<div class="ho-actions">
                    <button type="button" class="eod-act" data-ho-approve="${ri}" ${busy ? 'disabled' : ''}>Approve</button>
                    <button type="button" class="eod-undo" data-ho-sheet="${ri}" ${busy ? 'disabled' : ''}>Correct amount</button></div>`
                : r.status === 'pending' ? `<div class="ho-actions">
                    <button type="button" class="eod-undo" data-ho-sheet="${ri}" ${busy ? 'disabled' : ''}>Enter amount</button></div>` : ''}
                ${sheetHtml(r, ri)}
              </div>` : sheetHtml(r, ri)}
            </div>`;
        }).join('') : '';

        const waiting = s.rows.filter(r => !['approved', 'corrected'].includes(r.status)).map(r => r.name);
        const waitingShort = waiting.length
            ? `Waiting: ${waiting.slice(0, 3).join(', ')}${waiting.length > 3 ? ` +${waiting.length - 3}` : ''}`
            : '✓ Ready for Final Submit';
        root.innerHTML = `${STYLE}
        <div class="eod-card ho-card" data-ho-card data-ho-open="${cardOpen}" style="margin-bottom:16px">
            <button type="button" class="ho-head" data-ho-card-toggle aria-expanded="${cardOpen}">
                <h3>Cash Handover</h3><span class="eod-tag">${escapeHtml(dateStr)}</span>
                ${manager ? `<span class="ho-prog">${done}/${s.rows.length} approved</span>` : (mine ? badge(mine) : '')}
                <span class="ho-chev">${cardOpen ? '⌃' : '⌄'}</span>
            </button>
            ${manager ? `<div class="ho-wait${waiting.length ? '' : ' ready'}">${escapeHtml(waitingShort)}</div>` : ''}
            ${error ? `<div class="eod-error" role="alert">⚠ ${escapeHtml(error)}</div>` : ''}
            ${notice ? `<div class="eod-notice" role="status">✓ ${escapeHtml(notice)}</div>` : ''}
            ${rosterError ? `<div class="eod-error" role="alert">⚠ ${escapeHtml(rosterError)}</div>` : ''}
            ${cardOpen ? `
            ${manager ? `<div class="ho-bar" aria-hidden="true"><i style="width:${s.rows.length ? Math.round(done / s.rows.length * 100) : 0}%"></i></div>
            <div class="ho-tiles">
                <div class="ho-tile"><small>App cash</small><b>৳${fmt(appCash)}</b></div>
                <div class="ho-tile"><small>Declared</small><b>৳${fmt(declared)}</b></div>
                <div class="ho-tile"><small>Approved</small><b>৳${fmt(s.approvedCash)}</b></div>
            </div>` : ''}
            <div class="ho-mine">
                <div class="ho-mine-head"><span>App cash <b>৳${fmt(mineExpected.expectedCash)}</b> · App MFS <b>৳${fmt(mineExpected.expectedMfs)}</b></span>
                ${mine && mine.status !== 'pending' ? badge(mine) : ''}</div>
                <div class="ho-grid">
                    <label class="eod-field">Cash given (৳)<input type="number" id="ho-cash" data-ho-draft="mine-cash" inputmode="decimal" min="0" step="0.01" value="${dv('mine-cash', mine?.declaredCash ?? '')}" placeholder="Actual amount"></label>
                    <label class="eod-field">MFS given (৳)<input type="number" id="ho-mfs" data-ho-draft="mine-mfs" inputmode="decimal" min="0" step="0.01" value="${dv('mine-mfs', mine?.declaredMfs ?? '')}" placeholder="Actual amount"></label>
                </div>
                <button type="button" class="eod-primary" id="ho-declare" style="width:100%;margin-top:8px" ${busy ? 'disabled' : ''}>
                    ${mine && mine.status !== 'pending' ? 'Update declaration' : 'Declare handover'}</button>
            </div>
            ${manager ? `${rows}
            <div class="ho-final">
                <div class="ho-grid">
                    <label class="eod-field">Final cash count (৳)<input type="number" id="ho-final-cash" data-ho-draft="final-cash" inputmode="decimal" min="0" step="0.01" value="${dv('final-cash', s.finalCashCount ?? '')}" placeholder="Counted cash"></label>
                    <label class="eod-field">Final MFS count (৳)<input type="number" id="ho-final-mfs" data-ho-draft="final-mfs" inputmode="decimal" min="0" step="0.01" value="${dv('final-mfs', s.finalMfsCount ?? '')}" placeholder="Optional"></label>
                </div>
                <label class="eod-field">Reason if different<input type="text" id="ho-final-reason" data-ho-draft="final-reason" maxlength="120" value="${dv('final-reason')}" placeholder="Short reason"></label>
                <button type="button" class="eod-primary" id="ho-final" style="width:100%" ${busy ? 'disabled' : ''}>Save final count</button>
                <div class="ho-ready" style="color:${s.ready ? '#15803d' : '#b45309'}">
                    ${s.ready ? '✓ Ready for Final Submit' : `⏳ ${escapeHtml(s.detail)}`}</div>
            </div>` : ''}
            ` : ''}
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
        root.querySelectorAll('[data-ho-toggle]').forEach(btn =>
            btn.addEventListener('click', () => {
                const ri = Number(btn.dataset.hoToggle);
                openRow = openRow === ri ? -1 : ri; render();
            }));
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
                sheetRow = ri; openRow = ri;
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
            const input = { finalCashCount: val('#ho-final-cash'),
                finalMfsCount: val('#ho-final-mfs'), reason: val('#ho-final-reason') };
            act(store => store.saveFinalCount(dateStr, summary(), input), 'Final count saved');
        });
    }

    render();
    loadStore().then(store => store.loadHandovers(dateStr)).then(loaded => {
        records = loaded.records; finalCount = loaded.finalCount;
        rosterUsers = loaded.rosterUsers || []; rosterError = loaded.rosterError || ''; render();
    }).catch(err => {
        error = String(err?.code || '').includes('permission-denied')
            ? 'Cash handover is blocked by Firestore rules. Admin: publish updated rules.'
            : 'Cash handover could not be loaded.';
        render();
    });
}
