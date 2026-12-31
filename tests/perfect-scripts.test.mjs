import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// Mock sheet with separate value + formula grids (Apps Script adapter shape).
function mockSheet(initial = {}, formulas = {}) {
  const grid = new Map(Object.entries(initial));
  const formulaGrid = new Map(Object.entries(formulas));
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
  const maxRow = () => {
    let max = 0;
    for (const key of [...grid.keys(), ...formulaGrid.keys()]) max = Math.max(max, parse(key).row);
    return max;
  };
  const grid2d = (map, maxRows) => {
    const rows = Math.min(maxRows || 1200, Math.max(maxRow(), 1));
    const out = [];
    for (let r = 1; r <= rows; r++) {
      const line = [];
      for (let c = 1; c <= 30; c++) {
        const key = `${colName(c)}${r}`;
        line.push(map.has(key) ? map.get(key) : '');
      }
      out.push(line);
    }
    return out;
  };
  return {
    grid, formulaGrid, writes,
    getValue: (a1) => (grid.has(a1) ? grid.get(a1) : ''),
    setValue: (a1, value) => { writes.push(a1); grid.set(a1, value); formulaGrid.delete(a1); },
    setFormula: (a1, formula) => { writes.push(a1); formulaGrid.set(a1, formula); },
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
    getAllValues: (maxRows) => grid2d(grid, maxRows),
    getAllFormulas: (maxRows) => grid2d(formulaGrid, maxRows),
    appendRow: (rowValues) => {
      const row = maxRow() + 1;
      rowValues.forEach((value, i) => grid.set(`${colName(i + 1)}${row}`, value));
      return row;
    }
  };
}

function loadGs(file) {
  const context = vm.createContext({ console });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  return context;
}

const SECRET = 's'.repeat(20);

function eodEnv(context, overrides = {}) {
  const template = mockSheet({}, {
    C3: '=B3*10', D3: '=B3*2', D39: '=B39*C39', E39: '=B39*100',
    F39: '=D39-E39', D40: '=B40*C40', G70: '=DATE(2026,12,1)'
  });
  const day = mockSheet({
    A3: 'No. 1 Plan', B3: 99,
    A25: 'Deactivation', A34: 'Itemized Bill (230/Month)',
    A39: 'GDL G2', B39: 1, C39: 1000,
    C24: 1111, A57: 'Closing', D57: 44521, A58: 'Tea', D58: 100,
    G70: new Date(2026, 11, 30)
  }, {
    C3: '=B3*10', D3: '=WRONG()', // wrong formula -> repair
    // D39/E39/F39 blank (hole) -> repair; D40 wrong -> repair
    D40: '=B40*999', G70: '=DATE(2026,12,30)'
  });
  const day2 = mockSheet({ A3: 'No. 1 Plan' }, { C3: '=B3*10' }); // D3 hole
  const master = mockSheet({ A1: 'Item', B1: 'Live Stock' }, {
    C2: '=A2+B2', C4: '=A4+B4' // C3 blank hole between same pattern
  });
  master.grid.set('A2', 'x'); master.grid.set('A3', 'y'); master.grid.set('A4', 'z');
  const items = mockSheet({
    A1: 'Code', B1: 'Sheet Name', C1: 'App Name', D1: 'Category',
    E1: 'Lifting source', F1: 'Fixed selling price', G1: 'Commission rule', H1: 'Active',
    A2: 'SIM-N1', B2: 'No. 1 Plan', C2: 'No. 1 Plan', D2: 'Product', H2: 'Yes',
    A3: 'SVC-IB', B3: 'Itemized Bill (230/Month)', C3: 'Itemized Bill', D3: 'Service', H3: 'Yes',
    A4: 'SVC-DEACT', B4: 'Deactivation', C4: 'Deactivation', D4: 'Service', H4: 'Yes',
    A5: 'DEV-GDLG2', B5: 'GDL G2', C5: 'GDL G2', D5: 'Device', H5: 'Yes',
    A6: 'DEV-ROUTER', B6: 'Pocket Router', C6: 'Pocket Router', D6: 'Device', H6: 'Yes',
    A7: 'ERS', B7: 'ERS', C7: 'ERS', D7: 'ERS', H7: 'Yes'
  });
  const stockIn = mockSheet({
    A1: 'Date', B1: 'Invoice No', C1: 'Item', D1: 'Qty',
    E1: 'Unit Lifting', F1: 'Total', G1: 'Supplier', H1: 'Commission', I1: 'StockInId',
    A2: new Date(2026, 11, 1), C2: 'No. 1 Plan', D2: 100, E2: 400
  });
  const log = mockSheet({
    A1: 'At', B1: 'Mode', C1: 'SubmitId', D1: 'Date', E1: 'Tab',
    F1: 'Hash', G1: 'By', H1: 'PriorCells', I1: 'Result', J1: 'Note'
  });
  const sheets = {
    30: day, 2: day2, Master_Template: template, Items: items,
    'Stock In': stockIn, 'Master Database': master, 'EOD Log': log
  };
  const state = { backups: 0 };
  const env = {
    secret: SECRET,
    nowIso: () => '2026-12-31T00:00:00.000Z',
    getDaySheet: (tab) => sheets[tab] || null,
    getSheet: (name) => sheets[name] || null,
    getAllSheets: () => Object.entries(sheets).map(([name, sheet]) => ({ name, sheet })),
    getLogSheet: () => log,
    backupOnce: () => (state.backups++ === 0 ? 'Dec 2026 TEST — backup' : ''),
    ...overrides
  };
  return { day, day2, master, items, stockIn, log, template, sheets, env, state, execute: context.eodExecute_ };
}

