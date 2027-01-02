import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  buildReversalPayload, buildSubmitPayload, canSubmitDay, collectHandovers,
  endpointConfig, quantitiesHashOf, submitChecklist, submitVersion,
  unknownDeviceModels, validatePayload, verifyProof
} from '../src/features/eod/submit.js';

const row = (item, reportQty, reportAmount, appQty = reportQty, appAmount = reportAmount, extra = {}) => ({
  agent: 'Sumon', slug: 'sumon', item, reportQty, reportAmount,
  appQty, appAmount, pairSimQty: 0, status: 'matched', ...extra
});

function fixtureMatch() {
  return {
    rows: [
      row('No. 1 Plan', 3, 1491, 3, 1491, { pairSimQty: 1 }),
      row('Regular Kit', 36, 10800),
      row('FOC Regular', 17, 0),
      row('eSIM Kit', 0, 0),
      row('FOC eSIM', 2, 0),
      row('Deactivation', 116, 0, 0, 0, { status: 'report-only' }),
      row('My SIM', 0, 0, 11, 550, { status: 'app-only' }),
      row('ERS', 32, 2029),
      row('Ownership Transfer', 10, 1150),
      row('Itemized Bill', 2, 460),
      row('Ownership Transfer FOC', 79, 0, 0, 0, { status: 'excluded-info' }),
      row('SIM Verification', 5, 0, 0, 0, { status: 'excluded-info' }),
      row('Prepaid Balance Refund', 1, -30.27, 0, 0, { status: 'excluded-info' })
    ],
    differences: []
  };
}
const fixtureTxs = [
  { type: 'adjustment', name: 'Cash Handover', amount: 200, cashAmt: -200, mfsAmt: 0, dateStr: '30/12/2026' },
  { type: 'adjustment', name: 'Manager Drop', amount: 50, cashAmt: -50, mfsAmt: 0, dateStr: '30/12/2026' },
  { type: 'adjustment', name: 'MFS Handover', amount: 700, cashAmt: 0, mfsAmt: -700, dateStr: '30/12/2026' },
  { type: 'adjustment', name: 'Expense / Donation', amount: 999, cashAmt: -999, mfsAmt: 0, dateStr: '30/12/2026' },
  { type: 'Item', name: 'GDL G2', cat: 'device', deviceModel: 'GDL G2', qty: 2, amount: 2400, payment: 'MFS', cashAmt: 0, mfsAmt: 2400, dateStr: '30/12/2026' },
  { type: 'adjustment', name: 'Cash Handover', amount: 999, cashAmt: -999, mfsAmt: 0, dateStr: '30/12/2026', isDeleted: true }
];

