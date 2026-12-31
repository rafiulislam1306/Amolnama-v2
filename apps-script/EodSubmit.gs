/**
 * EodSubmit.gs — Amolnama Day Close Final Submit endpoint (Phase 4).
 *
 * Add this file to the existing bound Apps Script project
 * "MonthlyTemplateAndCalc" (do not change Code.gs), set the Script
 * Property EOD_SHARED_SECRET, then deploy as a Web App:
 *   Execute as: Me · Who has access: Anyone
 * "Anyone" only means the URL can be called without a Google login;
 * every request must carry the shared secret, and this script only
 * ever writes the daily tab's editable input cells:
 *   A3:B20 (products), C24 (ERS amount), B25:B34 (services),
 *   A39:C53 (handsets), A57:D63 (expenses; only A and D are written).
 * It never writes formulas, Master Database, Live Stock or Stock In.
 * G35 is inside the protected editable set but is never written here.
 *
 * Safety: secret check, payload validation, quantities-hash check,
 * workbook backup copy before the first write, pre-submit cell record
 * + append-only "EOD Log" tab, idempotent submitId, read-back proof,
 * reversal restores the recorded prior cells. All validation happens
 * before any cell is written, so a rejected submit writes nothing.
 *
 * The pure logic (eodExecute_ and helpers) takes an `env` adapter so
 * it is unit-tested in Node with mock sheets (tests/eod-submit.test.mjs).
 * Only doPost and the eodGasEnv_ adapter touch Google services.
 */

var EOD_LOG_SHEET = 'EOD Log';
var EOD_LOG_HEADER = ['At', 'Mode', 'SubmitId', 'Date', 'Tab', 'Hash', 'By',
  'PriorCells', 'Result', 'Note'];

// ---- Small helpers (mirrored in src/features/eod/submit.js) -------------------

function eodNum_(value) {
  var n = Number(value);
  return isFinite(n) ? n : 0;
}
function eodRound2_(value) {
  var n = eodNum_(value);
  var sign = n < 0 ? -1 : 1;
  return sign * Math.round((Math.abs(n) + 1e-9) * 100) / 100;
}
function eodFmtNum_(value) {
  return String(eodRound2_(value));
}
function eodClean_(value) {
  return String(value === null || value === undefined ? '' : value)
    .trim().replace(/\s+/g, ' ');
}
function eodHash_(text) {
  var h1 = 0x811c9dc5;
  var h2 = 0x01000193;
  var s = String(text || '');
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  function hex(n) {
    var out = n.toString(16);
    while (out.length < 8) out = '0' + out;
    return out;
  }
  return hex(h1) + hex(h2);
}
function eodCanonicalLines_(data) {
  var lines = [data.dateKey + '|' + data.tab];
  (data.products || []).forEach(function (p) {
    lines.push('p|' + p.name + '|' + eodFmtNum_(p.qty));
  });
  (data.services || []).forEach(function (s) {
    lines.push('s|' + s.name + '|' + eodFmtNum_(s.qty));
  });
  lines.push('ers||' + eodFmtNum_(data.ersAmount));
  (data.handsets || []).forEach(function (h) {
    lines.push('h|' + h.name + '|' + eodFmtNum_(h.qty) + '|' + eodFmtNum_(h.price));
  });
  (data.expenses || []).forEach(function (e) {
    lines.push('e|' + e.description + '|' + eodFmtNum_(e.amount));
  });
  return lines.join('\n');
}
function eodQuantitiesHash_(data) {
  return eodHash_(eodCanonicalLines_(data));
}

// Item-name lookup key: punctuation/case-insensitive, with the known
// Sheet-vs-app spelling aliases folded together.
function eodNameKey_(name) {
  var key = eodClean_(name).toLowerCase().replace(/[^a-z0-9]+/g, '');
  var aliases = {
    ownership: 'ownershiptransfer',
    regularkit: 'normalkit',
    focregular: 'focnormal',
    focgovtregular: 'focgovt',
    focgovtesim: 'focgovt',
    mysim: 'mysim'
  };
  return aliases[key] || key;
}

// Expense descriptions come from free-text app notes; never let one be
// interpreted as a formula.
function eodSafeText_(value) {
  var text = eodClean_(value).slice(0, 80);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}
function eodUnsafeText_(value) {
  var text = eodClean_(value);
  return /^'[=+\-@]/.test(text) ? text.slice(1) : text;
}

