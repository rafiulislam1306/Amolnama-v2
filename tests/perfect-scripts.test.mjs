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
  master.grid.set('B2', 1); master.grid.set('B3', 2); master.grid.set('B4', 3);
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
    // TEST sheet layout: G Commission (Master G2 sums G), H Supplier.
    E1: 'Unit Lifting', F1: 'Total', G1: 'Commission', H1: 'Supplier', I1: 'StockInId',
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
  // Commission in G (Master G2 sums G), supplier in H, trace in I;
  // formulas ride in the append row itself.
  assert.equal(s.stockIn.formulaGrid.get(`G${ersRow}`), `=ROUND(D${ersRow}*E${ersRow}*0.0275,2)`);
  assert.equal(s.stockIn.formulaGrid.get(`F${ersRow}`), `=ROUND(D${ersRow}*E${ersRow},2)`);
  assert.equal(s.stockIn.grid.get(`H${ersRow}`), '');
  assert.equal(s.stockIn.grid.get(`I${ersRow}`), payload.stockInId);
  assert.equal(result.rows[0].commissionCell, `G${ersRow}`);
  assert.equal(result.row, ersRow);
  const simRow = result.rows[1].row;
  assert.equal(s.stockIn.grid.get(`G${simRow}`), ''); // non-ERS: no commission
  assert.equal(s.stockIn.grid.get(`H${simRow}`), 'GP'); // supplier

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


// ---- App dialect (perfect-system @93d14a4) exact payloads --------------------
// App submit v1: devices [{item,qty,price,source}], handovers
// [{name,amount,source}], no handsets/expenses, app quantities hash
// (p, s, ers, d|item|qty|price, h|Name|amount). Proof must come
// back in the same dialect or app verifyProof rejects it.
function appSubmitPayload(context, extra = {}) {
  const payload = {
    v: 1, mode: 'submit', date: '30/12/2026', dateKey: '2026-12-30', tab: '30',
    version: 1,
    products: [
      { name: 'No. 1 Plan', qty: 3, source: 'Report' },
      { name: 'Prime', qty: 0, source: 'Report' }
    ],
    services: [
      { name: 'Deactivation', qty: 10, source: 'Report' },
      { name: 'Itemized Bill (230/Month)', qty: 5, source: 'Report' }
    ],
    ersAmount: 2029,
    devices: [
      { item: 'GDL G2', qty: 2, price: 1500, source: 'App' },
      // Catalog model with no Items registry row: free-form device.
      { item: 'Walton X', qty: 1, price: 5000, source: 'App' }
    ],
    handovers: [
      { name: 'Cash Handover', amount: 50000, source: 'App' },
      { name: 'MFS Handover', amount: 12000, source: 'App' }
    ],
    mysimQty: 0, deactivationQty: 10,
    totals: { productQty: 3, serviceQty: 15, deviceQty: 3, handoverAmount: 62000, ersAmount: 2029 },
    by: 'Rafi', secret: SECRET, ...extra
  };
  const lines = [
    '2026-12-30|30', 'p|No. 1 Plan|3', 'p|Prime|0',
    's|Deactivation|10', 's|Itemized Bill (230/Month)|5', 'ers||2029',
    'd|GDL G2|2|1500', 'd|Walton X|1|5000',
    'h|Cash Handover|50000', 'h|MFS Handover|12000'
  ];
  payload.quantitiesHash = context.eodHash_(lines.join('\n'));
  payload.submitId = `submit_2026-12-30_1_${payload.quantitiesHash.slice(0, 8)}`;
  return payload;
}

