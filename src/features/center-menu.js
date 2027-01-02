// Center V5 (approved preview): hero + 3 groups unchanged.
// 1. Cash Handover — daily, everyone (own card above, handover-ui).
// 2. Report — Items | Stock | Transactions tabs, one pane at a
//    time; Stock manager only, agents see Items · Transactions.
// 3. Manager Tools — Admin/Manager/Owner only (normalized roles):
//    Day Close · Stock In · Month Setup rows, each with status,
//    one panel open at a time. Agents never see it or Floor Stock.
// Day Close also needs the EOD flag; Month Setup its own flag
// (?month=1 / EOD flag). Flag OFF = that row is not shown.
import { AppState } from '../core/state.js';
import { getBusinessISODate } from '../utils/helpers.js';
import { isManagerRole } from '../utils/roles.js';
import { isEodEnabled } from './eod/eod-ui.js';
import { isMonthSetupEnabled, monthContext } from './month-setup.js';
import { openMonthSetupPanel } from './month-setup-ui.js';

export const MANAGER_TOOL_TABS = [
    { id: 'day-close', label: 'Day Close', short: 'Day Close',
        detail: 'Check & submit today', status: 'Not started' },
    { id: 'stock-in', label: 'Stock In', short: 'Stock In',
        detail: 'Add lifting stock', status: '' },
    { id: 'month-setup', label: 'Month Setup', short: 'Month',
        detail: 'Next month', status: 'Check' }
];

// Manager Tools rows only. Cash Handover is not a row: it is the
// daily card above, for every approved staff member.
export function managerToolTabs({ role, eodEnabled = false,
    monthEnabled = false, approved = true } = {}) {
    if (!approved || !isManagerRole(role)) return [];
    return MANAGER_TOOL_TABS.filter(tab =>
        tab.id === 'stock-in'
        || (tab.id === 'day-close' && eodEnabled)
        || (tab.id === 'month-setup' && monthEnabled));
}

// Tap open row again = close all. Tap another = switch.
export function nextCenterMenuTab(openTab, tappedTab) {
    return openTab === tappedTab ? null : tappedTab;
}

// Floor Stock is manager-only in V4 (agents: no dead section).
export function canSeeFloorStock({ role, approved = true } = {}) {
    return !!approved && isManagerRole(role);
}

// Live row statuses, updated by the tools themselves (no extra
// reads): Day Close from its day-state load, Month Setup after
// its card first opens. Defaults match the preview.
const toolStatus = { 'day-close': 'Not started', 'month-setup': 'Check' };
if (typeof window !== 'undefined') {
    window.addEventListener('amolnama:day-close-status', (e) => {
        if (e.detail?.label) toolStatus['day-close'] = e.detail.label;
        const el = document.querySelector('[data-cm-status="day-close"]');
        if (el) el.textContent = toolStatus['day-close'];
    });
    window.addEventListener('amolnama:month-setup-status', (e) => {
        if (e.detail?.label) toolStatus['month-setup'] = e.detail.label;
        const el = document.querySelector('[data-cm-status="month-setup"]');
        if (el) el.textContent = toolStatus['month-setup'];
    });
}

// Report V5 tabs. Stock is manager-only; agents never get a dead tab.
export function reportTabs({ role, approved = true } = {}) {
    const tabs = [{ id: 'items', label: 'Items' }];
    if (canSeeFloorStock({ role, approved })) tabs.push({ id: 'stock', label: 'Stock' });
    tabs.push({ id: 'transactions', label: 'Transactions' });
    return tabs;
}

function selectReportTab(id) {
    document.querySelectorAll('[data-report-tab]').forEach(btn => {
        const on = btn.dataset.reportTab === id;
        btn.setAttribute('aria-selected', String(on));
        btn.classList.toggle('on', on);
    });
    document.querySelectorAll('.report-pane').forEach(pane => {
        pane.hidden = pane.id !== `report-pane-${id}`;
    });
}

const STYLE = `<style>
.cm-act{width:100%;min-height:54px;border:0;border-bottom:1px solid var(--border-color);background:none;font:inherit;display:flex;align-items:center;gap:10px;padding:8px 0;text-align:left;cursor:pointer;color:var(--text-primary);box-sizing:border-box}
.cm-act:last-child{border-bottom:0}
.cm-act-text{min-width:0}
.cm-act-text b{font-size:.95rem;font-weight:800;display:block}
.cm-act-text small{display:block;color:var(--text-secondary);font-weight:650;font-size:.8rem;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cm-status{margin-left:auto;font-weight:800;color:var(--text-secondary);font-size:.82rem;white-space:nowrap;text-align:right}
.cm-go{width:18px;height:18px;flex:none;color:#cbd5e1;transition:transform .2s ease}
.cm-act[aria-expanded="true"] .cm-go{transform:rotate(90deg)}
.cm-act:focus-visible{outline:3px solid #15803d;outline-offset:-3px;border-radius:10px}
.cm-panel{margin-top:10px}
.cm-panel[hidden]{display:none}
.cm-panel .eod-card{margin-bottom:0;border:0;box-shadow:none;padding:4px 0 0}
.cm-panel .eod-head{display:none}
</style>`;

