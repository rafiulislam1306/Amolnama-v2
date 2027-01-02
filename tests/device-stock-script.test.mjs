import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
// Minimal browser globals for the app Stock In module import below.
globalThis.window = globalThis.window || {
  addEventListener: () => {}, removeEventListener: () => {},
  getComputedStyle: () => ({ display: 'block', visibility: 'visible' })
};
globalThis.document = globalThis.document || {
  body: { appendChild: () => {}, classList: { add: () => {}, remove: () => {} } },
  documentElement: { classList: { add: () => {}, remove: () => {} } },
  activeElement: null, getElementById: () => null,
  createElement: () => ({
    style: {}, dataset: {}, classList: { add: () => {}, remove: () => {} },
    setAttribute: () => {}, addEventListener: () => {}, appendChild: () => {}
  }),
  querySelector: () => null, querySelectorAll: () => [],
  addEventListener: () => {}
};
globalThis.localStorage = globalThis.localStorage || {
  getItem: () => null, setItem: () => {}, removeItem: () => {}
};
const { buildStockInPayload } = await import('../src/features/stock-in.js');

// Apps Script Stock In model registry + Master weighted-average
// lifting price. Mock sheets use the same adapter shape as
// tests/perfect-scripts.test.mjs (separate value + formula grids).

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
    },
    writeRow: (row, rowValues) => {
      rowValues.forEach((value, i) => {
        const key = `${colName(i + 1)}${row}`;
        if (typeof value === 'string' && value.startsWith('=')) {
          formulaGrid.set(key, value); grid.delete(key);
        } else { grid.set(key, value); formulaGrid.delete(key); }
      });
      return row;
    }
  };
}

function loadScript() {
  const context = vm.createContext({ console });
  vm.runInContext(fs.readFileSync('apps-script/EodSubmit.gs', 'utf8'), context);
  return context;
}

const SECRET = 's'.repeat(20);

