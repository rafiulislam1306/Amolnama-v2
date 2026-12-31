import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { filterRows, groupRowsByAgent, proofState, severityOf, isDifference } from '../src/features/eod/eod-ui.js';

const rows = [
  { agent: 'Sumon', item: 'Djuice', status: 'matched' },
  { agent: 'Rakiba', item: 'Normal Kit', status: 'qty-diff' },
  { agent: 'Rakiba', item: 'ERS', status: 'matched' },
  { agent: 'Shovon', item: 'Skitto', status: 'missing-entry' },
  { agent: 'Sumon', item: 'My SIM', status: 'app-only' }
];

test('severity + difference classification', () => {
  assert.equal(severityOf('missing-entry'), 'bad');
  assert.equal(severityOf('amount-diff'), 'warn');
  assert.equal(severityOf('matched'), 'ok');
  assert.ok(isDifference(rows[1]) && !isDifference(rows[0]) && !isDifference(rows[4]));
});

test('filter: diff / matched / search', () => {
  assert.equal(filterRows(rows, { filter: 'diff' }).length, 2);
  assert.equal(filterRows(rows, { filter: 'matched' }).length, 2);
  assert.equal(filterRows(rows, { filter: 'all', query: 'rakiba' }).length, 2);
  assert.equal(filterRows(rows, { filter: 'all', query: 'normal' }).length, 1);
  assert.equal(filterRows(rows, { filter: 'diff', query: 'sumon' }).length, 0);
});

test('group: difference agents first, differences first inside group', () => {
  const g = groupRowsByAgent(rows);
  assert.equal(g[g.length - 1].agent, 'Sumon'); // 0 diffs last
  const rakiba = g.find(x => x.agent === 'Rakiba');
  assert.equal(rakiba.diffCount, 1);
  assert.equal(rakiba.rows[0].status, 'qty-diff');
});

test('proof balanced math', () => {
  assert.ok(proofState({ sourceRows: 319, countedRows: 317, duplicateRows: 1, skippedRows: 1 }).balanced);
  assert.ok(!proofState({ sourceRows: 319, countedRows: 317, duplicateRows: 1, skippedRows: 0 }).balanced);
});

test('UI contract: 48px targets, sticky summary, stepper, no inline grid rows', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  assert.match(ui, /min-height:48px/);
  assert.match(ui, /position:sticky/);
  assert.match(ui, /data-eod-step/);
  assert.match(ui, /aria-pressed/);
  assert.match(ui, /focus-visible/);
  assert.ok(!ui.includes('grid-template-columns:1.2fr'), 'old cramped 5-col row removed');
});

test('UI copy: professional English only, no Banglish, short labels', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  const banglish = ['File dao', 'Sob matched', 'Quantity mile na', 'Taka mile na',
    'App-e entry nai', 'Report-e nai', 'Mileche', 'Bad deya', 'khujo', 'porchi',
    'korchi', 'milacchi', 'hobe na', 'paoya', 'paoni', 'theke sheet', 'Sudhu',
    'chena jayni', 'Difference nai', 'sob matched', 'Ei item', 'check koro'];
  for (const word of banglish) assert.ok(!ui.includes(word), `Banglish remains: ${word}`);
  for (const label of ['Day Close', 'Upload report', 'All matched', 'Differences',
    'File check', 'No report loaded', 'Reading report']) {
    assert.ok(ui.includes(label), `missing English label: ${label}`);
  }
});

test('regression: modify sheet escapes transformed tab, above app chrome, no silent click', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  const css = fs.readFileSync('src/style.css', 'utf8');
  // .tab-content.active transform animation makes it the containing block
  // for fixed descendants; sheet inside it renders off-screen.
  assert.match(css, /\.tab-content\.active \{[^}]*animation: nativeFadeIn/);
  assert.ok(ui.includes('document.body.appendChild(back)'), 'sheet must append to body');
  assert.ok(!ui.includes('container.appendChild(back)'), 'sheet must not append inside tab');
  const z = Number(ui.match(/\.eod-sheet-back\{[^}]*z-index:(\d+)/)[1]);
  assert.ok(z > 8500, `sheet z-index ${z} must clear header/bottom-nav 8500`);
  assert.match(ui, /Row not found\. Re-upload the report\./);
  assert.match(ui, /catch \(err\) \{\s+state\.error = err\.message/);
});