// Only these cells may ever be written or restored.
function eodEditableCell_(cell) {
  return /^[AB]([3-9]|1\d|20)$/.test(cell)          // A3:B20 products
    || cell === 'C24'                                 // ERS amount
    || /^B(2[5-9]|3[0-4])$/.test(cell)                // B25:B34 services
    || cell === 'G35'                                 // editable, never written
    || /^[ABC](39|4\d|5[0-3])$/.test(cell)            // A39:C53 handsets
    || /^[ABCD](5[7-9]|6[0-3])$/.test(cell);          // A57:D63 expenses
}

// ---- Payload validation ---------------------------------------------------------

function eodValidateSubmit_(p) {
  var errors = [];
  if (!p || p.v !== 1 || p.mode !== 'submit') errors.push('Invalid payload.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey || '')) errors.push('Invalid dateKey.');
  var m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(p.date || '');
  if (!m) errors.push('Invalid date.');
  else {
    if (p.dateKey !== m[3] + '-' + m[2] + '-' + m[1]) errors.push('Date mismatch.');
    if (p.tab !== String(Number(m[1]))) errors.push('Tab does not match date.');
    var d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    if (d.getDate() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1) {
      errors.push('Invalid calendar date.');
    }
  }
  if (!/^submit_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.submitId || '')
      || String(p.submitId).indexOf('submit_' + p.dateKey + '_') !== 0) {
    errors.push('Invalid submitId.');
  }
  if ((p.products || []).length > 18) errors.push('Too many product rows.');
  if ((p.services || []).length > 10) errors.push('Too many service rows.');
  if ((p.handsets || []).length > 15) errors.push('Too many handset rows.');
  if ((p.expenses || []).length > 7) errors.push('Too many expense rows.');
  function checkItems(list) {
    (list || []).forEach(function (item) {
      var name = eodClean_(item && item.name);
      if (!name || name.length > 80 || /^[=]/.test(name)) errors.push('Invalid item name.');
      if (!Number.isInteger(item.qty) || item.qty < 0 || item.qty > 100000) {
        errors.push('Invalid quantity for ' + (name || 'item') + '.');
      }
    });
  }
  checkItems(p.products); checkItems(p.services); checkItems(p.handsets);
  (p.handsets || []).forEach(function (h) {
    if (!(eodNum_(h.price) >= 0) || eodNum_(h.price) > 10000000) {
      errors.push('Invalid price for ' + eodClean_(h.name) + '.');
    }
  });
  (p.expenses || []).forEach(function (e) {
    if (!eodClean_(e.description) || !(eodNum_(e.amount) > 0)
        || eodNum_(e.amount) > 10000000) errors.push('Invalid expense row.');
  });
  if (!(eodNum_(p.ersAmount) >= 0) || eodNum_(p.ersAmount) > 10000000) {
    errors.push('Invalid ERS amount.');
  }
  if (p.quantitiesHash !== eodQuantitiesHash_(p)) errors.push('Quantities hash mismatch.');
  return errors;
}