function stockEnv(context) {
  const items = mockSheet({
    A1: 'Code', B1: 'Sheet Name', C1: 'App Name', D1: 'Category',
    E1: 'Lifting source', F1: 'Fixed selling price',
    G1: 'Commission rule', H1: 'Active',
    A2: 'ERS', B2: 'ERS', C2: 'ERS', D2: 'ERS', H2: 'Yes',
    A3: 'SIM-N1', B3: 'No. 1 Plan', C3: 'No. 1 Plan', D3: 'Product', H3: 'Yes',
    A4: 'HND-007', B4: 'GDL G2', C4: 'GDL G2', D4: 'Handset',
    E4: 'Stock In', G4: 0, H4: 'Yes',
    A5: 'ALO-002', B5: 'Alo CC Camera A3A', C5: 'Alo CC Camera A3A',
    D5: 'Alo', E5: 'Stock In', G5: 0, H5: 'Yes',
    A6: 'DEV-009', B6: 'Pocket Router', C6: 'Pocket Router',
    D6: 'Device', E6: 'Stock In', G6: 0, H6: 'Yes',
    A7: 'HND-003', B7: 'Old Phone', C7: 'Old Phone', D7: 'Handset',
    H7: 'No'
  });
  const master = mockSheet({
    A1: 'Item', B1: 'Live Stock', C1: 'Received', D1: 'Sold',
    E1: 'Avg Lifting', F1: 'Fixed Price', G1: 'Commission',
    H1: 'Stock Value',
    A2: 'ERS', E2: 1,
    A3: 'GDL G2', E3: 100, G3: 0, // E hard-coded: must become weighted avg
    A4: 'No. 1 Plan', E4: 400, G4: 0,
    B5: 999, // blank-A row with a hard-coded total: never claimed
    A7: 'Total', B7: 123
  }, {
    G2: "=SUM('Stock In'!G:G)",
    B3: '=C3-D3', C3: "=SUMIFS('Stock In'!$D:$D,'Stock In'!$C:$C,$A3)",
    D3: "=SUMIF('30'!$A:$A,$A3,'30'!$B:$B)", H3: '=ROUND(B3*E3,2)',
    B4: '=C4-D4', C4: "=SUMIFS('Stock In'!$D:$D,'Stock In'!$C:$C,$A4)",
    D4: "=SUMIF('30'!$A:$A,$A4,'30'!$B:$B)", H4: '=ROUND(B4*E4,2)'
  });
  const stockIn = mockSheet({
    A1: 'Date', B1: 'Invoice No', C1: 'Item', D1: 'Qty',
    E1: 'Unit Lifting', F1: 'Total', G1: 'Commission',
    H1: 'Supplier', I1: 'StockInId',
    A2: new Date(2026, 11, 1), B2: 'INV-OLD', C2: 'GDL G2',
    D2: 10, E2: 100, F2: 1000,
    A3: new Date(2026, 11, 1), B3: 'INV-OLD', C3: 'No. 1 Plan',
    D3: 10, E3: 400, F3: 4000
  });
  const day1 = mockSheet({ G70: new Date(2026, 11, 1) });
  const day30 = mockSheet({
    A3: 'No. 1 Plan', B3: 4,
    A39: 'GDL G2', B39: 2, C39: 1500,
    A40: 'Nokia 110', B40: 1, C40: 3099,
    G70: new Date(2026, 11, 30)
  });
  const template = mockSheet();
  const log = mockSheet({
    A1: 'At', B1: 'Mode', C1: 'SubmitId', D1: 'Date', E1: 'Tab',
    F1: 'Hash', G1: 'By', H1: 'PriorCells', I1: 'Result', J1: 'Note'
  });
  const sheets = {
    1: day1, 30: day30, Master_Template: template, Items: items,
    'Stock In': stockIn, 'Master Database': master, 'EOD Log': log
  };
  const state = { backups: 0 };
  const env = {
    secret: SECRET,
    nowIso: () => '2026-12-31T00:00:00.000Z',
    getDaySheet: (tab) => sheets[tab] || null,
    getSheet: (name) => sheets[name] || null,
    getAllSheets: () => Object.entries(sheets)
      .map(([name, sheet]) => ({ name, sheet })),
    getLogSheet: () => log,
    backupOnce: () => (state.backups++ === 0 ? 'Dec 2026 TEST — backup' : '')
  };
  return {
    items, master, stockIn, day30, log, sheets, env, state,
    execute: context.eodExecute_
  };
}

// App dialect payload; hash built by hand so the model-field suffix
// format is pinned to the app: old parts + "|new-model|category"
// for a new model ("|0|category" for known-model script rows).
function appStockPayload(context, extra = {}) {
  const payload = {
    v: 1, type: 'stock-in', date: '30/12/2026', dateKey: '2026-12-30',
    item: 'GDL G2', qty: 10, liftingPrice: 200, invoice: 'INV-2',
    total: 2000, by: 'Rafi',
    actor: { uid: 'uid-1', name: 'Rafi', role: 'admin' },
    secret: SECRET, ...extra
  };
  const parts = [payload.dateKey, payload.item, String(payload.qty),
    String(payload.liftingPrice), payload.invoice, payload.actor.uid];
  let text = parts.join('|');
  if (payload.isNewModel === true) {
    text += `|new-model|${payload.modelCategory || ''}`;
  } else if (payload.isNewModel !== undefined
      || payload.modelCategory !== undefined) {
    const flag = payload.isNewModel === undefined ? '' : '0';
    text += `|${flag}|${payload.modelCategory || ''}`;
  }
  payload.hash = context.eodHash_(text);
  payload.stockInId = `stockin_${payload.dateKey}_${payload.hash.slice(0, 12)}`;
  return payload;
}

function scriptStockPayload(context, items, extra = {}) {
  const payload = {
    v: 2, mode: 'stockIn', date: '30/12/2026', dateKey: '2026-12-30',
    stockInId: 'stock_2026-12-30_1_abcd1234', role: 'manager',
    by: 'Rafi', items, secret: SECRET, ...extra
  };
  payload.hash = context.eodHash_(context.eodStockCanonical_(payload));
  return payload;
}

const countWhere = (sheet, col, value) => sheet.getAllValues()
  .filter((row) => row[col] === value).length;

