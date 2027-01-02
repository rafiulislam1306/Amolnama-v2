import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { managerToolTabs, nextCenterMenuTab, canSeeFloorStock, reportTabs } from '../src/features/center-menu.js';
import { handoverHeader } from '../src/features/eod/handover-ui.js';

test('manager tools V5: Day Close, Stock In, Month Setup rows with status', () => {
    const tabs = managerToolTabs({ role: 'admin', eodEnabled: true, monthEnabled: true });
    assert.deepEqual(tabs.map(t => t.label), ['Day Close', 'Stock In', 'Month Setup']);
    assert.deepEqual(tabs.map(t => t.detail),
        ['Check & submit today', 'Add lifting stock', 'Next month']);
    assert.deepEqual(tabs.map(t => t.status), ['Not started', '', 'Check']);
    assert.deepEqual(tabs.map(t => t.short), ['Day Close', 'Stock In', 'Month']);
    assert.equal(nextCenterMenuTab(null, 'day-close'), 'day-close');
    assert.equal(nextCenterMenuTab('day-close', 'day-close'), null);
    assert.equal(nextCenterMenuTab('day-close', 'month-setup'), 'month-setup');
});

test('manager tools V5: agents see nothing, flags and approval preserved', () => {
    assert.deepEqual(managerToolTabs({ role: 'agent', eodEnabled: true, monthEnabled: true }), []);
    assert.deepEqual(managerToolTabs({ role: 'floor_agent', eodEnabled: true, monthEnabled: true }), []);
    // EOD flag OFF: no Day Close. Month flag OFF: no Month Setup.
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

test('handover header V5: manager progress, agent own status', () => {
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

test('center V5 layout: hero + 3 groups, Report tabs one pane at a time', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    const order = [
        'class="center-hero"', '<h2>Center</h2>', 'id="financial-date-label"',
        'id="report-date-picker"', 'id="report-last-synced"',
        'id="report-profile-card-container"',
        // 1 Cash Handover
        'id="cash-handover-root"',
        // 2 Report: Items, Floor Stock, Transactions in one card
        'id="center-report-card"', 'id="report-card-sub"',
        'Items · Stock · Transactions',
        'id="items-sold-summary"', 'id="center-report-body"',
        'role="tablist" aria-label="Report sections"',
        'data-report-tab="items"', 'data-report-tab="stock"',
        'data-report-tab="transactions"',
        'id="report-pane-items"', 'Items &amp; Services',
        'id="items-pane-summary"', 'id="items-services-section"',
        'id="inventory-list"', 'data-report-more="items"', 'Show all items',
        'id="report-pane-stock"', 'id="floor-stock-section"',
        '>Floor Stock<', '>Expected<', 'id="floor-stock-list"',
        'data-report-more="stock"', 'Show all stock',
        'id="report-pane-transactions"', 'id="personal-ledger-search"',
        '<span>Filter</span>', 'id="personal-advanced-filters"',
        'aria-label="Report category filters"', '>Payment</span>',
        'id="personal-agent-filter"', 'id="personal-sort-filter"',
        'id="history-log"', 'View Trash',
        // 3 Manager Tools: Day Close, Stock In, Month Setup panels
        'id="manager-tools-section" hidden', '>Manager Tools<',
        'id="manager-tools-sub"', 'id="manager-tools-sum"',
        'id="manager-tools-body"', 'id="center-menu-root"',
        'data-center-panel="day-close" hidden', 'id="eod-reconciliation-root"',
        'data-center-panel="stock-in" hidden', 'id="stock-in-bar"',
        'data-center-panel="month-setup" hidden', 'id="month-setup-root"'
    ];
    let last = -1;
    for (const marker of order) {
        const at = center.indexOf(marker);
        assert.ok(at > last, `${marker} out of V5 order`);
        last = at;
    }
    // One Report card, one Manager Tools card; no old separate cards.
    assert.equal(center.match(/class="center-card[ "]/g).length, 2);
    assert.ok(!center.includes('data-center-card-toggle="items-services-body"'));
    assert.ok(!center.includes('data-center-card-toggle="floor-stock-body"'));
    assert.ok(!center.includes('Sales Dashboard'));
    assert.match(center, /placeholder="Search"/);
    // V5 panes: Items first, Stock/Transactions hidden, one at a time.
    assert.match(center, /data-report-tab="items" aria-selected="true"/);
    assert.match(center, /data-report-tab="stock" aria-selected="false" aria-controls="report-pane-stock" hidden/);
    assert.match(center, /id="report-pane-items" role="tabpanel">/);
    assert.match(center, /id="report-pane-stock" role="tabpanel" hidden/);
    assert.match(center, /id="report-pane-transactions" role="tabpanel" hidden/);
    // Category pills live inside the Filter panel now, not outside.
    assert.ok(center.indexOf('id="personal-advanced-filters"')
        < center.indexOf('aria-label="Report category filters"'));
    assert.ok(center.indexOf('aria-label="Report category filters"')
        < center.indexOf('id="personal-active-filters"'));
    assert.ok(!center.includes('<span>Options</span>'));
    assert.match(center, /class="report-trash" onclick="openTrash\(\)"/);
    // Closed by default with summaries + standard chevron.
    assert.match(center, /data-center-card-toggle="center-report-body" aria-expanded="false"/);
    assert.match(center, /id="center-report-body" class="center-card-body" hidden/);
    assert.match(center, /<span class="center-card-sum" id="items-sold-summary">0 sold<\/span>/);
    assert.match(center, /data-cm-toggle aria-expanded="false" aria-controls="manager-tools-body"/);
    assert.match(center, /id="manager-tools-body" class="center-card-body" hidden/);
    assert.match(center, /Day Close · Stock In · Month/);
    assert.match(center, /<span class="center-card-sum" id="manager-tools-sum">3 tools<\/span>/);
    assert.ok(center.includes('<path d="m6 9 6 6 6-6"/>'));
    assert.ok(!center.includes('⌄') && !center.includes('⌃'));
    // Filter/history controls preserved inside Report.
    for (const id of ['personal-filter-toggle', 'personal-advanced-filters',
        'personal-agent-filter', 'personal-sort-filter', 'personal-active-filters',
        'personal-history-filter']) {
        assert.ok(center.includes(`id="${id}"`), id);
    }
    const ui = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(ui, /let openTab = null; \/\/ closed by default/);
    assert.match(ui, /let toolsOpen = false; \/\/ Manager Tools card closed by default/);
    assert.match(ui, /isMonthSetupEnabled\(AppState\)/);
    assert.match(ui, /openMonthSetupPanel\(\)/);
    assert.match(ui, /Next month · \$\{nextLabel\}/);
    assert.match(ui, /data-cm-status/);
    const main = fs.readFileSync('src/main.js', 'utf8');
    assert.match(main, /initHandoverCard\(\{ embedded: true, startClosed: true \}\)/);
    assert.match(main, /initMonthSetupCard\(\{ embedded: true \}\)/);
    assert.match(main, /initCenterMenu\(\)/);
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /#tab-report \{[^}]*padding-bottom: calc\(32px \+ env\(safe-area-inset-bottom\)\)/s);
    assert.match(css, /\.center-report-card \{ overflow: visible; \}/);
    assert.match(css, /\.report-seg button\.on/);
    assert.match(css, /#inventory-list:not\(\.show-all\) > \.report-item-row:nth-child\(n\+5\)/);
    assert.match(css, /#floor-stock-list:not\(\.show-all\) > \.report-stock-row:nth-child\(n\+5\)/);
});

test('center V5: Stock tab manager only, hero + PDF ids preserved', () => {
    for (const role of ['admin', 'super_admin', 'Super Admin', 'manager', 'owner']) {
        assert.equal(canSeeFloorStock({ role }), true, role);
    }
    for (const role of ['agent', 'floor_agent', 'Floor Agent', '']) {
        assert.equal(canSeeFloorStock({ role }), false, role);
    }
    assert.equal(canSeeFloorStock({ role: 'manager', approved: false }), false);
    assert.deepEqual(reportTabs({ role: 'manager' }).map(t => t.label),
        ['Items', 'Stock', 'Transactions']);
    assert.deepEqual(reportTabs({ role: 'agent' }).map(t => t.label),
        ['Items', 'Transactions']);
    assert.deepEqual(reportTabs({ role: 'admin', approved: false }).map(t => t.id),
        ['items', 'transactions']);
    const menu = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(menu, /Items · Transactions/);
    assert.match(menu, /selectReportTab\('items'\)/);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    // Hero unchanged: Expected big first, Cash/MFS/ERS, detail on tap.
    assert.ok(reports.indexOf('center-hero-big') < reports.indexOf('class="center-nums"'));
    assert.match(reports, /center-hero-label">Expected Cash/);
    for (const id of ['tot-cash-sales', 'tot-mfs', 'tot-ers',
        'center-tot-expected', 'center-tot-drops', 'center-cash-accordion']) {
        assert.ok(reports.includes(`id="${id}"`), id);
    }
    assert.match(fs.readFileSync('index.html', 'utf8'),
        /downloadReportAsPDF\('tab-report', 'Center_Report'\)/);
    assert.ok(!reports.includes('Center Report</h3>'));
    assert.ok(!reports.includes('Sales Dashboard'));
    assert.match(reports, /items-sold-summary/);
    assert.match(reports, /items-pane-summary/);
    assert.match(reports, /report-stock-row/);
    assert.match(reports, /data-stock-expected/);
    assert.match(reports, /Start \$\{fmt\(d\.open\)\}/);
    assert.match(reports, /'low' : 'left'/);
    assert.match(reports, /Show all items/);
    assert.match(reports, /Show all stock/);
    assert.match(reports, /sold`/);
    assert.match(reports, /isManagerRole\(AppState\.currentUserRole\)/);
    // PDF reads closed (hidden) Report content via textContent.
    assert.match(reports, /center-tot-drops'\)\?\.textContent/);
    assert.match(reports, /cols\[0\]\.textContent/);
    assert.match(reports, /#floor-stock-list > \.report-stock-row/);
    assert.match(reports, /#inventory-list > div/);
    const month = fs.readFileSync('src/features/month-setup-ui.js', 'utf8');
    assert.match(month, /Month Setup/);
    assert.ok(!month.includes('⌄') && !month.includes('⌃'));
    const notices = fs.readFileSync('src/utils/update-notices.js', 'utf8');
    assert.match(notices, /2027-01-02-center-v5/);
});

test('center V5: date pill label', async () => {
    const { centerDateLabel } = await import('../src/utils/helpers.js');
    assert.equal(centerDateLabel('2027-01-02', '2027-01-02'), 'Today · 2 Jan');
    assert.equal(centerDateLabel('2027-01-01', '2027-01-02'), '1 Jan');
    assert.equal(centerDateLabel('2026-12-31', '2027-01-02'), '31 Dec 2026');
});

test('center V5 phone polish: short labels, wrapped names, compact rows', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    assert.match(center, /placeholder="Search"/);
    assert.ok(!center.includes('Search transactions'));
    for (const label of ['>Newest<', '>Oldest<', '>Highest<', '>Lowest<']) {
        assert.ok(center.includes(label), label);
    }
    assert.ok(!center.includes('Newest First'));
    const css = fs.readFileSync('src/style.css', 'utf8');
    assert.match(css, /Report V5 phone polish/);
    assert.match(css, /#report-pane-transactions \.ledger-filter-pills-scroll \{[^}]*flex-wrap: wrap/s);
    assert.match(css, /#history-log \.tx-name \{[^}]*white-space: normal/s);
    assert.match(css, /#history-log \.tx-row \{ padding: 12px/s);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    assert.match(reports, /history-item tx-row/);
    assert.match(reports, /class="tx-name"/);
});