test('App submit v1 exact: item/price devices, name handovers, app hash, proof shape, expenses preserved', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  const s = eodEnv(context);
  const payload = appSubmitPayload(context);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.quantitiesHash, payload.quantitiesHash);
  assert.equal(JSON.stringify(result.handovers), JSON.stringify([
    { name: 'Cash Handover', amount: 50000 },
    { name: 'MFS Handover', amount: 12000 }
  ]));
  assert.equal(s.day.grid.get('B3'), 3);
  assert.equal(s.day.grid.get('B34'), 5);
  assert.equal(s.day.grid.get('B39'), 2); // GDL G2 qty
  assert.equal(s.day.grid.get('C39'), 1500);
  assert.equal(s.day.grid.get('A40'), 'Walton X'); // unregistered model row
  assert.equal(s.day.grid.get('B40'), 1);
  assert.equal(s.day.grid.get('C40'), 5000);
  const deviceCells = result.cells.filter(c => c.section === 'devices');
  assert.equal(JSON.stringify(deviceCells.map(c => [c.name, c.value, c.price])),
    JSON.stringify([['GDL G2', 2, 1500], ['Walton X', 1, 5000]]));
  // Handovers: Closing row updated in place, MFS at 65. Expenses
  // field omitted -> existing Tea expense row untouched.
  assert.equal(s.day.grid.get('A57'), 'Cash Handover');
  assert.equal(s.day.grid.get('D57'), 50000);
  assert.equal(s.day.grid.get('A65'), 'MFS Handover');
  assert.equal(s.day.grid.get('D65'), 12000);
  assert.equal(s.day.grid.get('A58'), 'Tea');
  assert.equal(s.day.grid.get('D58'), 100);
  // Idempotent retry + reversal restores prior cells.
  const writes = s.day.writes.length;
  const retry = s.execute(payload, s.env);
  assert.equal(retry.duplicate, true);
  assert.equal(JSON.stringify(retry.handovers), JSON.stringify(result.handovers));
  assert.equal(s.day.writes.length, writes);
  const reversal = s.execute({
    v: 1, mode: 'reversal', submitId: payload.submitId,
    date: '30/12/2026', dateKey: '2026-12-30', tab: '30',
    reason: 'Wrong day', expectWritten: true, by: 'Rafi', secret: SECRET
  }, s.env);
  assert.equal(reversal.ok, true, reversal.error);
  assert.equal(s.day.grid.get('A57'), 'Closing');
  assert.equal(s.day.grid.get('D57'), 44521);
  assert.equal(s.day.grid.get('D65'), '');
  assert.equal(s.day.grid.get('A58'), 'Tea');
});

test('App submit: empty handovers array proof is []; bad handover name/duplicate rejected, zero writes', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  let s = eodEnv(context);
  const payload = appSubmitPayload(context, { handovers: [], devices: [] });
  const lines = [
    '2026-12-30|30', 'p|No. 1 Plan|3', 'p|Prime|0',
    's|Deactivation|10', 's|Itemized Bill (230/Month)|5', 'ers||2029'
  ];
  payload.quantitiesHash = context.eodHash_(lines.join('\n'));
  payload.submitId = `submit_2026-12-30_1_${payload.quantitiesHash.slice(0, 8)}`;
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(JSON.stringify(result.handovers), '[]');
  assert.equal(s.day.grid.get('A57'), 'Closing'); // omitted type never wiped
  assert.equal(s.day.grid.get('D57'), 44521);

  s = eodEnv(context);
  const bad = appSubmitPayload(context, {
    handovers: [{ name: 'Closing', amount: 100, source: 'App' }]
  });
  assert.equal(s.execute(bad, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);

  s = eodEnv(context);
  const dup = appSubmitPayload(context, {
    handovers: [
      { name: 'Cash Handover', amount: 100, source: 'App' },
      { name: 'Cash Handover', amount: 200, source: 'App' }
    ]
  });
  assert.equal(s.execute(dup, s.env).ok, false);
  assert.equal(s.day.writes.length, 0);
});

// App Stock In: type "stock-in", single item, actor, stockin_ id,
// hash over dateKey|item|qty|liftingPrice|invoice|actorUid.
function appStockPayload(context, extra = {}) {
  const payload = {
    v: 1, type: 'stock-in', date: '30/12/2026', dateKey: '2026-12-30',
    item: 'ERS', qty: 1, liftingPrice: 50000, invoice: 'INV-9', total: 50000,
    by: 'Rafi', actor: { uid: 'uid-1', name: 'Rafi', role: 'admin' },
    secret: SECRET, ...extra
  };
  payload.hash = context.eodHash_(
    [payload.dateKey, payload.item, String(payload.qty),
     String(payload.liftingPrice), payload.invoice, payload.actor.uid].join('|'));
  payload.stockInId = `stockin_${payload.dateKey}_${payload.hash.slice(0, 12)}`;
  return payload;
}