test('existing model: Master E becomes weighted avg (10@100 + 10@200 = 150), stock increases, duplicate safe', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const payload = appStockPayload(context, {
    isNewModel: false, modelCategory: 'Handset'
  });
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  // Live stock was 10 received - 2 sold = 8; +10 receipt = 18.
  assert.equal(result.master.row, 3);
  assert.equal(result.master.received, 20);
  assert.equal(result.master.sold, 2);
  assert.equal(result.master.liveStock, 18);
  assert.equal(result.master.avgLifting, 150);
  assert.equal(result.master.createdModel, false);
  assert.equal(result.master.code, 'HND-007');
  assert.equal(result.rows[0].master.avgLifting, 150);
  assert.equal(s.master.formulaGrid.get('E3'),
    "=IF(C3=0,0,SUMIFS('Stock In'!$F:$F,'Stock In'!$C:$C,$A3)/C3)");
  assert.equal(s.master.formulaGrid.get('B3'), '=C3-D3'); // preserved
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 1);
  assert.equal(countWhere(s.items, 1, 'GDL G2'), 1);
  assert.equal(countWhere(s.master, 0, 'GDL G2'), 1);

  const retry = s.execute(payload, s.env);
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.master.avgLifting, 150);
  assert.equal(retry.master.liveStock, 18);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 1);
  assert.equal(countWhere(s.items, 1, 'GDL G2'), 1);
  assert.equal(countWhere(s.master, 0, 'GDL G2'), 1);
  assert.equal(s.state.backups, 1);
});

