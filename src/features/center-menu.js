// Center layout by use, not equal tabs:
// 1. Cash Handover — daily, every agent + manager: prominent card
//    at Center top (own closed header, in index.html before this menu).
// 2. Manager Tools — Admin/Manager/Owner only, below handover:
//    Day Close first (daily, end of day, follows handover),
//    Stock In second (occasional). Closed by default, one panel.
// Agents never see Manager Tools — no dead tabs.
// Day Close also needs the EOD flag. Month Setup stays separate.
import { AppState } from '../core/state.js';
import { isManagerRole } from '../utils/roles.js';
import { isEodEnabled } from './eod/eod-ui.js';

export const MANAGER_TOOL_TABS = [
    { id: 'day-close', label: 'Day Close' },
    { id: 'stock-in', label: 'Stock In' }
];

// Manager Tools tabs only. Cash Handover is not a tab: it is the
// prominent daily card above, for every approved staff member.
export function managerToolTabs({ role, eodEnabled = false, approved = true } = {}) {
    if (!approved || !isManagerRole(role)) return [];
    return MANAGER_TOOL_TABS.filter(tab =>
        tab.id === 'stock-in' || (tab.id === 'day-close' && eodEnabled));
}

// Tap open tab again = close all. Tap another = switch.
export function nextCenterMenuTab(openTab, tappedTab) {
    return openTab === tappedTab ? null : tappedTab;
}

const STYLE = `<style>
.cm-label{font-size:.78rem;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:var(--text-secondary);margin:0 2px 8px}
.cm-nav{display:flex;gap:4px;background:var(--surface-color);border:1px solid var(--border-color);border-radius:16px;padding:4px;margin-bottom:16px;box-shadow:0 2px 8px rgba(0,0,0,.02);box-sizing:border-box}
.cm-tab{flex:1 1 0;min-width:0;min-height:48px;border:0;border-radius:12px;background:none;color:var(--text-secondary);font:inherit;font-size:clamp(.78rem,3.4vw,.92rem);font-weight:800;cursor:pointer;padding:6px 2px;line-height:1.15}
.cm-tab[aria-expanded="true"]{background:#15803d;color:#fff}
.cm-tab:focus-visible{outline:3px solid #15803d;outline-offset:2px}
.cm-panel{margin-bottom:16px}
.cm-panel[hidden]{display:none}
.cm-panel .eod-card{margin-bottom:0}
.cm-panel .eod-head{display:none}
</style>`;

export function initCenterMenu() {
    const root = document.getElementById('center-menu-root');
    if (!root) return;
    const tabs = managerToolTabs({
        role: AppState.currentUserRole,
        eodEnabled: isEodEnabled(),
        approved: !!AppState.currentUser && AppState.isApproved !== false
    });
    let openTab = null; // closed by default, every Center open

    function render() {
        root.innerHTML = tabs.length ? `${STYLE}
        <p class="cm-label">Manager Tools</p>
        <nav class="cm-nav" aria-label="Manager Tools">${tabs.map(tab => `
            <button type="button" class="cm-tab" data-cm-tab="${tab.id}"
                aria-expanded="${openTab === tab.id}"
                aria-controls="center-panel-${tab.id}">${tab.label}</button>`).join('')}
        </nav>` : '';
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