function eodValidateReversal_(p) {
  var errors = [];
  if (!p || p.v !== 1 || p.mode !== 'reversal') errors.push('Invalid payload.');
  if (!/^submit_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.submitId || '')) {
    errors.push('Invalid submitId.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey || '')) errors.push('Invalid dateKey.');
  if (!/^(?:[1-9]|[12]\d|3[01])$/.test(p.tab || '')) errors.push('Invalid tab.');
  return errors;
}

// ---- Sheet planning ---------------------------------------------------------------
// Sections as read from the daily tab. Row numbers are fixed by the
// template protection ranges; item rows are found by name, never assumed.
var EOD_SECTIONS = {
  products: { range: 'A3:B20', firstRow: 3, qtyCol: 'B' },
  services: { range: 'A25:B34', firstRow: 25, qtyCol: 'B' },
  handsets: { range: 'A39:C53', firstRow: 39, qtyCol: 'B', priceCol: 'C' }
};

function eodFindRow_(values, firstRow, name) {
  var key = eodNameKey_(name);
  for (var i = 0; i < values.length; i++) {
    if (eodNameKey_(values[i][0]) === key && key) return firstRow + i;
  }
  return 0;
}
function eodEmptyRow_(values, firstRow) {
  for (var i = 0; i < values.length; i++) {
    if (!eodClean_(values[i][0])) return firstRow + i;
  }
  return 0;
}
function eodCellValue_(values, firstRow, row, colIndex) {
  var r = values[row - firstRow];
  return r ? r[colIndex] : '';
}

// Plan every write before touching the sheet. Returns
// { writes: [{cell, value, prior}], cells: [proof cells in payload order
// with row resolved], errors: [] }. A missing service row with qty > 0
// is an error (name column is protected); missing product/handset rows
// are added into the first empty row of their section.
function eodPlanWrites_(payload, sheet) {
  var errors = [];
  var writes = [];
  var cells = [];
  var sectionValues = {};
  Object.keys(EOD_SECTIONS).forEach(function (section) {
    sectionValues[section] = sheet.getValues(EOD_SECTIONS[section].range);
  });
  var expenseValues = sheet.getValues('A57:D63');
  var ersPrior = sheet.getValue('C24');

  function planSection(section, items) {
    var def = EOD_SECTIONS[section];
    var values = sectionValues[section];
    var usedRows = {};
    items.forEach(function (item) {
      var row = eodFindRow_(values, def.firstRow, item.name);
      if (!row && item.qty === 0) {
        cells.push({ section: section, name: item.name, cell: '', value: 0, skipped: true });
        return;
      }
      if (!row) {
        if (section === 'services') {
          errors.push('Service row not found in Sheet tab ' + payload.tab
            + ': ' + item.name + '. Add the row in the Sheet first.');
          return;
        }
        row = eodEmptyRow_(values, def.firstRow);
        if (!row || usedRows[row]) {
          errors.push('No empty ' + section + ' row in Sheet tab ' + payload.tab
            + ' for ' + item.name + '.');
          return;
        }
        writes.push({
          cell: 'A' + row, value: item.name,
          prior: eodCellValue_(values, def.firstRow, row, 0)
        });
        values[row - def.firstRow][0] = item.name;
      }
      usedRows[row] = true;
      writes.push({
        cell: def.qtyCol + row, value: item.qty,
        prior: eodCellValue_(values, def.firstRow, row, 1)
      });
      var proof = {
        section: section, name: item.name,
        cell: def.qtyCol + row, value: item.qty
      };
      if (section === 'handsets') {
        writes.push({
          cell: def.priceCol + row, value: eodRound2_(item.price),
          prior: eodCellValue_(values, def.firstRow, row, 2)
        });
        proof.price = eodRound2_(item.price);
      }
      cells.push(proof);
    });
  }
  planSection('products', payload.products || []);
  planSection('services', payload.services || []);
  planSection('handsets', payload.handsets || []);

  writes.push({ cell: 'C24', value: eodRound2_(payload.ersAmount), prior: ersPrior });

  // Expenses replace A57:A63 + D57:D63 (B/C left untouched).
  for (var i = 0; i < 7; i++) {
    var rowNum = 57 + i;
    var expense = (payload.expenses || [])[i];
    writes.push({
      cell: 'A' + rowNum,
      value: expense ? eodSafeText_(expense.description) : '',
      prior: expenseValues[i] ? expenseValues[i][0] : ''
    });
    writes.push({
      cell: 'D' + rowNum,
      value: expense ? eodRound2_(expense.amount) : '',
      prior: expenseValues[i] ? expenseValues[i][3] : ''
    });
  }
  writes.forEach(function (w) {
    if (!eodEditableCell_(w.cell)) errors.push('Refusing to write cell ' + w.cell + '.');
  });
  return { writes: writes, cells: cells, errors: errors };
}

// Read the daily tab back and shape the proof the app verifies.
function eodReadBack_(payload, sheet) {
  var cells = [];
  var readData = {
    dateKey: payload.dateKey, tab: payload.tab,
    products: [], services: [], handsets: [], expenses: [],
    ersAmount: eodRound2_(sheet.getValue('C24'))
  };
  function readSection(section, items, target) {
    var def = EOD_SECTIONS[section];
    var values = sheet.getValues(def.range);
    items.forEach(function (item) {
      var row = eodFindRow_(values, def.firstRow, item.name);
      if (!row) {
        cells.push({ section: section, name: item.name, cell: '', value: 0, skipped: true });
        target.push(section === 'handsets'
          ? { name: item.name, qty: 0, price: 0 }
          : { name: item.name, qty: 0 });
        return;
      }
      var qty = eodNum_(eodCellValue_(values, def.firstRow, row, 1));
      var proof = { section: section, name: item.name, cell: def.qtyCol + row, value: qty };
      if (section === 'handsets') {
        proof.price = eodRound2_(eodCellValue_(values, def.firstRow, row, 2));
        target.push({ name: item.name, qty: qty, price: proof.price });
      } else {
        target.push({ name: item.name, qty: qty });
      }
      cells.push(proof);
    });
  }
  readSection('products', payload.products || [], readData.products);
  readSection('services', payload.services || [], readData.services);
  readSection('handsets', payload.handsets || [], readData.handsets);
  var expenseValues = sheet.getValues('A57:D63');
  expenseValues.forEach(function (row) {
    var description = eodUnsafeText_(row[0]);
    var amount = eodRound2_(row[3]);
    if (description && amount !== 0) {
      readData.expenses.push({ description: description, amount: amount });
    }
  });
  return {
    cells: cells,
    ersAmount: readData.ersAmount,
    expenses: readData.expenses,
    quantitiesHash: eodQuantitiesHash_(readData)
  };
}

// ---- EOD Log -----------------------------------------------------------------------

function eodLogRows_(logSheet) {
  if (!logSheet) return [];
  var values = logSheet.getAllValues();
  return values.slice(1).filter(function (row) { return eodClean_(row[2]); });
}
function eodFindLog_(rows, mode, submitId, result) {
  for (var i = rows.length - 1; i >= 0; i--) {
    if (rows[i][1] === mode && rows[i][2] === submitId
        && (!result || rows[i][8] === result)) return rows[i];
  }
  return null;
}

// ---- Execute (pure; env adapter injected) -------------------------------------------

function eodExecute_(payload, env) {
  if (!env || !env.secret) return { ok: false, error: 'Endpoint secret is not set.' };
  if (!payload || payload.secret !== env.secret) {
    return { ok: false, error: 'Unauthorized.' };
  }
  if (payload.mode === 'submit') return eodSubmit_(payload, env);
  if (payload.mode === 'reversal') return eodReversal_(payload, env);
  return { ok: false, error: 'Unknown mode.' };
}

function eodMonthCheck_(payload, sheet) {
  // G70 holds the day DATE formula in the template. When it evaluates
  // to a Date, refuse to write a day into the wrong month's workbook.
  var g70 = sheet.getValue('G70');
  if (g70 && typeof g70.getTime === 'function' && !isNaN(g70.getTime())) {
    var parts = payload.dateKey.split('-');
    if (g70.getFullYear() !== Number(parts[0]) || g70.getMonth() + 1 !== Number(parts[1])) {
      return 'Wrong month workbook for ' + payload.dateKey + '. Open the correct month Sheet.';
    }
  }
  return '';
}

function eodSubmit_(payload, env) {
  var errors = eodValidateSubmit_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  var sheet = env.getDaySheet(payload.tab);
  if (!sheet) return { ok: false, error: 'Sheet tab "' + payload.tab + '" not found.' };
  var monthError = eodMonthCheck_(payload, sheet);
  if (monthError) return { ok: false, error: monthError };

  var logSheet = env.getLogSheet(true);
  var rows = eodLogRows_(logSheet);
  var existing = eodFindLog_(rows, 'submit', payload.submitId, 'written');
  if (existing) {
    if (existing[5] !== payload.quantitiesHash) {
      return { ok: false, error: 'Submit ID already used with different quantities.' };
    }
    // Idempotent retry: no rewrite, return current read-back proof.
    var dupProof = eodReadBack_(payload, sheet);
    return {
      ok: true, duplicate: true, submitId: payload.submitId, tab: payload.tab,
      cells: dupProof.cells, ersAmount: dupProof.ersAmount,
      expenses: dupProof.expenses, quantitiesHash: dupProof.quantitiesHash,
      backup: ''
    };
  }

  var plan = eodPlanWrites_(payload, sheet);
  if (plan.errors.length) return { ok: false, error: plan.errors[0] };
  var priorJson = JSON.stringify(plan.writes.map(function (w) {
    return { cell: w.cell, value: w.prior === undefined ? '' : w.prior };
  }));
  if (priorJson.length > 45000) {
    return { ok: false, error: 'Pre-submit record too large. Nothing was written.' };
  }

  // Workbook backup copy before the first write ever (tracked in
  // Script Properties by the adapter). Failure aborts before writing.
  var backup = '';
  try {
    backup = env.backupOnce(payload) || '';
  } catch (err) {
    return { ok: false, error: 'Workbook backup failed. Nothing was written.' };
  }

  plan.writes.forEach(function (w) { sheet.setValue(w.cell, w.value); });

  logSheet.appendRow([
    env.nowIso(), 'submit', payload.submitId, payload.date, payload.tab,
    payload.quantitiesHash, eodClean_(payload.by).slice(0, 80),
    priorJson, 'written', backup ? 'Backup: ' + backup : ''
  ]);

  var proof = eodReadBack_(payload, sheet);
  return {
    ok: true, duplicate: false, submitId: payload.submitId, tab: payload.tab,
    cells: proof.cells, ersAmount: proof.ersAmount, expenses: proof.expenses,
    quantitiesHash: proof.quantitiesHash, backup: backup
  };
}

function eodReversal_(payload, env) {
  var errors = eodValidateReversal_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  var logSheet = env.getLogSheet(false);
  var rows = eodLogRows_(logSheet);
  var already = eodFindLog_(rows, 'reversal', payload.submitId, 'reversed');
  if (already) {
    return {
      ok: true, duplicate: true, submitId: payload.submitId, tab: payload.tab,
      restored: 0, cells: []
    };
  }
  var submitted = eodFindLog_(rows, 'submit', payload.submitId, 'written');
  if (!submitted) {
    if (payload.expectWritten) {
      return {
        ok: false,
        error: 'Submit record not found in EOD Log. Day stays locked; check the workbook.'
      };
    }
    // Pending submit that never reached the Sheet: nothing to restore.
    return {
      ok: true, notFound: true, submitId: payload.submitId, tab: payload.tab,
      restored: 0, cells: []
    };
  }
  var sheet = env.getDaySheet(payload.tab);
  if (!sheet) return { ok: false, error: 'Sheet tab "' + payload.tab + '" not found.' };
  var prior;
  try {
    prior = JSON.parse(submitted[7] || '[]');
  } catch (err) {
    return { ok: false, error: 'Pre-submit record in EOD Log is unreadable. Nothing was changed.' };
  }
  if (!Array.isArray(prior)) {
    return { ok: false, error: 'Pre-submit record in EOD Log is invalid. Nothing was changed.' };
  }
  for (var i = 0; i < prior.length; i++) {
    if (!eodEditableCell_(prior[i].cell)) {
      return { ok: false, error: 'Refusing to restore cell ' + prior[i].cell + '.' };
    }
  }
  var beforeReversal = prior.map(function (entry) {
    return { cell: entry.cell, value: sheet.getValue(entry.cell) };
  });
  prior.forEach(function (entry) {
    sheet.setValue(entry.cell, entry.value === undefined ? '' : entry.value);
  });
  var cells = prior.map(function (entry) {
    return {
      section: 'reversal', name: entry.cell, cell: entry.cell,
      value: eodNum_(sheet.getValue(entry.cell))
    };
  });
  logSheet.appendRow([
    env.nowIso(), 'reversal', payload.submitId, payload.date || '', payload.tab,
    submitted[5] || '', eodClean_(payload.by).slice(0, 80),
    JSON.stringify(beforeReversal), 'reversed',
    eodClean_(payload.reason).slice(0, 120)
  ]);
  return {
    ok: true, duplicate: false, submitId: payload.submitId, tab: payload.tab,
    restored: prior.length, cells: cells
  };
}

// ---- Google Apps Script adapter -------------------------------------------------------

function eodGasSheet_(sheet) {
  return {
    getValues: function (a1) { return sheet.getRange(a1).getValues(); },
    getValue: function (a1) { return sheet.getRange(a1).getValue(); },
    setValue: function (a1, value) { sheet.getRange(a1).setValue(value); },
    getAllValues: function () { return sheet.getDataRange().getValues(); },
    appendRow: function (row) { sheet.appendRow(row); }
  };
}

function eodGasEnv_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var props = PropertiesService.getScriptProperties();
  return {
    secret: props.getProperty('EOD_SHARED_SECRET') || '',
    nowIso: function () { return new Date().toISOString(); },
    getDaySheet: function (tab) {
      var sheet = ss.getSheetByName(String(tab));
      return sheet ? eodGasSheet_(sheet) : null;
    },
    getLogSheet: function (create) {
      var sheet = ss.getSheetByName(EOD_LOG_SHEET);
      if (!sheet && create) {
        sheet = ss.insertSheet(EOD_LOG_SHEET);
        sheet.appendRow(EOD_LOG_HEADER);
        sheet.setFrozenRows(1);
      }
      return sheet ? eodGasSheet_(sheet) : null;
    },
    backupOnce: function (payload) {
      if (props.getProperty('EOD_BACKUP_FILE_ID')) return '';
      var name = ss.getName() + ' — backup before EOD ' + payload.dateKey;
      var copy = DriveApp.getFileById(ss.getId()).makeCopy(name);
      props.setProperty('EOD_BACKUP_FILE_ID', copy.getId());
      return name;
    }
  };
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var result;
  try {
    lock.waitLock(30000);
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    result = eodExecute_(payload, eodGasEnv_());
  } catch (err) {
    result = { ok: false, error: 'Endpoint error. Nothing was confirmed.' };
  } finally {
    try { lock.releaseLock(); } catch (ignored) { /* lock already released */ }
  }
  return ContentService
    .createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}