function submitPayload(context, extra = {}) {
  const payload = {
    v: 2, mode: 'submit', date: '30/12/2026', dateKey: '2026-12-30', tab: '30',
    submitId: 'submit_2026-12-30_1_abcd1234',
    products: [{ code: 'SIM-N1', name: 'No. 1 Plan', qty: 3 }],
    services: [
      { name: 'Deactivation', qty: 10 },
      { name: 'Itemized Bill', qty: 5 }
    ],
    ersAmount: 2029,
    handsets: [],
    devices: [
      { code: 'DEV-GDLG2', model: 'GDL G2', qty: 2, sellingPrice: 1500 },
      { model: 'Pocket Router', qty: 1, sellingPrice: 2000 }
    ],
    expenses: [{ description: 'Tea', amount: 250 }],
    handovers: { cash: 50000, mfs: 12000 },
    by: 'Rafi', secret: SECRET, ...extra
  };
  payload.quantitiesHash = context.eodQuantitiesHash_(payload);
  return payload;
}

test('EOD v2: registry lookup (Itemized Bill), devices, handover, formula repair all sheets, log', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  const s = eodEnv(context);
  const payload = submitPayload(context);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.quantitiesHash, payload.quantitiesHash);
  assert.equal(s.day.grid.get('B3'), 3);
  assert.equal(s.day.grid.get('B34'), 5); // Itemized Bill -> (230/Month) row
  assert.equal(s.day.grid.get('B39'), 2); // GDL G2 qty
  assert.equal(s.day.grid.get('C39'), 1500); // agent selling price
  assert.equal(s.day.grid.get('A40'), 'Pocket Router');
  assert.equal(s.day.grid.get('B40'), 1);
  assert.equal(s.day.grid.get('C40'), 2000);
  // Handover: existing Closing row updated in place as Cash Handover,
  // MFS at A65/D65, expense fills a non-handover row.
  assert.equal(s.day.grid.get('A57'), 'Cash Handover');
  assert.equal(s.day.grid.get('D57'), 50000);
  assert.equal(s.day.grid.get('A65'), 'MFS Handover');
  assert.equal(s.day.grid.get('D65'), 12000);
  assert.equal(s.day.grid.get('A58'), 'Tea');
  assert.equal(s.day.grid.get('D58'), 250);
  // Formula repair: wrong + blank restored on day 30, hole on day 2,
  // blank-hole on Master; G70 and input cells untouched.
  assert.equal(s.day.formulaGrid.get('D3'), '=B3*2');
  assert.equal(s.day.formulaGrid.get('D39'), '=B39*C39');
  assert.equal(s.day.formulaGrid.get('E39'), '=B39*100');
  assert.equal(s.day.formulaGrid.get('F39'), '=D39-E39');
  assert.equal(s.day.formulaGrid.get('D40'), '=B40*C40');
  assert.equal(s.day.formulaGrid.get('G70'), '=DATE(2026,12,30)');
  assert.equal(s.day2.formulaGrid.get('D3'), '=B3*2');
  assert.equal(s.master.formulaGrid.get('C3'), '=A3+B3');
  assert.ok(result.repairs >= 7, `repairs=${result.repairs}`);
  const logText = JSON.stringify(s.log.getAllValues());
  assert.match(logText, /repair/);
  assert.match(logText, /repaired/);
  assert.equal(s.state.backups, 1);
  // Idempotent retry: no rewrite.
  const writeCount = s.day.writes.length;
  const retry = s.execute(payload, s.env);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(s.day.writes.length, writeCount);
  // Reversal restores prior cells incl. handover row.
  const reversal = s.execute({
    v: 2, mode: 'reversal', submitId: payload.submitId,
    dateKey: '2026-12-30', tab: '30', date: '30/12/2026',
    expectWritten: true, by: 'Rafi', secret: SECRET
  }, s.env);
  assert.equal(reversal.ok, true, reversal.error);
  assert.equal(s.day.grid.get('B3'), 99);
  assert.equal(s.day.grid.get('A57'), 'Closing');
  assert.equal(s.day.grid.get('D57'), 44521);
  assert.equal(s.day.grid.get('D65'), '');
});