test('payload: Sheet conventions (Pair SIM, kits, Itemized Bill sheet name, devices + handovers app, excluded never written)', () => {
  const { payload, errors, sheetUnmapped } = buildSubmitPayload({
    dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 1
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(sheetUnmapped, []);
  const product = Object.fromEntries(payload.products.map(p => [p.name, p.qty]));
  const service = Object.fromEntries(payload.services.map(s => [s.name, s.qty]));
  assert.equal(product['No. 1 Plan'], 1); // 3 total - 2 x 1 Pair SIM
  assert.equal(product['Pair SIM'], 1);
  assert.equal(product['Normal Kit'], 53); // 36 paid + 17 FOC
  assert.equal(product['eSIM Kit'], 2); // 0 paid + 2 FOC
  assert.equal(service['FOC Normal'], 17);
  assert.equal(service['FOC eSIM'], 2);
  assert.equal(service.Deactivation, 116);
  assert.equal(payload.services.find(s => s.name === 'Deactivation').source, 'Report');
  assert.equal(service['My SIM'], 11);
  assert.equal(payload.services.find(s => s.name === 'My SIM').source, 'App');
  assert.equal(service['Ownership Transfer'], 10);
  assert.equal(payload.ersAmount, 2029);
  assert.equal(service['Itemized Bill (230/Month)'], 2);
  assert.deepEqual(payload.devices, [{ item: 'GDL G2', qty: 2, price: 1200, source: 'App' }]);
  assert.deepEqual(payload.handovers, [
    { name: 'Cash Handover', amount: 250, source: 'App' },
    { name: 'MFS Handover', amount: 700, source: 'App' }
  ]);
  assert.equal('expenses' in payload, false);
  const names = [...payload.products, ...payload.services].map(i => i.name).join(' ');
  assert.ok(!/Ownership Transfer FOC|SIM Verification|Refund/.test(names));
  assert.equal(payload.tab, '30');
  assert.deepEqual(validatePayload(payload), []);
});

test('payload: deterministic submitId + hash (retry-safe), version from day state', () => {
  const a = buildSubmitPayload({ dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 2 }).payload;
  const b = buildSubmitPayload({ dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 2 }).payload;
  assert.equal(a.submitId, b.submitId);
  assert.match(a.submitId, /^submit_2026-12-30_2_[0-9a-f]{8}$/);
  assert.equal(a.quantitiesHash, quantitiesHashOf(a));
  assert.equal(submitVersion(null), 1);
  assert.equal(submitVersion({ state: 'checking', version: 2 }), 3);
  assert.equal(submitVersion({ state: 'locked', version: 3 }), 3);
  assert.equal(submitVersion({ state: 'reopened', version: 4 }), 5);
  const tampered = { ...a, ersAmount: 9999 };
  assert.ok(validatePayload(tampered).some(e => /hash/i.test(e)));
});

test('payload: unmapped-to-Sheet item and Pair SIM overflow hard-block; handovers aggregate, Expense ignored', () => {
  const match = fixtureMatch();
  match.rows.push(row('MNP Check', 4, 0));
  const { sheetUnmapped } = buildSubmitPayload({ dateStr: '30/12/2026', match, transactions: [], version: 1 });
  assert.deepEqual(sheetUnmapped, ['MNP Check']);

  const pairBad = { rows: [row('No. 1 Plan', 1, 497, 2, 994, { pairSimQty: 1 })], differences: [] };
  assert.ok(buildSubmitPayload({ dateStr: '30/12/2026', match: pairBad, transactions: [], version: 1 })
    .errors.some(e => /Pair SIM/.test(e)));

  const many = [
    { type: 'adjustment', name: 'Cash Handover', amount: 100, cashAmt: -100, dateStr: '30/12/2026' },
    { type: 'adjustment', name: 'Closing', amount: 50, cashAmt: -50, dateStr: '30/12/2026' },
    { type: 'adjustment', name: 'MFS Handover', amount: 70, mfsAmt: -70, dateStr: '30/12/2026' },
    { type: 'adjustment', name: 'Expense / Donation', amount: 999, cashAmt: -999, dateStr: '30/12/2026' }
  ];
  assert.deepEqual(collectHandovers(many, '30/12/2026'), [
    { name: 'Cash Handover', amount: 150, source: 'App' },
    { name: 'MFS Handover', amount: 70, source: 'App' }
  ]);
});

test('checklist hard-blocks unresolved / unbalanced / unmapped / missing endpoint; roles', () => {
  const { payload } = buildSubmitPayload({
    dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 1
  });
  const good = {
    match: fixtureMatch(), proof: { balanced: true }, unmappedItems: [],
    variances: [], dayState: null,
    config: endpointConfig({
      eodSheetEndpointUrl: 'https://script.google.com/macros/s/abc/exec',
      eodSheetSecret: 'x'.repeat(20)
    }),
    payload, payloadErrors: [], sheetUnmapped: []
  };
  assert.ok(submitChecklist(good).ok);
  assert.ok(!submitChecklist({ ...good, proof: { balanced: false } }).ok);
  assert.ok(!submitChecklist({ ...good, unmappedItems: ['Foo'] }).ok);
  assert.ok(!submitChecklist({ ...good, sheetUnmapped: ['MNP Check'] }).ok);
  const noConfig = submitChecklist({ ...good, config: endpointConfig({}) });
  assert.ok(!noConfig.ok);
  assert.match(noConfig.items.find(i => i.id === 'endpoint').detail, /not set up/);
  const diffMatch = fixtureMatch();
  diffMatch.differences = [{ ...row('Djuice', 2, 800, 1, 400), status: 'qty-diff' }];
  assert.ok(!submitChecklist({ ...good, match: diffMatch }).ok);
  assert.ok(canSubmitDay('admin') && canSubmitDay('manager')
    && canSubmitDay('owner') && canSubmitDay('center_manager'));
  assert.ok(!canSubmitDay('user'));
  // Config never leaks values when unconfigured; non-Google URL rejected.
  assert.equal(endpointConfig({ eodSheetEndpointUrl: 'https://evil.example/x', eodSheetSecret: 'x'.repeat(20) }).configured, false);
  assert.equal(endpointConfig({}).url, '');
});

test('verifyProof: exact match passes, any drift fails visibly', () => {
  const { payload } = buildSubmitPayload({
    dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 1
  });
  const proof = {
    ok: true, submitId: payload.submitId, quantitiesHash: payload.quantitiesHash,
    ersAmount: payload.ersAmount,
    cells: [
      ...payload.products.map(p => ({ section: 'products', name: p.name, value: p.qty })),
      ...payload.services.map(s => ({ section: 'services', name: s.name, value: s.qty })),
      ...payload.devices.map(d => ({ section: 'devices', name: d.item, value: d.qty, price: d.price }))
    ],
    handovers: payload.handovers.map(h => ({ name: h.name, amount: h.amount }))
  };
  assert.ok(verifyProof(payload, proof).ok);
  const drift = structuredClone(proof);
  drift.cells[0].value += 1;
  assert.ok(!verifyProof(payload, drift).ok);
  assert.ok(!verifyProof(payload, { ...proof, quantitiesHash: 'deadbeef' }).ok);
  assert.ok(!verifyProof(payload, null).ok);
  const reversal = buildReversalPayload({
    dateStr: '30/12/2026', submitId: payload.submitId, reason: 'Wrong day', expectWritten: true
  });
  assert.equal(reversal.mode, 'reversal');
  assert.equal(reversal.tab, '30');
});

// ---- Apps Script mocks -----------------------------------------------------------

function mockSheet(initial = {}) {
  const grid = new Map(Object.entries(initial));
  const writes = [];
  const colNum = (letters) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  const colName = (n) => {
    let out = '';
    while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
    return out;
  };
  const parse = (a1) => {
    const m = /^([A-Z]+)(\d+)$/.exec(a1);
    return { col: colNum(m[1]), row: Number(m[2]) };
  };
  return {
    grid, writes,
    getValue: (a1) => (grid.has(a1) ? grid.get(a1) : ''),
    getFormula: (a1) => grid.get(`formula:${a1}`) || '',
    setValue: (a1, value) => { writes.push(a1); grid.set(a1, value); },
    getValues: (range) => {
      const [from, to] = range.split(':').map(parse);
      const out = [];
      for (let r = from.row; r <= to.row; r++) {
        const line = [];
        for (let c = from.col; c <= to.col; c++) {
          const key = `${colName(c)}${r}`;
          line.push(grid.has(key) ? grid.get(key) : '');
        }
        out.push(line);
      }
      return out;
    },
    getAllValues: () => {
      let maxRow = 0;
      for (const key of grid.keys()) maxRow = Math.max(maxRow, parse(key).row);
      const out = [];
      for (let r = 1; r <= maxRow; r++) {
        const line = [];
        for (let c = 1; c <= 10; c++) {
          const key = `${colName(c)}${r}`;
          line.push(grid.has(key) ? grid.get(key) : '');
        }
        out.push(line);
      }
      return out;
    },
    appendRow: (rowValues) => {
      let maxRow = 0;
      for (const key of grid.keys()) maxRow = Math.max(maxRow, parse(key).row);
      rowValues.forEach((value, i) => grid.set(`${colName(i + 1)}${maxRow + 1}`, value));
    }
  };
}

function loadScript() {
  const code = fs.readFileSync('apps-script/EodSubmit.gs', 'utf8');
  const context = vm.createContext({ console });
  vm.runInContext(code, context);
  return context;
}

function scriptEnv(context, { g70 = new Date(2026, 11, 30), g70Formula = '', workbookName = '' } = {}) {
  const day = mockSheet({
    A3: 'No. 1 Plan', B3: 99, A4: 'Prime', A5: 'Normal Kit', B5: 50,
    A25: 'Deactivation', B25: 100, A26: 'My SIM', A27: 'Death TOF',
    A28: 'MNP', A29: 'Ownership', A30: 'Recycle SIM Re-issue',
    A31: 'FOC Normal', A32: 'FOC eSIM', A33: 'FOC Govt.', A34: 'Itemized Bill (230/Month)',
    C24: 1111, A57: 'Old handover', D57: 777, G70: g70,
    'formula:G70': g70Formula,
    C3: 'FORMULA', E70: 'FORMULA'
  });
  const log = mockSheet({
    A1: 'At', B1: 'Mode', C1: 'SubmitId', D1: 'Date', E1: 'Tab',
    F1: 'Hash', G1: 'By', H1: 'PriorCells', I1: 'Result', J1: 'Note'
  });
  const state = { backups: 0 };
  const env = {
    secret: 's'.repeat(20),
    nowIso: () => '2026-12-31T00:00:00.000Z',
    getDaySheet: (tab) => (tab === '30' || tab === '1' ? day : null),
    getSheet: (name) => (name === '1' ? day : null),
    getWorkbookName: () => workbookName,
    getLogSheet: () => log,
    backupOnce: () => (state.backups++ === 0 ? 'Dec 2026 — backup before EOD 2026-12-30' : '')
  };
  return { day, log, env, state, execute: context.eodExecute_ };
}

const SECRET = 's'.repeat(20);
function scriptPayload() {
  const { payload } = buildSubmitPayload({
    dateStr: '30/12/2026', match: fixtureMatch(), transactions: fixtureTxs, version: 1
  });
  return { ...payload, secret: SECRET, by: 'Rafi' };
}

test('Apps Script: writes only editable input cells, backup once, read-back hash matches app', () => {
  const context = loadScript();
  const { day, log, env, state, execute } = scriptEnv(context);
  const payload = scriptPayload();
  const result = execute(payload, env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.quantitiesHash, payload.quantitiesHash);
  assert.equal(day.grid.get('B3'), 1); // No. 1 Plan
  assert.equal(day.grid.get('B5'), 53); // Normal Kit
  assert.equal(day.grid.get('B25'), 116); // Deactivation
  assert.equal(day.grid.get('B26'), 11); // My SIM
  assert.equal(day.grid.get('B29'), 10); // Ownership (alias)
  assert.equal(day.grid.get('C24'), 2029); // ERS amount
  assert.equal(day.grid.get('B34'), 2); // Itemized Bill (230/Month)
  assert.equal(day.grid.get('A39'), 'GDL G2');
  assert.equal(day.grid.get('B39'), 2);
  assert.equal(day.grid.get('C39'), 1200);
  assert.equal(day.grid.get('A57'), 'Old handover'); // v2 never wipes existing handover rows
  assert.equal(day.grid.get('D57'), 777);
  assert.equal(day.grid.get('A64'), 'Cash Handover');
  assert.equal(day.grid.get('D64'), 250);
  assert.equal(day.grid.get('A65'), 'MFS Handover');
  assert.equal(day.grid.get('D65'), 700);
  assert.equal(day.grid.get('C3'), 'FORMULA'); // formulas untouched
  assert.equal(day.grid.get('E70'), 'FORMULA');
  for (const cell of day.writes) assert.ok(context.eodEditableCell_(cell), cell);
  assert.equal(state.backups, 1);
  assert.match(String(log.grid.get('J2')), /backup before EOD/);
  // App-side verification of the script proof.
  assert.ok(verifyProof(payload, result).ok);
});

test('Apps Script: idempotent retry (no rewrite, no second backup), reversal restores prior cells', () => {
  const context = loadScript();
  const { day, env, state, execute } = scriptEnv(context);
  const payload = scriptPayload();
  assert.equal(execute(payload, env).ok, true);
  const writeCount = day.writes.length;
  const retry = execute(payload, env);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(day.writes.length, writeCount);
  assert.equal(state.backups, 1);

  const reversal = {
    ...buildReversalPayload({
      dateStr: '30/12/2026', submitId: payload.submitId,
      reason: 'Wrong day', expectWritten: true
    }),
    secret: SECRET, by: 'Rafi'
  };
  const reversed = execute(reversal, env);
  assert.equal(reversed.ok, true, reversed.error);
  assert.ok(reversed.restored > 0);
  assert.equal(day.grid.get('B3'), 99);
  assert.equal(day.grid.get('B5'), 50);
  assert.equal(day.grid.get('B25'), 100);
  assert.equal(day.grid.get('C24'), 1111);
  assert.equal(day.grid.get('A57'), 'Old handover');
  assert.equal(day.grid.get('D57'), 777);
  const again = execute(reversal, env);
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
});

test('Apps Script: secret, hash, missing service row and wrong month all reject with zero writes', () => {
  const context = loadScript();
  const payload = scriptPayload();

  let s = scriptEnv(context);
  assert.equal(s.execute({ ...payload, secret: 'wrong' }, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);

  s = scriptEnv(context);
  assert.equal(s.execute({ ...payload, ersAmount: 5 }, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);

  s = scriptEnv(context);
  s.day.grid.delete('A25'); // Deactivation row missing, qty > 0
  const missing = s.execute(payload, s.env);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Deactivation/);
  assert.equal(s.day.writes.length, 0);

  s = scriptEnv(context, { g70: new Date(2027, 0, 30) });
  const wrongMonth = s.execute(payload, s.env);
  assert.equal(wrongMonth.ok, false);
  assert.match(wrongMonth.error, /Wrong month/);
  assert.equal(s.day.writes.length, 0);

  // Real G70 is a numeric ERS balance; month comes from DATE().
  s = scriptEnv(context, {
    g70: 24905.2,
    g70Formula: "=SUMIFS('Stock In'!D:D,'Stock In'!A:A,DATE(2027,1,30))"
  });
  const wrongFormulaMonth = s.execute(payload, s.env);
  assert.equal(wrongFormulaMonth.ok, false);
  assert.match(wrongFormulaMonth.error, /Wrong month/);
  assert.equal(s.day.writes.length, 0);

  s = scriptEnv(context, { g70: 24905.2, workbookName: 'Jan 2027 TEST' });
  const wrongTitleMonth = s.execute(payload, s.env);
  assert.equal(wrongTitleMonth.ok, false);
  assert.match(wrongTitleMonth.error, /Wrong month/);
  assert.equal(s.day.writes.length, 0);

  // Reversal of a never-written pending submit is a safe no-op;
  // reversal expecting a written submit hard-fails.
  s = scriptEnv(context);
  const pending = {
    ...buildReversalPayload({
      dateStr: '30/12/2026', submitId: payload.submitId,
      reason: 'Retry', expectWritten: false
    }),
    secret: SECRET, by: 'Rafi'
  };
  assert.equal(s.execute(pending, s.env).notFound, true);
  assert.equal(s.execute({ ...pending, expectWritten: true }, s.env).ok, false);
});

test('UI/store contracts: Final Submit enabled path, double-confirm, lazy modules, secret never displayed', () => {
  const ui = fs.readFileSync('src/features/eod/eod-ui.js', 'utf8');
  assert.match(ui, /data-eod-submit/);
  assert.match(ui, /Sheet preview/);
  assert.match(ui, /'Continue'/);
  assert.match(ui, /Submitted · Sheet Verified/);
  assert.match(ui, /import\('\.\/submit-store\.js'\)/);
  assert.ok(!ui.includes('disabled title="Phase 4"'));
  const store = fs.readFileSync('src/features/eod/submit-store.js', 'utf8');
  assert.match(store, /text\/plain/);
  assert.match(store, /AbortController/);
  assert.ok(!/console\.(log|warn|error)/.test(store), 'submit store must not log');
  const admin = fs.readFileSync('src/features/admin.js', 'utf8');
  assert.ok(!admin.includes('eodUrlInput.value = AppState'), 'URL value never displayed');
  assert.ok(!admin.includes('eodSecretInput.value = AppState'), 'secret never displayed');
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /admin-eod-endpoint-url/);
  assert.match(html, /script\.google\.com/);
  const state = fs.readFileSync('src/core/state.js', 'utf8');
  assert.match(state, /eodReconciliation: true/);
  assert.match(state, /eodSheetSecret: ''/);
});

test('payload: GP Shield ERS amount written once (app amount when report has none)', () => {
  const match = { rows: [row('ERS', 0, 0, 2, 102, { gpShieldQty: 2 })], differences: [] };
  const { payload } = buildSubmitPayload({ dateStr: '30/12/2026', match, transactions: [], version: 1 });
  assert.equal(payload.ersAmount, 102);
});

test('unknown device model warns, never blocks submit', () => {
  const payload = { devices: [
    { item: 'Nokia 110', qty: 1, price: 3099 },
    { item: 'Modem', qty: 1, price: 2499 },
    { item: 'Nokia 110', qty: 1, price: 3099 },
    { item: 'GDL G2', qty: 0, price: 0 }
  ]};
  assert.deepEqual(unknownDeviceModels(payload), ['Nokia 110']);
  assert.deepEqual(unknownDeviceModels(payload, ['nokia 110']), []);
  const ui = fs.readFileSync(new URL('../src/features/eod/eod-ui.js', import.meta.url), 'utf8');
  assert.match(ui, /Unknown model:.*profit wrong until Stock In/);
  assert.doesNotMatch(ui, /unknownDevices[^;]*disabled/);
});