test('App Stock In exact: type stock-in, G commission, A-I append, idempotent, reversal alias', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  const s = eodEnv(context);
  // Blank G between two commission formulas is a non-ERS row:
  // formula repair must not fill it. Blank F total hole is filled.
  s.stockIn.grid.set('C3', 'ERS'); s.stockIn.grid.set('D3', 1); s.stockIn.grid.set('E3', 100);
  s.stockIn.formulaGrid.set('F3', '=ROUND(D3*E3,2)');
  s.stockIn.formulaGrid.set('G3', '=ROUND(D3*E3*0.0275,2)');
  s.stockIn.grid.set('C4', 'Prime'); s.stockIn.grid.set('D4', 10); s.stockIn.grid.set('E4', 50);
  s.stockIn.grid.set('C5', 'ERS'); s.stockIn.grid.set('D5', 1); s.stockIn.grid.set('E5', 100);
  s.stockIn.formulaGrid.set('F5', '=ROUND(D5*E5,2)');
  s.stockIn.formulaGrid.set('G5', '=ROUND(D5*E5*0.0275,2)');

  const payload = appStockPayload(context);
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.stockInId, payload.stockInId);
  assert.equal(result.hash, payload.hash);
  assert.equal(result.row, 6);
  assert.equal(s.stockIn.grid.get('B6'), 'INV-9');
  assert.equal(s.stockIn.grid.get('C6'), 'ERS');
  assert.equal(s.stockIn.grid.get('D6'), 1);
  assert.equal(s.stockIn.grid.get('E6'), 50000);
  assert.equal(s.stockIn.formulaGrid.get('F6'), '=ROUND(D6*E6,2)');
  assert.equal(s.stockIn.formulaGrid.get('G6'), '=ROUND(D6*E6*0.0275,2)');
  assert.equal(s.stockIn.grid.get('H6'), '');
  assert.equal(s.stockIn.grid.get('I6'), payload.stockInId);
  assert.equal(result.rows[0].commission, 1375);
  assert.equal(result.rows[0].commissionCell, 'G6');
  assert.equal(s.stockIn.formulaGrid.get('G4'), undefined); // not hole-filled
  assert.equal(s.stockIn.formulaGrid.get('F4'), '=ROUND(D4*E4,2)');

  const retry = s.execute(payload, s.env);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.row, 6);
  assert.equal(s.stockIn.getAllValues().filter(r => r[8] === payload.stockInId).length, 1);

  // Unregistered name-only model writes as-is, no commission.
  const device = appStockPayload(context, {
    item: 'Walton X', qty: 3, liftingPrice: 1000, invoice: 'INV-10', total: 3000
  });
  const deviceResult = s.execute(device, s.env);
  assert.equal(deviceResult.ok, true, deviceResult.error);
  assert.equal(s.stockIn.grid.get(`C${deviceResult.row}`), 'Walton X');
  assert.equal(s.stockIn.grid.get(`G${deviceResult.row}`), '');

  // Bad role / tampered hash rejected, nothing appended.
  const agent = appStockPayload(context, {
    invoice: 'INV-11', actor: { uid: 'uid-2', name: 'Agent', role: 'user' }
  });
  assert.equal(s.execute(agent, s.env).ok, false);
  const tampered = { ...payload, qty: 2, total: 100000 };
  assert.equal(s.execute(tampered, s.env).ok, false);

  // Reversal via app alias spelling + actor role.
  const reversal = s.execute({
    v: 1, type: 'stock-in-reversal', stockInId: payload.stockInId,
    date: '30/12/2026', actor: { uid: 'uid-1', name: 'Rafi', role: 'owner' },
    reason: 'Wrong invoice', secret: SECRET
  }, s.env);
  assert.equal(reversal.ok, true, reversal.error);
  assert.equal(reversal.blanked, 1);
  assert.equal(s.stockIn.grid.get('C6'), '');
  assert.equal(s.stockIn.grid.get('G6'), '');
  assert.equal(s.stockIn.grid.get('I6'), '');
});


test('Script v2 submit with expenses omitted: expense rows preserved, proof hash still matches', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  const s = eodEnv(context);
  const payload = submitPayload(context, { expenses: undefined });
  const result = s.execute(payload, s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.quantitiesHash, payload.quantitiesHash);
  assert.equal(s.day.grid.get('A58'), 'Tea'); // preserved, reported not hashed
  assert.equal(s.day.grid.get('D58'), 100);
});

// ---- MonthlyTemplateAndCalc ---------------------------------------------------------

