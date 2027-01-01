import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    centerMenuTabs, nextCenterMenuTab
} from '../src/features/center-menu.js';

test('center menu: 3 tabs for manager with EOD on, closed toggle logic', () => {
    assert.deepEqual(
        centerMenuTabs({ role: 'admin', eodEnabled: true }).map(t => t.label),
        ['Stock In', 'Cash Handover', 'Day Close']);
    assert.equal(nextCenterMenuTab(null, 'cash-handover'), 'cash-handover');
    assert.equal(nextCenterMenuTab('cash-handover', 'cash-handover'), null);
    assert.equal(nextCenterMenuTab('cash-handover', 'day-close'), 'day-close');
});

test('center menu: permissions and EOD flag preserved', () => {
    // Agent: Cash Handover only.
    assert.deepEqual(
        centerMenuTabs({ role: 'agent', eodEnabled: true }).map(t => t.id),
        ['cash-handover']);
    // Manager, flag OFF: no Day Close tab.
    assert.deepEqual(
        centerMenuTabs({ role: 'manager', eodEnabled: false }).map(t => t.id),
        ['stock-in', 'cash-handover']);
    // Owner + super_admin aliases, flag ON: all 3.
    for (const role of ['owner', 'super_admin']) {
        assert.equal(centerMenuTabs({ role, eodEnabled: true }).length, 3, role);
    }
    assert.deepEqual(centerMenuTabs({ role: 'admin', eodEnabled: true, approved: false }), []);
});

test('center menu: top nav, panels closed, Month Setup separate', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const center = html.slice(html.indexOf('id="tab-report"'), html.indexOf('id="admin-report-toggle-wrapper"'));
    assert.ok(center.indexOf('id="center-menu-root"') < center.indexOf('id="report-profile-card-container"'),
        'menu is at Center top');
    for (const id of ['stock-in', 'cash-handover', 'day-close']) {
        assert.match(center, new RegExp(`data-center-panel="${id}" hidden`));
    }
    assert.ok(center.includes('id="month-setup-root"'), 'Month Setup separate');
    assert.ok(!center.includes('data-center-panel="month-setup"'));
    const ui = fs.readFileSync('src/features/center-menu.js', 'utf8');
    assert.match(ui, /let openTab = null; \/\/ closed by default/);
    assert.match(ui, /aria-expanded/);
    const main = fs.readFileSync('src/main.js', 'utf8');
    assert.match(main, /initHandoverCard\(\{ embedded: true \}\)/);
    assert.match(main, /initCenterMenu\(\)/);
});