test('EOD v2: handover never wiped when payload has no handovers; unknown registry item blocks', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  let s = eodEnv(context);
  const noHandover = submitPayload(context, { handovers: undefined });
  const result = s.execute(noHandover, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(s.day.grid.get('A57'), 'Closing'); // preserved
  assert.equal(s.day.grid.get('D57'), 44521); // not wiped
  assert.equal(s.day.grid.get('A58'), 'Tea');
  assert.equal(s.day.grid.get('D58'), 250);

  s = eodEnv(context);
  const unknown = submitPayload(context, {
    products: [{ name: 'Mystery Item', qty: 1 }]
  });
  const blocked = s.execute(unknown, s.env);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Items registry/);
  assert.equal(s.day.writes.length, 0); // nothing written, no repair either

  s = eodEnv(context);
  const badCode = submitPayload(context, {
    products: [{ code: 'NOPE-1', name: 'No. 1 Plan', qty: 1 }]
  });
  assert.equal(s.execute(badCode, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);

  // Handover sent as expense is rejected.
  s = eodEnv(context);
  const wrong = submitPayload(context, {
    expenses: [{ description: 'Cash Handover', amount: 100 }]
  });
  assert.equal(s.execute(wrong, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);
});

test('Stock In: append, ERS commission 2.75%, idempotent, role gate, reversal blanks rows', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  const s = eodEnv(context);
  const payload = {
    v: 2, mode: 'stockIn', date: '30/12/2026', dateKey: '2026-12-30',
    stockInId: 'stock_2026-12-30_1_abcd1234', role: 'manager', by: 'Rafi',
    items: [
      { code: 'ERS', name: 'ERS', qty: 1, unitPrice: 50000, invoice: 'INV-1' },
      { code: 'SIM-N1', name: 'No. 1 Plan', qty: 50, unitPrice: 400, invoice: 'INV-1', supplier: 'GP' }
    ],
    secret: SECRET
  };
  payload.hash = context.eodHash_(context.eodStockCanonical_(payload));
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].commission, 1375); // 2.75% of 50,000
  assert.equal(result.rows[1].commission, 0);
  const ersRow = result.rows[0].row;
  assert.equal(s.stockIn.grid.get(`C${ersRow}`), 'ERS');
  assert.equal(s.stockIn.formulaGrid.get(`H${ersRow}`), `=ROUND(D${ersRow}*E${ersRow}*0.0275,2)`);
  assert.equal(s.stockIn.formulaGrid.get(`F${ersRow}`), `=ROUND(D${ersRow}*E${ersRow},2)`);
  assert.equal(s.stockIn.grid.get(`I${ersRow}`), payload.stockInId);

  const retry = s.execute(payload, s.env);
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true);
  assert.equal(s.stockIn.getAllValues().filter(r => r[8] === payload.stockInId).length, 2);

  const agent = s.execute({ ...payload, stockInId: 'stock_2026-12-30_2_abcd1234', role: 'user' }, s.env);
  assert.equal(agent.ok, false);
  assert.match(agent.error, /Admin, Manager or Owner/);

  const reversal = s.execute({
    v: 2, mode: 'stockInReversal', stockInId: payload.stockInId,
    role: 'owner', by: 'Rafi', secret: SECRET
  }, s.env);
  assert.equal(reversal.ok, true, reversal.error);
  assert.equal(reversal.blanked, 2);
  assert.equal(s.stockIn.grid.get(`C${ersRow}`), '');
  const again = s.execute({
    v: 2, mode: 'stockInReversal', stockInId: payload.stockInId,
    role: 'owner', by: 'Rafi', secret: SECRET
  }, s.env);
  assert.equal(again.duplicate, true);
});

// ---- MonthlyTemplateAndCalc ---------------------------------------------------------