function rolloverEnv({ duplicate = false, verifyFail = false, lock = true, hiddenDailyTabs = 0 } = {}) {
  const calls = [];
  const copy = {
    name: 'Jan 2027', url: 'https://example.invalid/jan',
    rebuildDailyTabs: () => calls.push('rebuild'),
    writeOpeningBalances: () => calls.push('opening'),
    protectDailyTabs: (owner) => calls.push(`protect:${owner}`),
    readOpeningBalances: () => (verifyFail
      ? [{ item: 'No. 1 Plan', qty: 1 }]
      : [{ item: 'No. 1 Plan', qty: 10 }, { item: 'ERS', qty: 5000 }]),
    countFormulaMismatches: () => 0,
    countHiddenDailyTabs: () => hiddenDailyTabs,
    checkProtection: () => true,
    getEditors: () => ['eric@example.com'],
    getViewers: () => ['manager@example.com', 'owner-view@example.com'],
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
      owner: 'eric@example.com',
      editors: ['eric@example.com'],
      viewers: ['manager@example.com', 'owner-view@example.com'],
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
  assert.match(ok.report, /Daily tabs: visible/);
  assert.equal(ok.verify.hiddenDailyTabs, 0);
  assert.deepEqual(r.calls, [
    'copy:Jan 2027', 'rebuild', 'opening', 'protect:eric@example.com',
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

  r = rolloverEnv({ hiddenDailyTabs: 31 });
  const hidden = context.mtExecuteRollover_(2027, 1, r.env);
  assert.equal(hidden.ok, false);
  assert.equal(hidden.verify.hiddenDailyTabs, 31);
  assert.match(hidden.error, /Daily tabs: 31 hidden/);
  assert.ok(r.calls.includes('trash'));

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

test('Monthly: TEST Master header Item Name & Model is recognized', () => {
  const context = loadGs('apps-script/MonthlyTemplateAndCalc.gs');
  const cols = context.mtMasterColumnsFromValues_([[
    'Item Name & Model', 'Live Current Stock', 'Total Received Qty',
    'Total Sold Qty', 'Avg. Lifting Price'
  ]]);
  assert.deepEqual(
    { item: cols.item, live: cols.live, lifting: cols.lifting, headerRow: cols.headerRow },
    { item: 1, live: 2, lifting: 5, headerRow: 1 }
  );
});

test('Monthly daily tabs: hidden template copies are shown and existing books repaired', () => {
  const monthly = fs.readFileSync('apps-script/MonthlyTemplateAndCalc.gs', 'utf8');
  const eod = fs.readFileSync('apps-script/EodSubmit.gs', 'utf8');
  assert.match(monthly, /sheet\.setName\(String\(day\)\);[\s\S]{0,220}sheet\.showSheet\(\);/);
  assert.match(monthly, /copy\.showDailyTabs\(\);[\s\S]{0,1200}hiddenDailyTabs: copy\.countHiddenDailyTabs\(\)/);
  assert.match(eod, /function eodShowDailyTabs_\(ss\)/);
  assert.match(eod, /showDailyTabs: function \(\) \{ return eodShowDailyTabs_\(ss\); \}/);
  assert.match(monthly, /'A39:C53', 'A57:D66', 'I70'/);
  assert.doesNotMatch(monthly, /preserveSharing|file\.addViewers/); // no auto-share
  assert.match(monthly, /protection\.removeEditors\(others\)/);
  assert.match(monthly, /if \(!isDaily\) \{[\s\S]{0,500}setWarningOnly\(true\)/);
  assert.match(monthly, /function mtRepairWorkbookProtection_\(ss\)/);
  assert.match(eod, /env\.repairProtection\(\)/);

  const context = loadGs('apps-script/EodSubmit.gs');
  let shown = 0;
  const env = { secret: SECRET, showDailyTabs: () => { shown++; }, repairProtection: () => { shown += 10; } };
  assert.equal(context.eodExecute_({ secret: 'wrong' }, env).error, 'Unauthorized.');
  assert.equal(shown, 0); // no repair before secret validation
  assert.match(context.eodExecute_({ secret: SECRET, mode: 'unknown' }, env).error,
    /Unknown mode/);
  assert.equal(shown, 0); // writes/unknown never pay maintenance scan
  context.eodExecute_({
    secret: SECRET, action: 'monthStatus', monthKey: '2027-02',
    fromMonthKey: '2027-01', year: 2027, month: 2,
    idempotencyKey: 'month_2027-02',
    actor: { uid: 'u1', name: 'Rafi', role: 'admin' }
  }, { ...env, monthStatus: () => ({ ok: true }) });
  assert.equal(shown, 11); // Month Setup repairs routed workbook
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

test('EOD endpoint: strict validation retry, specific error, header row not repaired', () => {
  const context = loadGs('apps-script/EodSubmit.gs');
  // Specific error surfaces, secret-like tokens never do.
  const msg = context.eodEndpointError_(
    new Error('Data validation rules reject Pocket Router ' + 'x'.repeat(40)));
  assert.match(msg, /Sheet write failed: Data validation rules reject Pocket Router/);
  assert.doesNotMatch(msg, /xxxx/);
  assert.match(msg, /retry is safe/);
  // GAS adapter clears validation on the one cell and retries.
  const src = fs.readFileSync('apps-script/EodSubmit.gs', 'utf8');
  assert.match(src, /clearDataValidations\(\)/);
  assert.match(src, /clearValidations\('A39:C53'\)/);
  assert.match(src, /SpreadsheetApp\.flush\(\)/);
  assert.doesNotMatch(src, /Endpoint error\. Nothing was confirmed/);
  // Section-header row (Master Handset: label in A, blank B/C) is
  // intentional blank, not a formula hole.
  const s = eodEnv(context);
  s.master.grid.set('A5', 'Handset');
  s.master.formulaGrid.set('C4', '=A4+B4');
  s.master.formulaGrid.set('C6', '=A6+B6');
  s.master.grid.set('A6', 'GDL G2'); s.master.grid.set('B6', 4);
  const result = s.execute(submitPayload(context), s.env);
  assert.equal(result.ok, true, result.error);
  assert.equal(s.master.formulaGrid.get('C5'), undefined);
});
