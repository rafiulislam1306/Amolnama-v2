import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { managerToolTabs, nextCenterMenuTab, canSeeFloorStock } from '../src/features/center-menu.js';

test('manager tools: Day Close first (daily), Stock In second (occasional)', () => {
    assert.deepEqual(managerToolTabs({ role: 'admin', eodEnabled: true }).map(t => t.label),
        ['Day Close', 'Stock In']);
    assert.equal(nextCenterMenuTab(null, 'day-close'), 'day-close');
    assert.equal(nextCenterMenuTab('day-close', 'day-close'), null);
    assert.equal(nextCenterMenuTab('day-close', 'stock-in'), 'stock-in');
});

test('manager tools: agents see nothing, flag and approval preserved', () => {
    assert.deepEqual(managerToolTabs({ role: 'agent', eodEnabled: true }), []);
    assert.deepEqual(managerToolTabs({ role: 'floor_agent', eodEnabled: true }), []);
    assert.deepEqual(managerToolTabs({ role: 'manager', eodEnabled: false }).map(t => t.id), ['stock-in']);
    for (const role of ['owner', 'super_admin']) {
        assert.equal(managerToolTabs({ role, eodEnabled: true }).length, 2, role);
    }
    assert.deepEqual(managerToolTabs({ role: 'admin', eodEnabled: true, approved: false }), []);
});

test('center V3 layout: hero first, exact approved order, closed cards, search last', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="tab-floor"'));
    const order = [
        'class="center-hero"', '<h2>Center</h2>', 'id="financial-date-label"',
        'id="report-date-picker"', 'id="report-last-synced"',
        'id="report-profile-card-container"', 'id="cash-handover-root"',
        'id="center-menu-root"', 'data-center-panel="day-close" hidden',
        'data-center-panel="stock-in" hidden',
        'id="items-services-section"', 'id="items-sold-summary"',
        'id="floor-stock-section"', 'id="month-setup-root"',
        'id="personal-ledger-search"', 'id="history-log"', 'View Trash'
    ];
    let last = -1;
    for (const marker of order) {
        const at = center.indexOf(marker);
        assert.ok(at > last, `${marker} out of V3 order`);
        last = at;
    }
    // No duplicate dashboard; hero amounts render once by reports.js.
    assert.ok(!center.includes('Sales Dashboard'));
    assert.ok(!center.includes('id="tot-cash-sales"'));
    assert.match(center, /placeholder="Search transactions"/);
    // Items / Floor Stock closed by default with summaries.
    assert.match(center, /data-center-card-toggle="items-services-body" aria-expanded="false"/);
    assert.match(center, /id="items-services-body" class="center-card-body" hidden/);
    assert.match(center, /data-center-card-toggle="floor-stock-body" aria-expanded="false"/);
    assert.match(center, /id="floor-stock-body" class="center-card-body" hidden/);
    assert.match(center, /<span class="center-card-sum">Expected<\/span>/);
    assert.ok(!center.includes('data-center-panel="cash-handover"'));
    const ui = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(ui, /let openTab = null; \/\/ closed by default/);
    assert.match(ui, /Manager Tools/);
    assert.match(ui, /data-cm-toggle/);
    assert.match(ui, /let toolsOpen = false; \/\/ Manager Tools card closed by default/);
    assert.match(ui, /tabs\.map\(tab => tab\.label\)\.join\(' · '\)/);
    assert.match(ui, /aria-expanded/);
    const main = fs.readFileSync('src/main.js', 'utf8');
    assert.match(main, /initHandoverCard\(\{ embedded: true, startClosed: true \}\)/);
    assert.match(main, /initCenterMenu\(\)/);
});

test('center V3: Floor Stock manager only, hero + PDF ids preserved', () => {
    for (const role of ['admin', 'super_admin', 'manager', 'owner']) {
        assert.equal(canSeeFloorStock({ role }), true, role);
    }
    for (const role of ['agent', 'floor_agent', '']) {
        assert.equal(canSeeFloorStock({ role }), false, role);
    }
    assert.equal(canSeeFloorStock({ role: 'manager', approved: false }), false);
    const reports = fs.readFileSync('src/features/reports.js', 'utf8');
    // One hero card: Expected big first, Cash/MFS/ERS, detail on tap.
    assert.ok(reports.indexOf('center-hero-big') < reports.indexOf('class="center-nums"'));
    assert.match(reports, /center-hero-label">Expected Cash/);
    for (const id of ['tot-cash-sales', 'tot-mfs', 'tot-ers',
        'center-tot-expected', 'center-tot-drops', 'center-cash-accordion']) {
        assert.ok(reports.includes(`id="${id}"`), id);
    }
    assert.match(reports, /Expected Cash/);
    assert.match(fs.readFileSync('index.html', 'utf8'), /downloadReportAsPDF\('tab-report', 'Center_Report'\)/);
    assert.ok(!reports.includes('Center Report</h3>'));
    assert.ok(!reports.includes('Sales Dashboard'));
    assert.match(reports, /items-sold-summary/);
    assert.match(reports, /sold`/);
    assert.match(reports, /isManagerRole\(AppState\.currentUserRole\)/);
    // PDF reads closed (hidden) cards via textContent, not innerText.
    assert.match(reports, /center-tot-drops'\)\?\.textContent/);
    assert.match(reports, /cols\[0\]\.textContent/);
    const handover = fs.readFileSync('src/features/eod/handover-ui.js', 'utf8');
    assert.match(handover, /approved`/);
    assert.match(handover, /'Pending'/);
    const month = fs.readFileSync('src/features/month-setup-ui.js', 'utf8');
    assert.match(month, /Month Setup/);
    assert.ok(!month.includes('⌄') && !month.includes('⌃'));
});

test('center V3: date pill label', async () => {
    const { centerDateLabel } = await import('../src/utils/helpers.js');
    assert.equal(centerDateLabel('2027-01-02', '2027-01-02'), 'Today · 2 Jan');
    assert.equal(centerDateLabel('2027-01-01', '2027-01-02'), '1 Jan');
    assert.equal(centerDateLabel('2026-12-31', '2027-01-02'), '31 Dec 2026');
});