test('new model: Items HND code + Master first blank row B-H formulas, duplicate, reversal keeps registry/Master, reuse', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const payload = appStockPayload(context, {
    item: 'Nokia 110', qty: 5, liftingPrice: 1000, invoice: 'INV-N',
    total: 5000, isNewModel: true, modelCategory: 'Handset'
  });
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.master.row, 6); // row 5 blank-A total skipped
  assert.equal(result.master.received, 5);
  assert.equal(result.master.sold, 1);
  assert.equal(result.master.liveStock, 4);
  assert.equal(result.master.avgLifting, 1000);
  assert.equal(result.master.createdModel, true);
  assert.equal(result.master.createdRegistry, true);
  assert.equal(result.master.createdMaster, true);
  assert.equal(result.master.code, 'HND-008'); // next after HND-007
  assert.equal(result.rows[0].code, 'HND-008');
  assert.equal(result.rows[0].isNewModel, true);
  assert.equal(result.rows[0].modelCategory, 'Handset');

  const itemsRow = s.items.getAllValues().findIndex((r) => r[1] === 'Nokia 110') + 1;
  assert.ok(itemsRow > 1);
  assert.equal(s.items.grid.get(`A${itemsRow}`), 'HND-008');
  assert.equal(s.items.grid.get(`B${itemsRow}`), 'Nokia 110');
  assert.equal(s.items.grid.get(`C${itemsRow}`), 'Nokia 110');
  assert.equal(s.items.grid.get(`D${itemsRow}`), 'Handset');
  assert.equal(s.items.grid.get(`E${itemsRow}`), 'Stock In');
  assert.equal(s.items.grid.get(`F${itemsRow}`), '');
  assert.equal(s.items.grid.get(`G${itemsRow}`), 0);
  assert.equal(s.items.grid.get(`H${itemsRow}`), 'Yes');

  assert.equal(s.master.grid.get('A6'), 'Nokia 110');
  assert.equal(s.master.grid.get('B5'), 999); // total row untouched
  assert.equal(s.master.formulaGrid.get('B6'), '=C6-D6');
  assert.equal(s.master.formulaGrid.get('C6'),
    "=SUMIFS('Stock In'!$D:$D,'Stock In'!$C:$C,$A6)");
  assert.match(s.master.formulaGrid.get('D6'), /SUMIF\('1'!\$A:\$A,\$A6,'1'!\$B:\$B\)/);
  assert.match(s.master.formulaGrid.get('D6'), /SUMIF\('30'!\$A:\$A,\$A6,'30'!\$B:\$B\)/);
  assert.equal(s.master.formulaGrid.get('E6'),
    "=IF(C6=0,0,SUMIFS('Stock In'!$F:$F,'Stock In'!$C:$C,$A6)/C6)");
  assert.equal(s.master.grid.get('F6'), '');
  assert.equal(s.master.formulaGrid.get('G6'),
    "=SUMIFS('Stock In'!$G:$G,'Stock In'!$C:$C,$A6)");
  assert.equal(s.master.formulaGrid.get('H6'), '=ROUND(B6*E6,2)');
  assert.equal(result.master.formulas.avgLifting,
    s.master.formulaGrid.get('E6'));
  assert.match(JSON.stringify(s.log.getAllValues()),
    /Created model HND-008 Nokia 110 \(Handset\), Master row 6/);

  const retry = s.execute(payload, s.env);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.master.createdModel, true);
  assert.equal(retry.master.code, 'HND-008');
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 1);
  assert.equal(countWhere(s.master, 0, 'Nokia 110'), 1);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 1);

  const reversal = s.execute({
    v: 1, type: 'stock-in-reversal', stockInId: payload.stockInId,
    date: '30/12/2026',
    actor: { uid: 'uid-1', name: 'Rafi', role: 'owner' },
    reason: 'Wrong invoice', secret: SECRET
  }, s.env);
  assert.equal(reversal.ok, true, reversal.error);
  assert.equal(reversal.blanked, 1);
  assert.equal(reversal.keptRegistry, true);
  assert.equal(reversal.keptMaster, true);
  assert.equal(countWhere(s.stockIn, 2, 'Nokia 110'), 0); // receipt blanked
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 1); // searchable
  assert.equal(countWhere(s.master, 0, 'Nokia 110'), 1);
  assert.match(JSON.stringify(s.log.getAllValues()), /Items\/Master kept/);

  // Later Stock In reuses the kept registry/Master; the reversed
  // receipt no longer counts toward received/avg.
  const again = appStockPayload(context, {
    item: 'Nokia 110', qty: 2, liftingPrice: 1200, invoice: 'INV-N2',
    total: 2400, isNewModel: false, modelCategory: 'Handset'
  });
  const reused = s.execute(again, s.env);
  assert.equal(reused.ok, true, reused.error);
  assert.equal(reused.master.code, 'HND-008');
  assert.equal(reused.master.row, 6);
  assert.equal(reused.master.createdModel, false);
  assert.equal(reused.master.received, 2);
  assert.equal(reused.master.liveStock, 1); // 2 received - 1 sold
  assert.equal(reused.master.avgLifting, 1200);
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 1);
  assert.equal(countWhere(s.master, 0, 'Nokia 110'), 1);
});

test('Alo and Router categories: next ALO/DEV codes; unknown known-model with category still registered', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const payload = scriptStockPayload(context, [
    { name: 'Alo CC Camera A9', qty: 2, unitPrice: 500, invoice: 'INV-A',
      isNewModel: true, modelCategory: 'Alo' },
    { name: 'New Router X', qty: 3, unitPrice: 700, invoice: 'INV-R',
      isNewModel: false, modelCategory: 'Router' }
  ]);
  assert.match(context.eodStockCanonical_(payload), /\|new-model\|Alo/);
  assert.match(context.eodStockCanonical_(payload), /\|0\|Router/);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.rows[0].master.code, 'ALO-003');
  assert.equal(result.rows[0].master.category, 'Alo');
  assert.equal(result.rows[0].master.createdModel, true);
  assert.equal(result.rows[1].master.code, 'DEV-010');
  assert.equal(result.rows[1].master.category, 'Router');
  assert.equal(result.rows[1].master.createdModel, true);
  assert.equal(result.masters.length, 2);
  assert.notEqual(result.rows[0].master.row, result.rows[1].master.row);
  assert.equal(countWhere(s.items, 1, 'Alo CC Camera A9'), 1);
  assert.equal(countWhere(s.items, 1, 'New Router X'), 1);
  assert.equal(countWhere(s.master, 0, 'Alo CC Camera A9'), 1);
  assert.equal(countWhere(s.master, 0, 'New Router X'), 1);

  const retry = s.execute(payload, s.env);
  assert.equal(retry.duplicate, true);
  assert.equal(countWhere(s.items, 1, 'Alo CC Camera A9'), 1);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 2);
});

