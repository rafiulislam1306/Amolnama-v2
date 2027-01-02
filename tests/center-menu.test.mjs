import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { managerToolTabs, nextCenterMenuTab, canSeeFloorStock } from '../src/features/center-menu.js';
import { handoverHeader } from '../src/features/eod/handover-ui.js';
import { centerHeroSyncState, centerHeroStatusText } from '../src/utils/helpers.js';

test('manager tools V9: Day Close, Stock In, Month Setup rows with status', () => {
    const tabs = managerToolTabs({ role: 'admin', eodEnabled: true, monthEnabled: true });
    assert.deepEqual(tabs.map(t => t.label), ['Day Close', 'Stock In', 'Month Setup']);
    assert.deepEqual(tabs.map(t => t.detail),
        ['Check & submit today', 'Add lifting stock', 'Create month sheet']);
    assert.deepEqual(tabs.map(t => t.status), ['Not started', '', 'Check']);
    assert.deepEqual(tabs.map(t => t.short), ['Day Close', 'Stock In', 'Month']);
    assert.equal(nextCenterMenuTab(null, 'day-close'), 'day-close');
    assert.equal(nextCenterMenuTab('day-close', 'day-close'), null);
    assert.equal(nextCenterMenuTab('day-close', 'month-setup'), 'month-setup');
});

test('manager tools V9: agents see nothing, flags and approval preserved', () => {
    assert.deepEqual(managerToolTabs({ role: 'agent', eodEnabled: true, monthEnabled: true }), []);
    assert.deepEqual(managerToolTabs({ role: 'floor_agent', eodEnabled: true, monthEnabled: true }), []);
    // Explicit Settings OFF: no Day Close / Month Setup rows.
    assert.deepEqual(managerToolTabs({ role: 'manager', eodEnabled: false, monthEnabled: false })
        .map(t => t.id), ['stock-in']);
    assert.deepEqual(managerToolTabs({ role: 'manager', eodEnabled: false, monthEnabled: true })
        .map(t => t.id), ['stock-in', 'month-setup']);
    assert.deepEqual(managerToolTabs({ role: 'manager', eodEnabled: true, monthEnabled: false })
        .map(t => t.id), ['day-close', 'stock-in']);
    // Normalized Admin/Manager/Owner incl. label variants.
    for (const role of ['owner', 'super_admin', 'Super Admin', 'Center Admin',
        'Floor Manager', 'center_manager', 'System Owner']) {
        assert.equal(managerToolTabs({ role, eodEnabled: true, monthEnabled: true }).length, 3, role);
    }
    assert.deepEqual(managerToolTabs(
        { role: 'admin', eodEnabled: true, monthEnabled: true, approved: false }), []);
});

test('handover header V9: manager progress, agent own status', () => {
    assert.deepEqual(handoverHeader({ manager: true, done: 0, total: 6 }),
        { summary: '0/6 approved', subtitle: 'Waiting: 6 agents', percent: 0 });
    assert.deepEqual(handoverHeader({ manager: true, done: 5, total: 6 }),
        { summary: '5/6 approved', subtitle: 'Waiting: 1 agent', percent: 83 });
    assert.equal(handoverHeader({ manager: true, done: 6, total: 6 }).subtitle,
        'Final count missing');
    assert.equal(handoverHeader({ manager: true, done: 6, total: 6, ready: true }).subtitle,
        'Ready');
    assert.deepEqual(handoverHeader({ manager: false, mineStatus: '' }),
        { summary: 'Pending', subtitle: 'Your handover', percent: 0 });
    assert.equal(handoverHeader({ manager: false, mineStatus: 'declared' }).percent, 50);
    assert.equal(handoverHeader({ manager: false, mineStatus: 'approved' }).summary,
        '✓ Approved');
    const ui = fs.readFileSync('src/features/eod/handover-ui.js', 'utf8');
    assert.match(ui, /class="ho-bar" role="progressbar"/);
    assert.match(ui, /Cash given \(৳\)/);
    assert.match(ui, /MFS given \(৳\)/);
    assert.match(ui, /data-ho-card-toggle/);
});

