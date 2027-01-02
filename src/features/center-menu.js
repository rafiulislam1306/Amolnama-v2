// Center V1 (approved preview), one column by daily use:
// 1. Cash Handover — daily, every staff member, closed summary
//    (own card above this menu, in index.html).
// 2. Manager Tools — Admin/Manager/Owner only: Day Close |
//    Stock In, closed by default, one panel open at a time.
//    Agents never see it — no dead buttons.
// 3. Today, Items & Services (closed), Floor Stock (closed,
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

// Floor Stock is manager-only in V1 (agents: no dead card).
export function canSeeFloorStock({ role, approved = true } = {}) {
    return !!approved && isManagerRole(role);
}

const STYLE = `<style>
.cm-card{background:var(--surface-color);border:1px solid var(--border-color);border-radius:18px;padding:16px;margin-bottom:10px;box-shadow:0 2px 8px rgba(15,40,70,.04);box-sizing:border-box}
.cm-card h3{margin:0 0 12px;font-size:1rem;font-weight:800;color:var(--text-primary)}
.cm-tools{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.cm-tools.single{grid-template-columns:1fr}
.cm-tab{min-height:52px;border:1px solid var(--border-color);border-radius:13px;background:var(--bg-color);color:var(--text-primary);font:inherit;font-weight:900;cursor:pointer;padding:6px 2px;line-height:1.15;min-width:0}
.cm-tab[aria-expanded="true"]{background:#15803d;color:#fff;border-color:#15803d}
.cm-tab:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.cm-msg{margin:10px 0 0;color:var(--text-secondary);font-size:.82rem;font-weight:600}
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

    function render() {
        const open = tabs.find(tab => tab.id === openTab);
        root.innerHTML = tabs.length ? `${STYLE}
        <section class="cm-card" aria-label="Manager Tools">
            <h3>Manager Tools</h3>
            <div class="cm-tools${tabs.length === 1 ? ' single' : ''}">${tabs.map(tab => `
                <button type="button" class="cm-tab" data-cm-tab="${tab.id}"
                    aria-expanded="${openTab === tab.id}"
                    aria-controls="center-panel-${tab.id}">${tab.label}</button>`).join('')}
            </div>
            <p class="cm-msg">${open ? `${open.label} open` : 'Closed · Tap to open'}</p>
        </section>` : '';
        document.querySelectorAll('[data-center-panel]').forEach(panel => {
            panel.hidden = panel.dataset.centerPanel !== openTab;
        });
        root.querySelectorAll('[data-cm-tab]').forEach(btn =>
            btn.addEventListener('click', () => {
                openTab = nextCenterMenuTab(openTab, btn.dataset.cmTab);
                render();
            }));
    }
    render();
}