test('auto-add intent for existing registry model reuses it, no duplicate', () => {
  const context = loadScript();
  const s = stockEnv(context);
  // Typed on a phone that did not know GDL G2 exists yet, with a
  // wrong inferred category: Sheet reuses the registry/Master row.
  const payload = appStockPayload(context, {
    item: 'GDL G2', qty: 5, liftingPrice: 200, invoice: 'INV-AUTO',
    total: 1000, isNewModel: true, modelCategory: 'Alo'
  });
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.rows[0].master.createdModel, false);
  assert.equal(result.rows[0].master.received, 15);
  assert.equal(countWhere(s.items, 1, 'GDL G2'), 1);
  assert.equal(countWhere(s.master, 0, 'GDL G2'), 1);
});

test('hash covers isNewModel/category: tamper, missing category, bad category all reject with zero writes', () => {
  const context = loadScript();
  let s = stockEnv(context);
  const payload = appStockPayload(context, {
    item: 'Nokia 110', qty: 5, liftingPrice: 1000, invoice: 'INV-N',
    total: 5000, isNewModel: true, modelCategory: 'Handset'
  });
  const tampered = { ...payload, modelCategory: 'Alo' };
  const rejected = s.execute(tampered, s.env);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /hash mismatch/);
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 0);
  assert.equal(countWhere(s.master, 0, 'Nokia 110'), 0);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 0);
  assert.equal(s.items.writes.length + s.master.writes.length, 0);

  s = stockEnv(context);
  const noCategory = appStockPayload(context, {
    item: 'Nokia 110', qty: 5, liftingPrice: 1000, invoice: 'INV-N',
    total: 5000, isNewModel: true
  });
  const missing = s.execute(noCategory, s.env);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Model category is required/);
  assert.equal(countWhere(s.stockIn, 2, 'Nokia 110'), 0);

  s = stockEnv(context);
  const badCategory = appStockPayload(context, {
    item: 'Nokia 110', qty: 5, liftingPrice: 1000, invoice: 'INV-N',
    total: 5000, isNewModel: true, modelCategory: 'Spaceship'
  });
  assert.equal(s.execute(badCategory, s.env).ok, false);
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 0);
});

test('all non-ERS Master items get weighted avg; ERS Master row preserved', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const payload = scriptStockPayload(context, [
    { code: 'ERS', name: 'ERS', qty: 1, unitPrice: 50000, invoice: 'INV-1' },
    { code: 'SIM-N1', name: 'No. 1 Plan', qty: 10, unitPrice: 500,
      invoice: 'INV-1', supplier: 'GP' }
  ]);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.rows[0].master, null); // ERS preserved
  assert.equal(s.master.grid.get('E2'), 1);
  assert.equal(s.master.formulaGrid.get('G2'), "=SUM('Stock In'!G:G)");
  // Product: old 10@400 + new 10@500 = 450 avg; 20 - 4 sold = 16.
  assert.equal(result.rows[1].master.row, 4);
  assert.equal(result.rows[1].master.received, 20);
  assert.equal(result.rows[1].master.liveStock, 16);
  assert.equal(result.rows[1].master.avgLifting, 450);
  assert.equal(result.rows[1].master.createdModel, false);
  assert.equal(s.master.formulaGrid.get('E4'),
    "=IF(C4=0,0,SUMIFS('Stock In'!$F:$F,'Stock In'!$C:$C,$A4)/C4)");
});

