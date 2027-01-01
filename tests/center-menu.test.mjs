import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { managerToolTabs, nextCenterMenuTab } from '../src/features/center-menu.js';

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

test('center layout: handover prominent top, manager tools below, panels closed', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="admin-report-toggle-wrapper"'));
    assert.ok(center.indexOf('id="cash-handover-root"') < center.indexOf('id="center-menu-root"'));
    assert.ok(center.indexOf('id="center-menu-root"') < center.indexOf('id="report-profile-card-container"'));
    assert.ok(!center.includes('data-center-panel="cash-handover"'));
    for (const id of ['day-close', 'stock-in']) {
        assert.match(center, new RegExp(`data-center-panel="${id}" hidden`));
    }
    assert.ok(center.includes('id="month-setup-root"'));
    const ui = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(ui, /let openTab = null; \/\/ closed by default/);
    assert.match(ui, /Manager Tools/);
    assert.match(ui, /aria-expanded/);
    const main = fs.readFileSync('src/main.js', 'utf8');
    assert.match(main, /initHandoverCard\(\{ embedded: true, startClosed: true \}\)/);
    assert.match(main, /initCenterMenu\(\)/);
});
