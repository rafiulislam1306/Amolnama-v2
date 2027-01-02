// Center V3 (approved preview): hero card first (index.html),
// then one column by daily use:
// 1. Cash Handover — daily, every staff member, closed summary
//    (own card above this menu, in index.html).
// 2. Manager Tools — Admin/Manager/Owner only: Day Close |
//    Stock In, closed by default, one panel open at a time.
//    Agents never see it — no dead buttons.
// 3. Items & Services (closed), Floor Stock (closed,
//    manager only), Month Setup (closed, manager only),
//    then search + transactions last.
// Day Close also needs the EOD flag.
import { AppState } from '../core/state.js';
import { isManagerRole } from '../utils/roles.js';
import { isEodEnabled } from './eod/eod-ui.js';

export const MANAGER_TOOL_TABS = [
    { id: 'day-close', label: 'Day Close' },
    { id: 'stock-in', label: 'Stock In' }
];

// Manager Tools tabs only. Cash Handover is not a tab: it is the
// daily card above, for every approved staff member.
export function managerToolTabs({ role, eodEnabled = false, approved = true } = {}) {
    if (!approved || !isManagerRole(role)) return [];
    return MANAGER_TOOL_TABS.filter(tab =>
        tab.id === 'stock-in' || (tab.id === 'day-close' && eodEnabled));
}

// Tap open tab again = close all. Tap another = switch.
export function nextCenterMenuTab(openTab, tappedTab) {
    return openTab === tappedTab ? null : tappedTab;
}

// Floor Stock is manager-only in V3 (agents: no dead card).
export function canSeeFloorStock({ role, approved = true } = {}) {
    return !!approved && isManagerRole(role);
}

const STYLE = `<style>
.cm-card{background:var(--surface-color);border:1px solid var(--border-color);border-radius:20px;margin-bottom:10px;overflow:hidden;box-shadow:0 3px 12px rgba(15,40,70,.05);box-sizing:border-box}
.cm-head{width:100%;min-height:62px;border:0;background:none;font:inherit;display:flex;align-items:center;gap:10px;padding:14px 16px;text-align:left;cursor:pointer;color:var(--text-primary);box-sizing:border-box}
.cm-head b{font-size:1rem;font-weight:800}
.cm-sum{margin-left:auto;font-weight:800;color:var(--text-secondary);white-space:nowrap;font-size:.92rem}
.cm-chev{width:18px;height:18px;flex:none;color:#94a3b8;transition:transform .2s ease}
.cm-head[aria-expanded="true"] .cm-chev{transform:rotate(180deg)}
.cm-head:focus-visible{outline:3px solid #15803d;outline-offset:-3px}
.cm-body{border-top:1px solid var(--border-color);padding:12px 16px 16px}
.cm-body[hidden]{display:none}
.cm-tools{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.cm-tools.single{grid-template-columns:1fr}
.cm-tab{min-height:54px;border:1px solid var(--border-color);border-radius:14px;background:var(--bg-color);color:var(--text-primary);font:inherit;font-weight:900;cursor:pointer;padding:6px 2px;line-height:1.15;min-width:0}
.cm-tab[aria-expanded="true"]{background:#15803d;color:#fff;border-color:#15803d}
.cm-tab:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.cm-panel{margin-bottom:10px}
.cm-panel[hidden]{display:none}
.cm-panel .eod-card{margin-bottom:0}
.cm-panel .eod-head{display:none}
</style>`;

// Items & Services / Floor Stock: closed every Center open,
// tap header to open. Bound once; state lives in the DOM so
// report re-renders (which only refill the lists) keep it.
export function initCenterCards() {
    if (typeof document === 'undefined') return;
    const floor = document.getElementById('floor-stock-section');
    if (floor) {
        floor.style.display = canSeeFloorStock({
            role: AppState.currentUserRole,
            approved: !!AppState.currentUser && AppState.isApproved !== false
        }) ? '' : 'none';
    }
    document.querySelectorAll('[data-center-card-toggle]').forEach(btn => {
        const body = document.getElementById(btn.dataset.centerCardToggle);
        if (body) body.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        if (btn.dataset.centerCardBound === '1') return;
        btn.dataset.centerCardBound = '1';
        btn.addEventListener('click', () => {
            const target = document.getElementById(btn.dataset.centerCardToggle);
            if (!target) return;
            target.hidden = !target.hidden;
            btn.setAttribute('aria-expanded', String(!target.hidden));
        });
    });
}

export function initCenterMenu() {
    initCenterCards();
    const root = document.getElementById('center-menu-root');
    if (!root) return;
    const tabs = managerToolTabs({
        role: AppState.currentUserRole,
        eodEnabled: isEodEnabled(),
        approved: !!AppState.currentUser && AppState.isApproved !== false
    });
    let openTab = null; // closed by default, every Center open
    let toolsOpen = false; // Manager Tools card closed by default

    function render() {
        root.innerHTML = tabs.length ? `${STYLE}
        <section class="cm-card" aria-label="Manager Tools">
            <button type="button" class="cm-head" data-cm-toggle aria-expanded="${toolsOpen}" aria-controls="manager-tools-body">
                <b>Manager Tools</b>
                <span class="cm-sum">${tabs.map(tab => tab.label).join(' · ')}</span>
                <svg class="cm-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </button>
            <div class="cm-body" id="manager-tools-body"${toolsOpen ? '' : ' hidden'}>
                <div class="cm-tools${tabs.length === 1 ? ' single' : ''}">${tabs.map(tab => `
                    <button type="button" class="cm-tab" data-cm-tab="${tab.id}"
                        aria-expanded="${openTab === tab.id}"
                        aria-controls="center-panel-${tab.id}">${tab.label}</button>`).join('')}
                </div>
            </div>
        </section>` : '';
        document.querySelectorAll('[data-center-panel]').forEach(panel => {
            panel.hidden = panel.dataset.centerPanel !== openTab;
        });
        root.querySelector('[data-cm-toggle]')?.addEventListener('click', () => {
            toolsOpen = !toolsOpen;
            if (!toolsOpen) openTab = null;
            render();
        });
        root.querySelectorAll('[data-cm-tab]').forEach(btn =>
            btn.addEventListener('click', () => {
                openTab = nextCenterMenuTab(openTab, btn.dataset.cmTab);
                render();
            }));
    }
    render();
}