test('center layout: hero, handover, tools, open Items Stock Transactions', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    const order = [
        'class="center-hero"', '<h2>Center</h2>', 'id="financial-date-label"',
        'id="report-date-picker"', 'id="report-last-synced"',
        'id="report-profile-card-container"',
        // 1 Cash Handover
        'id="cash-handover-root"',
        // 2 Manager Tools: Day Close, Stock In, Month Setup panels
        'id="manager-tools-section" hidden', '>Manager Tools<',
        'id="manager-tools-sub"', 'id="manager-tools-sum"',
        'id="manager-tools-body"', 'id="center-menu-root"',
        'data-center-panel="day-close" hidden', 'id="eod-reconciliation-root"',
        'data-center-panel="stock-in" hidden', 'id="stock-in-bar"',
        'data-center-panel="month-setup" hidden', 'id="month-setup-root"',
        // 3 Items open card
        'id="center-items-card"', 'Items &amp; Services Sold',
        'id="items-services-section"',
        'id="inventory-list"', 'data-report-more="items"', 'Show all items',
        // 4 Stock open table, signed In/Out one column
        'id="floor-stock-section"', '>Floor Stock<',
        'id="stock-low-summary"', 'class="stock-table"',
        '<th scope="col">Item</th>', '<th scope="col">Start</th>',
        '<th scope="col">In/Out</th>', '<th scope="col">Sold</th>',
        '<th scope="col">Left</th>', 'id="floor-stock-list"',
        'data-report-more="stock"', 'Show all stock',
        // 5 Transactions open card
        'id="center-transactions-card"', '>Transaction History<',
        'id="personal-ledger-search"',
        '<span>Filter</span>', 'id="personal-advanced-filters"', '>Type</span>',
        'aria-label="Report category filters"', '>Payment</span>',
        'id="personal-agent-filter"', 'id="personal-sort-filter"',
        'id="history-log"', 'View Trash'
    ];
    let last = -1;
    for (const marker of order) {
        const at = center.indexOf(marker);
        assert.ok(at > last, `${marker} out of Center order`);
        last = at;
    }
    // No Report wrapper, no tabs, no separate In/Out columns.
    assert.ok(!center.includes('center-report-card'));
    assert.ok(!center.includes('role="tablist"'));
    assert.ok(!center.includes('data-report-tab'));
    assert.ok(!center.includes('<th scope="col">In</th>'));
    assert.ok(!center.includes('<th scope="col">Out</th>'));
    assert.ok(!center.includes('Sales Dashboard'));
    assert.match(center, /placeholder="Search"/);
    // Open cards: static heads, bodies visible (not hidden/toggle).
    assert.equal(center.match(/center-card-head-static/g).length, 3);
    assert.ok(!center.includes('data-center-card-toggle'));
    // Manager Tools still closed by default with summary + chevron.
    assert.match(center, /data-cm-toggle aria-expanded="false" aria-controls="manager-tools-body"/);
    assert.match(center, /id="manager-tools-body" class="center-card-body" hidden/);
    assert.match(center, /Day Close · Stock In · Month/);
    assert.match(center, /<span class="center-card-sum" id="manager-tools-sum">3 tools<\/span>/);
    assert.ok(center.includes('<path d="m6 9 6 6 6-6"/>'));
    assert.ok(!center.includes('⌄') && !center.includes('⌃'));
    // Category pills live inside the Filter panel.
    assert.ok(center.indexOf('id="personal-advanced-filters"')
        < center.indexOf('aria-label="Report category filters"'));
    assert.ok(center.indexOf('aria-label="Report category filters"')
        < center.indexOf('id="personal-active-filters"'));
    assert.match(center, /class="report-trash" onclick="openTrash\(\)"/);
    for (const id of ['personal-filter-toggle', 'personal-advanced-filters',
        'personal-agent-filter', 'personal-sort-filter', 'personal-active-filters',
        'personal-history-filter']) {
        assert.ok(center.includes(`id="${id}"`), id);
    }
    const ui = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(ui, /let openTab = null; \/\/ closed by default/);
    assert.match(ui, /let toolsOpen = false; \/\/ Manager Tools card closed by default/);
    assert.ok(!ui.includes('reportTabs'));
    assert.ok(!ui.includes('selectReportTab'));
    const main = fs.readFileSync('src/main.js', 'utf8');
    assert.match(main, /initHandoverCard\(\{ embedded: true, startClosed: true \}\)/);
    assert.match(main, /initMonthSetupCard\(\{ embedded: true \}\)/);
    assert.match(main, /initCenterMenu\(\)/);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /#tab-report \{[^}]*padding-bottom: calc\(32px \+ env\(safe-area-inset-bottom\)\)/s);
    assert.match(css, /#tab-report \.center-transactions-card \{ overflow: hidden; \}/);
    assert.match(css, /\.stock-table th:first-child/);
    assert.match(css, /\.stock-table \.stock-plus/);
    assert.match(css, /\.stock-table \.stock-minus/);
    assert.match(css, /#inventory-list:not\(\.show-all\) > \.report-item-row:nth-child\(n\+5\)/);
    assert.match(css, /#floor-stock-list:not\(\.show-all\) > \.report-stock-row:nth-child\(n\+5\)/);
});

test('center V13: Stock manager only, signed In/Out, hero + PDF preserved', () => {
    for (const role of ['admin', 'super_admin', 'Super Admin', 'manager', 'owner']) {
        assert.equal(canSeeFloorStock({ role }), true, role);
    }
    for (const role of ['agent', 'floor_agent', 'Floor Agent', '']) {
        assert.equal(canSeeFloorStock({ role }), false, role);
    }
    assert.equal(canSeeFloorStock({ role: 'manager', approved: false }), false);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.ok(reports.indexOf('center-hero-big') < reports.indexOf('center-nums-two'));
    assert.match(reports, /center-hero-label">Expected Cash/);
    for (const id of ['tot-mfs', 'tot-ers',
        'center-tot-expected', 'center-tot-drops', 'center-cash-accordion']) {
        assert.ok(reports.includes(`id="${id}"`), id);
    }
    assert.ok(!reports.includes('id="tot-cash-sales"'));
    assert.match(reports, /centerPdfTotals = \{/);
    assert.match(reports, /cashSales = pdfMoney\(centerPdfTotals\.cashSales\)/);
    assert.match(fs.readFileSync('index.html', 'utf8'),
        /downloadReportAsPDF\('tab-report', 'Center_Report'\)/);
    assert.ok(!reports.includes('Sales Dashboard'));
    assert.ok(!reports.includes('items-sold-summary'));
    assert.match(reports, /stock-low-summary/);
    assert.ok(!reports.includes('transactions-summary'));
    assert.match(reports, /<tr class="report-stock-row/);
    assert.match(reports, /data-stock-expected/);
    assert.match(reports, /inOut > 0 \? `\+\$\{fmt\(inOut\)\}`/);
    assert.match(reports, /replace\('-', '−'\)/);
    assert.match(reports, /stock-plus/);
    assert.match(reports, /stock-minus/);
    assert.match(reports, /Show all items/);
    assert.match(reports, /Show all stock/);
    assert.match(reports, /isManagerRole\(AppState\.currentUserRole\)/);
    assert.match(reports, /#floor-stock-list > \.report-stock-row/);
    assert.match(reports, /#inventory-list > div/);
    const notices = fs.readFileSync('src/utils/update-notices.js', 'utf8');
    assert.match(notices, /2027-01-02-center-v13/);
});

test('center V9: date pill label', async () => {
    const { centerDateLabel } = await import('../src/utils/helpers.js');
    assert.equal(centerDateLabel('2027-01-02', '2027-01-02'), 'Today · 2 Jan');
    assert.equal(centerDateLabel('2027-01-01', '2027-01-02'), '1 Jan');
    assert.equal(centerDateLabel('2026-12-31', '2027-01-02'), '31 Dec 2026');
});

test('center V9 phone polish: short labels, wrapped names, compact rows', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /placeholder="Search"/);
    assert.ok(!center.includes('Search transactions'));
    for (const label of ['>Newest<', '>Oldest<', '>Highest<', '>Lowest<']) {
        assert.ok(center.includes(label), label);
    }
    assert.ok(!center.includes('Newest First'));
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Transactions phone polish/);
    assert.match(css, /\.center-transactions-card \.ledger-filter-pills-scroll \{[^}]*flex-wrap: wrap/s);
    assert.match(css, /#history-log \.tx-name \{[^}]*white-space: normal/s);
    assert.match(css, /#history-log \.tx-row \{ padding: 12px/s);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.match(reports, /history-item tx-row/);
    assert.match(reports, /class="tx-name"/);
});

test('center V9 polish: summary pills, even rows, clean Filter', () => {
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center V9 polish/);
    assert.match(css, /#tab-report \.center-card-sum \{[^}]*border-radius: 999px/s);
    assert.match(css, /#tab-report \.report-item-qty \{[^}]*border-radius: 9px/s);
    assert.match(css, /#tab-report \.stock-table tbody tr:nth-child\(even\) td/);
    assert.match(css, /#tab-report \.center-transactions-card \.ledger-filter-bar \{[^}]*background: none/s);
    assert.match(css, /#tab-report #history-log \.tx-row \{[^}]*border-bottom: 1px solid/s);
    const ho = fs.readFileSync('src/features/eod/handover-ui.js', 'utf8');
    assert.match(ho, /\.ho-prog\{[^}]*border-radius:999px/);
    const menu = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(menu, /\.cm-status\{[^}]*border-radius:999px/);
    assert.match(menu, /\.cm-status:empty\{display:none\}/);
});


test('center V10: Stock table flush, low row marked, rest unchanged', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /center-stock-card" id="floor-stock-section"/);
    assert.match(center, /<span class="center-card-title">Floor Stock<\/span>/);
    assert.ok(!center.includes('Floor · Expected'));
    assert.ok(!center.includes('center-stock-head-text'));
    assert.match(center, /center-stock-low-sum" id="stock-low-summary" hidden/);
    assert.match(center, /center-card-body center-stock-body/);
    assert.ok(!center.includes('stock-table-wrap'));
    assert.match(center, /<colgroup><col style="width:37%"><col><col><col><col style="width:17%"><\/colgroup>/);
    assert.match(center, /class="report-more stock-more" data-report-more="stock"/);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center V10 Stock/);
    assert.match(css, /#tab-report \.center-stock-card \.center-stock-body \{ padding: 0; margin: 0; \}/);
    assert.match(css, /\.center-stock-card \.stock-table \{[^}]*margin: 0; border: 0; border-radius: 0;/s);
    assert.match(css, /#tab-report \.center-stock-card \.stock-table td \{\s+height: 48px;/);
    assert.match(css, /tr\.low-row td:first-child \{\s+box-shadow: inset 3px 0/);
    assert.match(css, /\.center-stock-low-sum\.is-low/);
    assert.match(css, /#tab-report \.stock-more::after/);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.match(reports, /low \? ' low-row' : ''/);
    assert.match(reports, /classList\.toggle\('is-low', lowStockCount > 0\)/);
    assert.match(reports, /stockLowEl\.hidden = lowStockCount === 0/);
    assert.match(css, /\.center-stock-low-sum\[hidden\] \{ display: none; \}/);
});

test('center Items flush like Stock: list to card border, no nested card', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /center-items-card" id="center-items-card"/);
    assert.match(center, /<span class="center-card-title">Items &amp; Services Sold<\/span>/);
    assert.ok(!center.includes('items-sold-summary'));
    assert.ok(!center.includes('<small>Items &amp; Services</small>'));
    assert.match(center, /center-card-body center-items-body/);
    assert.match(center, /class="report-more items-more" data-report-more="items"/);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center Items flush/);
    assert.match(css, /#tab-report \.center-items-card \.center-items-body \{ padding: 0; margin: 0; \}/);
    assert.match(css, /\.center-items-card #inventory-list \{[^}]*margin: 0; padding: 0; border: 0 !important;[^}]*border-radius: 0 !important; box-shadow: none !important;/s);
    assert.match(css, /\.center-items-card \.report-item-row \{[^}]*padding: 10px 18px;/s);
    assert.match(css, /#tab-report \.items-more \{[^}]*border-top: 1px solid var\(--hairline\);[^}]*border-radius: 0;[^}]*margin: 0;/s);
    assert.match(css, /#tab-report \.items-more\[hidden\]/);
});

test('center Transactions flush like Items/Stock: single header, no nested card', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /center-transactions-card" id="center-transactions-card"/);
    assert.match(center, /<span class="center-card-title">Transaction History<\/span>/);
    assert.ok(!center.includes('transactions-summary'));
    assert.ok(!center.includes('<small>Today</small>'));
    assert.match(center, /center-card-body center-transactions-body/);
    assert.match(center, /<div id="history-log">/);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center Transactions flush/);
    assert.match(css, /#tab-report \.center-transactions-card \.center-transactions-body \{\s+padding: 0; margin: 0;/);
    assert.match(css, /\.center-transactions-card \.ledger-filter-bar \{[^}]*margin: 0; padding: 12px 18px 10px; border: 0; border-radius: 0;/s);
    assert.match(css, /\.center-transactions-card \.ledger-advanced-panel \{[^}]*margin: 10px -18px -10px;[^}]*border-radius: 0;/s);
    assert.match(css, /\.center-transactions-card #history-log \.tx-row \{[^}]*padding: 11px 18px !important;[^}]*border-radius: 0 !important;/s);
    assert.match(css, /\.center-transactions-card \.report-trash \{[^}]*margin: 0;[^}]*border-top: 1px solid var\(--hairline\); border-radius: 0;/s);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.ok(!reports.includes('transactions-summary'));
    assert.ok(!reports.includes('personalCountLabel'));
    assert.ok(!reports.includes('personalCountBar'));
});

test('center V11 Transactions filter: compact chips, badge, Reset and Show results', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /id="personal-filter-badge" class="ledger-filter-badge"/);
    assert.match(center, /onclick="resetPersonalFilter\(\)">Reset<\/button>/);
    assert.match(center, /onclick="toggleLedgerFilters\('personal'\)">Show results<\/button>/);
    assert.ok(!center.includes('>Reset All</button>'));
    assert.ok(!center.includes('>Done</button>'));
    for (const label of ['Type', 'Payment', 'Status', 'Agent', 'Sort']) {
        assert.match(center, new RegExp(`>${label}<`));
    }
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center V11 Transactions filter/);
    assert.match(css, /\.center-transactions-card \.desk-filter-pill,\s+#tab-report \.center-transactions-card \.ledger-seg-btn \{\s+min-height: 34px; height: 34px; padding: 0 11px;/s);
    assert.match(css, /\.center-transactions-card \.ledger-advanced-panel \{\s+margin: 12px -18px -12px; padding: 14px 18px 0;/s);
    assert.match(css, /\.center-transactions-card \.ledger-advanced-footer \{\s+display: flex; gap: 9px; margin: 0 -18px; padding: 11px 18px;/s);
    assert.match(css, /\.center-transactions-card \.ledger-reset-link \{\s+flex: 0 0 104px; min-height: 46px;/s);
    assert.match(css, /\.center-transactions-card \.ledger-done-btn \{\s+flex: 1; min-height: 46px;/s);
    const notices = fs.readFileSync('src/utils/update-notices.js', 'utf8');
    assert.match(notices, /2027-01-02-center-v11/);
});


test('center V15 hero: Expected Cash once, MFS + ERS Today, formula conditional', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    // Date pill before PDF, as previewed.
    assert.ok(center.indexOf('id="financial-date-label"')
        < center.indexOf('class="center-pdf-btn"'));
    assert.match(center, /class="center-hero-status"/);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.match(reports, /Tap for<br>cash detail ›/);
    assert.match(reports, /floorManagerDrops === 0 \? ''/);
    assert.match(reports, /Cash sales \$\{signed\(myCash\)\}/);
    assert.match(reports, /Cash actions \$\{signed\(Math\.abs\(floorManagerDrops\)\)\}/);
    assert.match(reports, /<small>MFS<\/small>/);
    assert.match(reports, /<small>ERS Today<\/small>/);
    assert.ok(!reports.includes('<small>Cash</small>'));
    assert.ok(!reports.includes('<small>ERS</small>'));
    assert.equal((reports.match(/center-hero-label">Expected Cash/g) || []).length, 1);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Center V13 hero/);
    assert.match(css, /\.center-nums-two \{ grid-template-columns: repeat\(2,/);
    assert.match(css, /\.center-hero-note \{ display: none; \}/);
    // V15 sync pill: four exact preview states.
    assert.deepEqual(centerHeroSyncState({ syncedTime: '15:21' }),
        { state: 'synced', title: 'Synced', detail: '· 15:21' });
    assert.deepEqual(centerHeroSyncState({ syncing: true, syncedTime: '15:21' }),
        { state: 'syncing', title: 'Syncing', detail: '' });
    assert.deepEqual(centerHeroSyncState({ pending: 3, syncedTime: '15:21' }),
        { state: 'pending', title: '3 pending', detail: '· will sync' });
    assert.deepEqual(centerHeroSyncState({ offline: true, pending: 3, syncedTime: '15:21' }),
        { state: 'offline', title: 'Offline', detail: '· last synced 15:21' });
    assert.equal(centerHeroStatusText({ syncedTime: '15:21' }), 'Synced · 15:21');
    // Lock watermark replaces Day open/locked text in the hero.
    assert.match(center, /class="center-lock-mark" aria-hidden="true"/);
    assert.match(center, /class="lock-open"/);
    assert.match(center, /class="lock-shut"/);
    assert.ok(!center.includes('Day open</span>'));
    assert.match(reports, /hero\.classList\.toggle\('is-locked', isLocked\)/);
    assert.match(reports, /dayLabel === 'Locked' \|\| dayLabel === 'Submitted'/);
    assert.match(css, /Center V15/);
    assert.match(css, /\.center-lock-mark \{[\s\S]*opacity: 0\.11;/);
    assert.match(css, /\.center-hero\.is-locked \{[\s\S]*#06233c/);
    assert.match(css, /data-state="pending"/);
    assert.match(css, /data-state="offline"/);
    assert.match(css, /prefers-reduced-motion: reduce/);
    const notices = fs.readFileSync('src/utils/update-notices.js', 'utf8');
    assert.match(notices, /2027-01-02-center-v15/);
    // Day status reuses Day Close read via event, with date.
    assert.match(reports, /amolnama:day-close-status/);
    const eod = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
    assert.match(eod, /detail: \{ dateStr, label:/);
});