function rolloverEnv({ duplicate = false, verifyFail = false, lock = true } = {}) {
  const calls = [];
  const copy = {
    name: 'Jan 2027', url: 'https://example.invalid/jan',
    rebuildDailyTabs: () => calls.push('rebuild'),
    writeOpeningBalances: () => calls.push('opening'),
    preserveEditors: (editors) => calls.push(`editors:${editors.length}`),
    protectDailyTabs: () => calls.push('protect'),
    readOpeningBalances: () => (verifyFail
      ? [{ item: 'No. 1 Plan', qty: 1 }]
      : [{ item: 'No. 1 Plan', qty: 10 }, { item: 'ERS', qty: 5000 }]),
    countFormulaMismatches: () => 0,
    checkProtection: () => true,
    getEditors: () => ['eric@example.com', 'manager@example.com'],
    log: (row) => calls.push(`log:${row[1]}:${row[8]}`),
    trash: () => { calls.push('trash'); return true; },
    renameDoNotUse: () => calls.push('rename')
  };
  const env = {
    actor: 'eric@example.com',
    nowIso: () => '2026-12-31T00:00:00.000Z',
    acquireLock: () => lock,
    releaseLock: () => calls.push('unlock'),
    getState: () => ({
      sheetNames: ['Live Stock', 'Master Database', 'Stock In',
        'Master_Template', 'Commission Master', 'Items', '1', '30'],
      registryRows: [
        { code: 'SIM-N1', sheetName: 'No. 1 Plan', appName: 'No. 1 Plan' },
        { code: 'ERS', sheetName: 'ERS', appName: 'ERS' }
      ],
      opening: [
        { item: 'No. 1 Plan', qty: 10, price: 400 },
        { item: 'ERS', qty: 5000, price: 1 },
        { item: 'Pair SIM', qty: 0, price: 0 }
      ],
      editors: ['eric@example.com', 'manager@example.com'],
      existingFileNames: duplicate ? ['Jan 2027'] : ['Dec 2026']
    }),
    copyWorkbook: (name) => { calls.push(`copy:${name}`); return copy; }
  };
  return { env, calls, copy };
}

test('Monthly: pre-checks, duplicate block, lock, copy-only, verify report, log', () => {
  const context = loadGs('apps-script/MonthlyTemplateAndCalc.gs');
  let r = rolloverEnv();
  const ok = context.mtExecuteRollover_(2027, 1, r.env);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.status, 'Done');
  assert.match(ok.report, /Opening matched: 3 \/ 3/);
  assert.deepEqual(r.calls, [
    'copy:Jan 2027', 'rebuild', 'opening', 'editors:2', 'protect',
    'log:rollover:done', 'unlock'
  ]);

  r = rolloverEnv({ duplicate: true });
  const dup = context.mtExecuteRollover_(2027, 1, r.env);
  assert.equal(dup.ok, false);
  assert.match(dup.error, /already exists/);
  assert.deepEqual(r.calls, ['unlock']); // nothing changed, no copy made

  r = rolloverEnv({ lock: false });
  const locked = context.mtExecuteRollover_(2027, 1, r.env);
  assert.equal(locked.ok, false);
  assert.match(locked.error, /Another run/);
  assert.deepEqual(r.calls, []);

  r = rolloverEnv({ verifyFail: true });
  const failed = context.mtExecuteRollover_(2027, 1, r.env);
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.ok(r.calls.includes('trash')); // partial copy rolled back
  assert.match(failed.error, /Verification failed/);

  // Missing tab + duplicate registry code fail pre-check.
  const pre = context.mtPreChecks_(2027, 1, {
    sheetNames: ['Stock In', 'Items'],
    registryRows: [
      { code: 'A', sheetName: 'x' }, { code: 'a', sheetName: 'y' }
    ],
    opening: [{ item: 'x', qty: 1 }], editors: [], existingFileNames: []
  });
  assert.ok(pre.errors.some(e => /Required tab missing/.test(e)));
  assert.ok(pre.errors.some(e => /duplicated/.test(e)));
});

test('Monthly onEdit: exact code match, fill price only if blank, never overwrite', () => {
  const context = loadGs('apps-script/MonthlyTemplateAndCalc.gs');
  const base = {
    sheetName: 'Stock In', row: 5, col: 3,
    registryRows: [{ code: 'SIM-N1', sheetName: 'No. 1 Plan', appName: 'No. 1 Plan' }],
    masterPrices: { 'no. 1 plan': 400 }
  };
  const byCode = context.mtOnEditPlan_({ ...base, value: 'SIM-N1', priceValue: '' });
  assert.equal(byCode.setItemName, 'No. 1 Plan');
  assert.equal(byCode.fillPrice, 400);
  const typedPrice = context.mtOnEditPlan_({ ...base, value: 'No. 1 Plan', priceValue: 450 });
  assert.equal(typedPrice, null); // typed price never overwritten
  const byName = context.mtOnEditPlan_({ ...base, value: 'no. 1 plan', priceValue: '' });
  assert.equal(byName.fillPrice, 400);
  assert.equal(context.mtOnEditPlan_({ ...base, sheetName: '30', value: 'SIM-N1', priceValue: '' }), null);
  assert.equal(context.mtOnEditPlan_({ ...base, col: 4, value: 'SIM-N1', priceValue: '' }), null);
  assert.equal(context.mtOnEditPlan_({ ...base, value: '', priceValue: '' }), null);
});
