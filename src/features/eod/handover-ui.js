import { normalizeRole } from '../../utils/roles.js';
// Cash Handover card — Center tab, all approved staff.
// Agent: declare actual Cash+MFS. Manager/Owner/Admin: approve or
// correct each agent, enter final count. Minimal English, numbers first.
import { AppState } from '../../core/state.js';
import { escapeHtml, getStrictDate, num } from '../../utils/helpers.js';
import {
    canApproveHandover, expectedByAgent, handoverRoster, handoverSummary
} from './handover.js';

const fmt = (n) => num(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const signed = (n) => `${num(n) > 0 ? '+' : ''}${fmt(n)}`;
let storePromise = null;
const loadStore = () => storePromise || (storePromise = import('./handover-store.js'));

export function initHandoverCard() {
    const root = document.getElementById('cash-handover-root');
    if (!root || !AppState.currentUser || AppState.isApproved === false) return;
    // Re-init on every Center open so app cash/agent list refresh
    // after transactions load (first init may run before they arrive).
    const dateStr = getStrictDate();
    const me = {
        uid: AppState.realUser?.uid || AppState.currentUser.uid,
        name: AppState.userNickname || AppState.userDisplayName || 'Me',
        role: normalizeRole(AppState.currentUserRole)
    };
    const manager = canApproveHandover(me.role);
    let records = [], finalCount = null, rosterUsers = [], rosterError = '', busy = false, error = '', notice = '';
    let diagnostic = { actorRole: me.role, rosterLoadedCount: null, rosterErrorCode: '' };
    // Manager list = staff with day transactions (+ existing records
    // via summary). Zero-activity self is not a pending row.
    const expected = expectedByAgent(AppState.transactions || [], dateStr);
    const mineExpected = [...expected.values()]
        .find(r => (r.uids || [r.uid]).includes(me.uid))
        || { uid: me.uid, uids: [me.uid], name: me.name, expectedCash: 0, expectedMfs: 0 };
    const summary = () => handoverSummary(records, handoverRoster(rosterUsers, [...expected.values()]), finalCount);
    const rowFor = (uid) => summary().rows.find(r => r.name === me.name && (r.uids || [r.uid]).includes(uid))
        || summary().rows.find(r => (r.uids || [r.uid]).includes(uid));

    function render() {
        const s = summary();
        const mine = rowFor(me.uid);
        const statusBadge = (r) => r.status === 'approved' ? '<span style="color:#15803d;font-weight:800">✓ Approved</span>'
            : r.status === 'corrected' ? '<span style="color:#b45309;font-weight:800">✓ Corrected</span>'
            : r.status === 'declared' ? '<span style="color:#b45309;font-weight:800">⏳ Waiting</span>'
            : '<span style="color:#b91c1c;font-weight:800">⚠ Pending</span>';
        const agentRows = manager ? s.rows.map((r, ri) => `
            <div style="border-top:1px solid var(--border-color);padding:10px 0">
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                    <b>${escapeHtml(r.name)}</b>${statusBadge(r)}
                    <span style="margin-left:auto;font-weight:800">Cash ৳${fmt(r.receivedCash ?? r.declaredCash ?? 0)} · MFS ৳${fmt(r.receivedMfs ?? r.declaredMfs ?? 0)}</span>
                </div>
                <div style="color:var(--text-secondary);font-size:.85rem">
                    App cash ৳${fmt(r.expectedCash)}
                    ${r.varianceCash !== null ? ` · Variance ৳${signed(r.varianceCash)}` : ''}
                </div>
                ${r.status === 'declared' ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
                    <button type="button" class="eod-act" data-ho-approve="${ri}" ${busy ? 'disabled' : ''}>Approve</button>
                    <button type="button" class="eod-undo" data-ho-correct="${ri}" ${busy ? 'disabled' : ''}>Correct amount</button>
                </div>` : r.status === 'pending' ? `<div style="margin-top:8px">
                    <button type="button" class="eod-undo" data-ho-enter="${ri}" ${busy ? 'disabled' : ''}>Enter amount</button>
                </div>` : ''}
            </div>`).join('') : '';
        root.innerHTML = `
        <div class="eod-card" style="margin-bottom:16px">
            <div class="eod-head"><h3>Cash Handover</h3>
                <span class="eod-tag">${escapeHtml(dateStr)}</span></div>
            ${error ? `<div class="eod-error" role="alert">⚠ ${escapeHtml(error)}</div>` : ''}
            ${notice ? `<div class="eod-notice" role="status">✓ ${escapeHtml(notice)}</div>` : ''}
            ${rosterError ? `<div class="eod-error" role="alert">⚠ ${escapeHtml(rosterError)}</div>` : ''}
            <div data-ho-diagnostic style="color:var(--text-secondary);font-size:.72rem;margin:-2px 0 8px">
                Diag · Roster: ${diagnostic.rosterLoadedCount === null ? 'loading' : `${diagnostic.rosterLoadedCount} loaded`}
                · Rows: ${s.rows.length} · Role: ${escapeHtml(diagnostic.actorRole || me.role || 'unknown')}
                · Error: ${escapeHtml(diagnostic.rosterErrorCode || 'none')}
                · Roster names: ${escapeHtml(rosterUsers.map(u => u.nickname || u.displayName || u.name || '?').join(', ') || 'none')}
            </div>
            <div style="color:var(--text-secondary);font-size:.9rem;margin-bottom:10px">
                App cash <b style="color:var(--text-primary)">৳${fmt(mineExpected.expectedCash)}</b>
                · App MFS <b style="color:var(--text-primary)">৳${fmt(mineExpected.expectedMfs)}</b>
                ${mine && mine.status !== 'pending' ? ` · ${statusBadge(mine)}` : ''}
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
                <label class="eod-field" style="flex:1;min-width:130px">Cash given (৳)
                    <input type="number" id="ho-cash" inputmode="decimal" min="0" step="0.01"
                        value="${mine?.declaredCash ?? ''}" placeholder="Actual amount"></label>
                <label class="eod-field" style="flex:1;min-width:130px">MFS given (৳)
                    <input type="number" id="ho-mfs" inputmode="decimal" min="0" step="0.01"
                        value="${mine?.declaredMfs ?? ''}" placeholder="Actual amount"></label>
            </div>
            <button type="button" class="eod-primary" id="ho-declare" ${busy ? 'disabled' : ''}>
                ${mine && mine.status !== 'pending' ? 'Update declaration' : 'Declare handover'}</button>
            ${manager ? `<div style="margin-top:14px">${agentRows}
                <div style="border-top:1px solid var(--border-color);padding-top:12px;margin-top:4px">
                    <div style="display:flex;gap:8px;flex-wrap:wrap">
                        <label class="eod-field" style="flex:1;min-width:130px">Final cash count (৳)
                            <input type="number" id="ho-final-cash" inputmode="decimal" min="0" step="0.01"
                                value="${s.finalCashCount ?? ''}" placeholder="Counted cash"></label>
                        <label class="eod-field" style="flex:1;min-width:130px">Final MFS count (৳)
                            <input type="number" id="ho-final-mfs" inputmode="decimal" min="0" step="0.01"
                                value="${s.finalMfsCount ?? ''}" placeholder="Optional"></label>
                    </div>
                    <label class="eod-field">Reason if different
                        <input type="text" id="ho-final-reason" maxlength="120" placeholder="Short reason"></label>
                    <button type="button" class="eod-primary" id="ho-final" ${busy ? 'disabled' : ''}>Save final count</button>
                    <div style="margin-top:10px;font-weight:800;color:${s.ready ? '#15803d' : '#b45309'}">
                        ${s.ready ? '✓ Ready for Final Submit' : `⏳ ${escapeHtml(s.detail)}`}
                    </div>
                </div>
            </div>` : ''}
        </div>`;
        bind(s);
    }

    async function act(fn, okNotice) {
        if (busy) return;
        busy = true; error = ''; render();
        try {
            await fn(await loadStore());
            const loaded = await (await loadStore()).loadHandovers(dateStr);
            records = loaded.records; finalCount = loaded.finalCount; rosterUsers = loaded.rosterUsers || rosterUsers; rosterError = loaded.rosterError || ''; diagnostic = loaded.diagnostic || diagnostic;
            notice = okNotice;
        } catch (err) {
            error = err.message || String(err); notice = '';
        } finally { busy = false; render(); }
    }
    const val = (id) => root.querySelector(id)?.value;

    function bind(s) {
        root.querySelector('#ho-declare')?.addEventListener('click', () => {
            const declaredCash = val('#ho-cash'), declaredMfs = val('#ho-mfs');
            act(store => store.declareHandover(dateStr,
                { ...mineExpected, uid: me.uid, name: me.name },
                { declaredCash, declaredMfs }),
            'Declaration saved');
        });
        root.querySelectorAll('[data-ho-approve]').forEach(btn =>
            btn.addEventListener('click', () => {
                const r = s.rows[Number(btn.dataset.hoApprove)];
                act(async (store) => {
                    // Duplicate identity: approve every underlying record;
                    // a uid with no declaration is entered as 0 first.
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
        root.querySelectorAll('[data-ho-correct],[data-ho-enter]').forEach(btn =>
            btn.addEventListener('click', async () => {
                const r = s.rows[Number(btn.dataset.hoCorrect ?? btn.dataset.hoEnter)];
                const cash = window.prompt(`Received cash from ${r.name} (৳)`,
                    r.declaredCash ?? '');
                if (cash === null) return;
                const mfs = window.prompt(`Received MFS from ${r.name} (৳)`,
                    r.declaredMfs ?? '0');
                if (mfs === null) return;
                const reason = window.prompt('Reason (required if different)', '') || '';
                await act(async (store) => {
                    // Total goes on the primary record, 0 on duplicate
                    // identity records — totals stay exact, audit per uid.
                    for (const u of r.uids || [r.uid]) {
                        const primary = u === r.uid;
                        if ((r.pendingUids || []).includes(u)) {
                            await store.declareHandover(dateStr,
                                { uid: u, name: r.name,
                                  expectedCash: primary ? r.expectedCash : 0,
                                  expectedMfs: primary ? r.expectedMfs : 0 },
                                { declaredCash: primary ? cash : 0,
                                  declaredMfs: primary ? mfs : 0 });
                        }
                        await store.approveHandover(dateStr, u, {
                            receivedCash: primary ? cash : 0,
                            receivedMfs: primary ? mfs : 0, reason });
                    }
                }, 'Saved');
            }));
        root.querySelector('#ho-final')?.addEventListener('click', () => {
            const input = { finalCashCount: val('#ho-final-cash'),
                finalMfsCount: val('#ho-final-mfs'), reason: val('#ho-final-reason') };
            const s = summary();
            act(store => store.saveFinalCount(dateStr, s, input), 'Final count saved');
        });
    }

    render();
    loadStore().then(store => store.loadHandovers(dateStr)).then(loaded => {
        records = loaded.records; finalCount = loaded.finalCount; rosterUsers = loaded.rosterUsers || []; rosterError = loaded.rosterError || ''; diagnostic = loaded.diagnostic || diagnostic; render();
    }).catch(err => {
        diagnostic = { actorRole: me.role, rosterLoadedCount: 0,
            rosterErrorCode: String(err?.code || err?.name || 'unknown') };
        error = String(err?.code || '').includes('permission-denied')
            ? 'Cash handover is blocked by Firestore rules. Admin: publish updated rules.'
            : 'Cash handover could not be loaded.';
        render();
    });
}