// Report card: closed every Center open, tap header to open.
// Bound once; state lives in the DOM so report re-renders (which
// only refill the lists) keep it. Floor Stock follows role here
// and in reports.js (both normalized manager roles only).
export function initCenterCards() {
    if (typeof document === 'undefined') return;
    const approved = !!AppState.currentUser && AppState.isApproved !== false;
    const canStock = canSeeFloorStock({ role: AppState.currentUserRole, approved });
    const floor = document.getElementById('floor-stock-section');
    if (floor) floor.style.display = canStock ? '' : 'none';
    const sub = document.getElementById('report-card-sub');
    if (sub) sub.textContent = canStock
        ? 'Items · Stock · Transactions' : 'Items · Transactions';
    document.querySelectorAll('[data-report-tab]').forEach(btn => {
        if (btn.dataset.reportTab === 'stock') btn.hidden = !canStock;
        if (btn.dataset.reportTabBound === '1') return;
        btn.dataset.reportTabBound = '1';
        btn.addEventListener('click', () => selectReportTab(btn.dataset.reportTab));
    });
    document.querySelectorAll('[data-report-more]').forEach(btn => {
        if (btn.dataset.reportMoreBound === '1') return;
        btn.dataset.reportMoreBound = '1';
        btn.addEventListener('click', () => {
            const list = document.getElementById(
                btn.dataset.reportMore === 'stock' ? 'floor-stock-list' : 'inventory-list');
            if (!list) return;
            const open = list.classList.toggle('show-all');
            btn.setAttribute('aria-expanded', String(open));
            btn.textContent = open ? 'Show less'
                : (btn.dataset.reportMore === 'stock' ? 'Show all stock' : 'Show all items');
        });
    });
    selectReportTab('items'); // Report opens on Items, every Center open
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
    const section = document.getElementById('manager-tools-section');
    const root = document.getElementById('center-menu-root');
    if (!section || !root) return;
    const tabs = managerToolTabs({
        role: AppState.currentUserRole,
        eodEnabled: isEodEnabled(),
        monthEnabled: isMonthSetupEnabled(AppState),
        approved: !!AppState.currentUser && AppState.isApproved !== false
    });
    section.hidden = tabs.length === 0;
    let openTab = null; // closed by default, every Center open
    let toolsOpen = false; // Manager Tools card closed by default
    const nextLabel = monthContext(getBusinessISODate())?.nextLabel || '';

    function render() {
        const head = section.querySelector('[data-cm-toggle]');
        const body = document.getElementById('manager-tools-body');
        if (head) head.setAttribute('aria-expanded', String(toolsOpen));
        if (body) body.hidden = !toolsOpen;
        const sub = document.getElementById('manager-tools-sub');
        if (sub) sub.textContent = tabs.map(tab => tab.short).join(' · ');
        const sum = document.getElementById('manager-tools-sum');
        if (sum) sum.textContent = `${tabs.length} tool${tabs.length === 1 ? '' : 's'}`;
        root.innerHTML = tabs.length ? `${STYLE}${tabs.map(tab => `
            <button type="button" class="cm-act" data-cm-tab="${tab.id}"
                aria-expanded="${openTab === tab.id}"
                aria-controls="center-panel-${tab.id}">
                <span class="cm-act-text"><b>${tab.label}</b><small>${
                    tab.id === 'month-setup' && nextLabel
                        ? `Next month · ${nextLabel}` : tab.detail}</small></span>
                <span class="cm-status" data-cm-status="${tab.id}">${
                    toolStatus[tab.id] ?? tab.status}</span>
                <svg class="cm-go" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
            </button>`).join('')}` : '';
        document.querySelectorAll('[data-center-panel]').forEach(panel => {
            panel.hidden = panel.dataset.centerPanel !== openTab;
        });
        root.querySelectorAll('[data-cm-tab]').forEach(btn =>
            btn.addEventListener('click', () => {
                openTab = nextCenterMenuTab(openTab, btn.dataset.cmTab);
                render();
                // Month Setup reads only when first opened.
                if (openTab === 'month-setup') openMonthSetupPanel();
            }));
    }
    const head = section.querySelector('[data-cm-toggle]');
    if (head) {
        head.onclick = () => {
            toolsOpen = !toolsOpen;
            if (!toolsOpen) openTab = null;
            render();
        };
    }
    render();
}
