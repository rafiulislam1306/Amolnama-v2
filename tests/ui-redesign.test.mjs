import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    isErsSaveDisabled,
    computeErsTodayTotal,
    computeLiveCashVariance,
    formatLiveVarianceLabel
} from '../src/utils/redesign-helpers.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('ERS save disabled on empty/invalid amount, enabled on positive', () => {
    assert.equal(isErsSaveDisabled('0'), true);
    assert.equal(isErsSaveDisabled(0), true);
    assert.equal(isErsSaveDisabled(''), true);
    assert.equal(isErsSaveDisabled('abc'), true);
    assert.equal(isErsSaveDisabled(-50), true);
    assert.equal(isErsSaveDisabled('20'), false);
    assert.equal(isErsSaveDisabled(500), false);
});

test('ERS today total counts only own non-deleted ERS sales today', () => {
    const txs = [
        { name: 'ERS Flexiload', type: 'ERS', amount: 100, dateStr: '2026-12-16', agentId: 'a1' },
        { name: 'ERS Flexiload', type: 'ERS', amount: '50', dateStr: '2026-12-16', agentId: 'a1' },
        { name: 'ERS Flexiload', type: 'ERS', amount: 999, dateStr: '2026-12-16', agentId: 'a2' },
        { name: 'ERS Flexiload', type: 'ERS', amount: 999, dateStr: '2026-12-15', agentId: 'a1' },
        { name: 'GP SIM', type: 'Item', amount: 999, dateStr: '2026-12-16', agentId: 'a1' },
        { name: 'ERS Flexiload', type: 'ERS', amount: 999, dateStr: '2026-12-16', agentId: 'a1', isDeleted: true },
        { name: 'ERS Flexiload', type: 'ERS', amount: 'x', dateStr: '2026-12-16', agentId: 'a1' },
        null
    ];
    assert.equal(computeErsTodayTotal(txs, { dateStr: '2026-12-16', agentId: 'a1' }), 150);
    assert.equal(computeErsTodayTotal(null, {}), 0);
});

test('live cash variance: pending until counted, then exact/over/short', () => {
    assert.equal(computeLiveCashVariance(1000, ''), null);
    assert.equal(computeLiveCashVariance(1000, '  '), null);
    assert.equal(computeLiveCashVariance(1000, 'abc'), null);
    assert.equal(computeLiveCashVariance(1000, -5), null);
    assert.deepEqual(computeLiveCashVariance(1000, '1000'),
        { expectedCash: 1000, actualCash: 1000, variance: 0, state: 'exact' });
    assert.equal(computeLiveCashVariance(1000, '1050').state, 'over');
    assert.equal(computeLiveCashVariance(1000, '900').variance, -100);
    assert.match(formatLiveVarianceLabel(null), /variance/);
    assert.match(formatLiveVarianceLabel(computeLiveCashVariance(1000, 1000)), /milche/);
    assert.match(formatLiveVarianceLabel(computeLiveCashVariance(1000, 900)), /shortage/);
});

test('redesign keeps familiar structure: 5 tabs same order, CASH/MFS, categories', () => {
    const html = read('index.html');
    const nav = [...html.matchAll(/switchTab\('(\w+)'/g)].map(m => m[1]);
    assert.deepEqual(nav.slice(0, 4), ['ers', 'store', 'floor', 'report']);
    assert.match(html, /id="nav-drawer-btn"/);
    for (const label of ['New SIMs', 'Replacements', 'Cards', 'Services', 'Free Actions', 'CASH', 'MFS']) {
        assert.ok(html.includes(label), `missing familiar label ${label}`);
    }
    assert.match(html, /id="ers-today-total"/);
    assert.match(html, /id="ers-save-cash"[^>]*disabled/);
    assert.match(html, /id="ers-save-mfs"[^>]*disabled/);
});

test('design system tokens + accessibility layer present', () => {
    const css = read('src/style.css');
    for (const token of ['--space-4', '--radius-lg', '--shadow-md', '--tap-min: 44px', '--cash-bg', '--mfs-bg']) {
        assert.ok(css.includes(token), `missing token ${token}`);
    }
    assert.match(css, /\.ers-today-bar/);
    assert.match(css, /\.close-live-variance\[data-state="short"\]/);
    assert.match(css, /prefers-reduced-motion/);
    assert.match(css, /input, textarea, select \{ font-size: 16px; \}/);
});

test('close desk live variance wired, submit path unchanged', () => {
    const desk = read('src/features/desk.js');
    assert.match(desk, /id="close-live-variance"/);
    assert.match(desk, /oninput="updateCloseDeskVariance\(\)"/);
    assert.match(desk, /export function updateCloseDeskVariance/);
    assert.match(desk, /export async function submitClosingReport/);
});