test('known registry model without Master row creates Master only; inactive registry reactivates without duplicate', () => {
  const context = loadScript();
  let s = stockEnv(context);
  s.master.grid.delete('A3'); s.master.grid.delete('E3');
  s.master.grid.delete('G3');
  for (const cell of ['B3', 'C3', 'D3', 'H3']) s.master.formulaGrid.delete(cell);
  const known = appStockPayload(context, {
    isNewModel: false, modelCategory: 'Handset'
  });
  const created = s.execute(known, s.env);
  assert.equal(created.ok, true, created.error);
  assert.equal(created.master.code, 'HND-007');
  assert.equal(created.master.createdRegistry, false);
  assert.equal(created.master.createdMaster, true);
  assert.equal(created.master.row, 3);
  assert.equal(created.master.avgLifting, 150);
  assert.equal(countWhere(s.items, 1, 'GDL G2'), 1);
  assert.equal(countWhere(s.master, 0, 'GDL G2'), 1);

  s = stockEnv(context);
  const inactive = appStockPayload(context, {
    item: 'Old Phone', qty: 4, liftingPrice: 800, invoice: 'INV-O',
    total: 3200, isNewModel: true, modelCategory: 'Handset'
  });
  const reactivated = s.execute(inactive, s.env);
  assert.equal(reactivated.ok, true, reactivated.error);
  assert.equal(reactivated.master.code, 'HND-003');
  assert.equal(reactivated.master.createdRegistry, false);
  assert.equal(reactivated.master.reactivatedRegistry, true);
  assert.equal(countWhere(s.items, 1, 'Old Phone'), 1);
  assert.equal(s.items.grid.get('H7'), 'Yes');
  assert.equal(s.items.grid.get('G7'), 0);
  assert.equal(countWhere(s.master, 0, 'Old Phone'), 1);
});

test('partial-failure duplicate: Stock In marker without log completes registry/Master once, appends nothing twice', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const payload = appStockPayload(context, {
    item: 'Nokia 110', qty: 5, liftingPrice: 1000, invoice: 'INV-N',
    total: 5000, isNewModel: true, modelCategory: 'Handset'
  });
  // Simulate a first attempt that appended Stock In but died
  // before Items/Master/log.
  s.stockIn.appendRow([new Date(2026, 11, 30), 'INV-N', 'Nokia 110',
    5, 1000, '=ROUND(D4*E4,2)', '', '', payload.stockInId]);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.duplicate, true);
  assert.equal(result.master.code, 'HND-008');
  assert.equal(result.master.createdModel, true);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 1);
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 1);
  assert.equal(countWhere(s.master, 0, 'Nokia 110'), 1);
  const retry = s.execute(payload, s.env);
  assert.equal(retry.duplicate, true);
  assert.equal(countWhere(s.stockIn, 8, payload.stockInId), 1);
  assert.equal(countWhere(s.items, 1, 'Nokia 110'), 1);
});

test('app payload exact: src new-model hash/id accepted by script, proof hash echoes', () => {
  const context = loadScript();
  const s = stockEnv(context);
  const { payload, errors } = buildStockInPayload({
    date: '30/12/2026', item: 'Nokia 110', qty: 5, liftingPrice: 1000,
    invoice: 'INV-N', isNewModel: true, modelCategory: 'Handset'
  }, { uid: 'uid-1', name: 'Rafi', role: 'admin' },
  { todayStr: '30/12/2026' });
  assert.deepEqual(errors, []);
  const result = s.execute({ ...payload, secret: SECRET }, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.stockInId, payload.stockInId);
  assert.equal(result.hash, payload.hash);
  assert.equal(result.master.code, 'HND-008');
  assert.equal(result.master.createdModel, true);
});

test('pre-filled F/G formulas past data do not push Stock In to row 1049', () => {
  const context = loadScript();
  const s = stockEnv(context);
  // TEST shape: data ends row 3, F formulas pre-filled to row 60,
  // plus a stray bug-created data row at 61.
  for (let r = 4; r <= 60; r++) {
    s.stockIn.formulaGrid.set(`F${r}`,
      `=IF(OR(D${r}="",E${r}=""),"",D${r}*E${r})`);
  }
  s.stockIn.grid.set('C61', 'Nokia 151');
  const payload = appStockPayload(context, {
    isNewModel: false, modelCategory: 'Handset'
  });
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.rows[0].row, 4);
  assert.equal(s.stockIn.grid.get('C4'), 'GDL G2');
  assert.equal(s.stockIn.formulaGrid.get('F4'), '=ROUND(D4*E4,2)');
});
