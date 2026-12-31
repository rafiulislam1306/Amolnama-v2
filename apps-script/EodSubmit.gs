/**
 * EodSubmit.gs v2 — Amolnama Day Close Final Submit + Stock In endpoint.
 *
 * Add this file to the bound Apps Script project (MonthlyTemplateAndCalc),
 * set Script Property EOD_SHARED_SECRET, deploy as Web App:
 *   Execute as: Me · Who has access: Anyone
 * Every request must carry the shared secret.
 *
 * v2 (Perfect Sheet design, locked 2026-12-31):
 * - Auto formula repair on ALL sheets before any write: daily tabs 1-31
 *   are checked cell-by-cell against the Template pattern
 *   (Master_Template or Template); blank/wrong formulas are restored
 *   and logged in "EOD Log" (mode "repair"). Non-daily sheets get a
 *   safe blank-hole repair (blank cell between two same-pattern
 *   formulas). Editable input cells are never touched by repair.
 * - Item registry: if an "Items" tab exists, every sold item resolves
 *   through it (Code · Sheet Name · App Name · Category · ...).
 *   App "Itemized Bill" -> sheet "Itemized Bill (230/Month)".
 *   No registry row + qty > 0 = submit blocked, nothing written.
 *   Without an Items tab, v1 name lookup + aliases still work.
 * - Devices (handset/router/modem/Alo): model + qty + agent selling
 *   price rows in A39:C53. Legacy "handsets" payload still accepted.
 * - Cash Handover / MFS Handover: written to labelled rows
 *   (A64/D64 Cash, A65/D65 MFS, or the existing labelled row).
 *   Handover rows are NEVER wiped by an expense write.
 * - Stock In endpoint (mode "stockIn", Admin/Manager/Owner only):
 *   appends Stock In rows, ERS lifting commission 2.75% auto in
 *   column H, idempotent by stockInId, read-back proof, reversal
 *   (mode "stockInReversal") blanks the appended rows.
 * - Kept from v1: secret check, validation before any write,
 *   quantities-hash check, workbook backup before first write,
 *   pre-submit cell record + append-only "EOD Log", idempotent
 *   submitId, read-back proof, reversal restores prior cells.
 *
 * Pure logic takes an `env` adapter; unit-tested in Node with mocks
 * (tests/perfect-scripts.test.mjs, tests/eod-submit.test.mjs).
 * Only doPost and eodGasEnv_ touch Google services.
 */

var EOD_LOG_SHEET = 'EOD Log';
var EOD_LOG_HEADER = ['At', 'Mode', 'SubmitId', 'Date', 'Tab', 'Hash', 'By',
  'PriorCells', 'Result', 'Note'];
var EOD_ERS_COMMISSION_RATE = 0.0275;
var EOD_HANDOVER_ROWS = { cash: 64, mfs: 65 };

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

// Normalize handovers from {cash, mfs} or [{type, amount}] to
// {cash: number|null, mfs: number|null}; null = not provided (never wipe).
function eodNormalizeHandovers_(handovers) {
  var out = { cash: null, mfs: null };
  if (!handovers) return out;
  if (Array.isArray(handovers)) {
    handovers.forEach(function (h) {
      var type = eodClean_(h && h.type).toLowerCase();
      if (type === 'cash' || type === 'mfs') out[type] = eodRound2_(h.amount);
    });
    return out;
  }
  if (handovers.cash !== undefined && handovers.cash !== null) {
    out.cash = eodRound2_(handovers.cash);
  }
  if (handovers.mfs !== undefined && handovers.mfs !== null) {
    out.mfs = eodRound2_(handovers.mfs);
  }
  return out;
}
function eodDeviceModel_(d) {
  return eodClean_((d && (d.model || d.name)) || '');
}
function eodDevicePrice_(d) {
  if (!d) return 0;
  return eodRound2_(d.sellingPrice !== undefined ? d.sellingPrice : d.price);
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
  // v2 lines only when present, so v1 hashes stay valid.
  (data.devices || []).forEach(function (d) {
    lines.push('d|' + eodDeviceModel_(d) + '|' + eodFmtNum_(d.qty)
      + '|' + eodFmtNum_(eodDevicePrice_(d)));
  });
  var handovers = eodNormalizeHandovers_(data.handovers);
  if (handovers.cash !== null) lines.push('ho|cash|' + eodFmtNum_(handovers.cash));
  if (handovers.mfs !== null) lines.push('ho|mfs|' + eodFmtNum_(handovers.mfs));
  (data.expenses || []).forEach(function (e) {
    lines.push('e|' + e.description + '|' + eodFmtNum_(e.amount));
  });
  return lines.join('\n');
}
function eodQuantitiesHash_(data) {
  return eodHash_(eodCanonicalLines_(data));
}

// Item-name lookup key: punctuation/case-insensitive, known aliases folded.
function eodNameKey_(name) {
  var key = eodClean_(name).toLowerCase().replace(/[^a-z0-9]+/g, '');
  var aliases = {
    ownership: 'ownershiptransfer',
    regularkit: 'normalkit',
    focregular: 'focnormal',
    focgovtregular: 'focgovt',
    focgovtesim: 'focgovt',
    itemizedbill230month: 'itemizedbill',
    mysim: 'mysim'
  };
  return aliases[key] || key;
}
// Built-in app-name -> sheet-name mapping when no Items registry exists.
var EOD_SHEET_NAME_FALLBACK = {
  itemizedbill: 'Itemized Bill (230/Month)'
};

function eodSafeText_(value) {
  var text = eodClean_(value).slice(0, 80);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}
function eodUnsafeText_(value) {
  var text = eodClean_(value);
  return /^'[=+\-@]/.test(text) ? text.slice(1) : text;
}

// Only these cells may ever be written or restored by submit/reversal.
// Formula repair is separate and never touches these input cells.
function eodEditableCell_(cell) {
  return /^[AB]([3-9]|1\d|20)$/.test(cell)          // A3:B20 products
    || cell === 'C24'                                 // ERS amount
    || /^B(2[5-9]|3[0-4])$/.test(cell)                // B25:B34 services
    || cell === 'G35'                                 // editable, never written
    || /^[ABC](39|4\d|5[0-3])$/.test(cell)            // A39:C53 devices
    || /^[ABCD](5[7-9]|6[0-6])$/.test(cell);          // A57:D66 expenses+handover
}
function eodIsHandoverLabel_(text) {
  var key = eodNameKey_(text);
  return key === 'cashhandover' || key === 'mfshandover'
    || key === 'closing' || key === 'managerdrop' || key === 'mfs'
    || key === 'cashout' || key === 'handover';
}
function eodHandoverTypeOfLabel_(text) {
  var key = eodNameKey_(text);
  if (key === 'mfshandover' || key === 'mfs') return 'mfs';
  if (eodIsHandoverLabel_(text)) return 'cash';
  return '';
}

// ---- Item registry (Items tab) --------------------------------------------------
// Columns: A Code · B Sheet Name · C App Name · D Category ·
// E Lifting source · F Fixed selling price · G Commission rule · H Active
function eodLoadRegistry_(env) {
  if (!env || typeof env.getSheet !== 'function') return null;
  var sheet = env.getSheet('Items');
  if (!sheet || typeof sheet.getAllValues !== 'function') return null;
  var values = sheet.getAllValues();
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var code = eodClean_(values[i][0]);
    var sheetName = eodClean_(values[i][1]);
    var appName = eodClean_(values[i][2]);
    if (!code && !sheetName && !appName) continue;
    var active = eodClean_(values[i][7]).toLowerCase();
    rows.push({
      code: code, sheetName: sheetName || appName, appName: appName || sheetName,
      category: eodClean_(values[i][3]),
      fixedPrice: eodNum_(values[i][5]),
      active: !(active === 'no' || active === 'false' || active === '0'
        || active === 'inactive')
    });
  }
  return rows.length ? rows : null;
}
// Resolve one payload item to {code, sheetName, category} or null.
// Match order: exact code, app name, sheet name (all name-key folded).
function eodResolveItem_(registry, item) {
  var name = eodDeviceModel_(item) || eodClean_(item && item.name);
  if (!registry) {
    var fallback = EOD_SHEET_NAME_FALLBACK[eodNameKey_(name)];
    return {
      code: eodClean_(item && item.code), sheetName: fallback || name,
      appName: name, category: '', fromRegistry: false
    };
  }
  var code = eodClean_(item && item.code);
  var i;
  if (code) {
    for (i = 0; i < registry.length; i++) {
      if (registry[i].active && registry[i].code.toLowerCase() === code.toLowerCase()) {
        return eodRegistryHit_(registry[i]);
      }
    }
    return null; // code given but unknown/inactive: block, never guess
  }
  var key = eodNameKey_(name);
  for (i = 0; i < registry.length; i++) {
    if (registry[i].active && eodNameKey_(registry[i].appName) === key) {
      return eodRegistryHit_(registry[i]);
    }
  }
  for (i = 0; i < registry.length; i++) {
    if (registry[i].active && eodNameKey_(registry[i].sheetName) === key) {
      return eodRegistryHit_(registry[i]);
    }
  }
  return null;
}
function eodRegistryHit_(row) {
  return {
    code: row.code, sheetName: row.sheetName, appName: row.appName,
    category: row.category, fixedPrice: row.fixedPrice, fromRegistry: true
  };
}

// ---- Payload validation ---------------------------------------------------------

function eodCheckDate_(p, errors) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey || '')) errors.push('Invalid dateKey.');
  var m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(p.date || '');
  if (!m) errors.push('Invalid date.');
  else {
    if (p.dateKey !== m[3] + '-' + m[2] + '-' + m[1]) errors.push('Date mismatch.');
    var d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    if (d.getDate() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1) {
      errors.push('Invalid calendar date.');
    }
  }
  return m;
}

function eodValidateSubmit_(p) {
  var errors = [];
  if (!p || (p.v !== 1 && p.v !== 2) || p.mode !== 'submit') errors.push('Invalid payload.');
  var m = eodCheckDate_(p || {}, errors);
  if (m && p.tab !== String(Number(m[1]))) errors.push('Tab does not match date.');
  if (!/^submit_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.submitId || '')
      || String(p.submitId).indexOf('submit_' + p.dateKey + '_') !== 0) {
    errors.push('Invalid submitId.');
  }
  if ((p.products || []).length > 18) errors.push('Too many product rows.');
  if ((p.services || []).length > 10) errors.push('Too many service rows.');
  if ((p.handsets || []).length + (p.devices || []).length > 15) {
    errors.push('Too many device rows.');
  }
  if ((p.expenses || []).length > 7) errors.push('Too many expense rows.');
  function checkItems(list, isDevice) {
    (list || []).forEach(function (item) {
      var name = isDevice ? eodDeviceModel_(item) : eodClean_(item && item.name);
      if (!name || name.length > 80 || /^[=]/.test(name)) errors.push('Invalid item name.');
      if (item && item.code !== undefined
          && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(eodClean_(item.code))) {
        errors.push('Invalid item code for ' + (name || 'item') + '.');
      }
      if (!Number.isInteger(item.qty) || item.qty < 0 || item.qty > 100000) {
        errors.push('Invalid quantity for ' + (name || 'item') + '.');
      }
    });
  }
  checkItems(p.products); checkItems(p.services);
  checkItems(p.handsets, true); checkItems(p.devices, true);
  (p.handsets || []).forEach(function (h) {
    if (!(eodNum_(h.price) >= 0) || eodNum_(h.price) > 10000000) {
      errors.push('Invalid price for ' + eodClean_(h.name) + '.');
    }
  });
  (p.devices || []).forEach(function (d) {
    var price = eodDevicePrice_(d);
    if (!(price >= 0) || price > 10000000 || (d.qty > 0 && price <= 0)) {
      errors.push('Selling price required for ' + eodDeviceModel_(d) + '.');
    }
  });
  (p.expenses || []).forEach(function (e) {
    if (!eodClean_(e.description) || !(eodNum_(e.amount) > 0)
        || eodNum_(e.amount) > 10000000) errors.push('Invalid expense row.');
    if (eodIsHandoverLabel_(e && e.description)) {
      errors.push('Handover is not an expense. Send it as handovers.');
    }
  });
  var handovers = eodNormalizeHandovers_(p.handovers);
  ['cash', 'mfs'].forEach(function (type) {
    if (handovers[type] !== null
        && (!(handovers[type] >= 0) || handovers[type] > 10000000)) {
      errors.push('Invalid ' + type + ' handover amount.');
    }
  });
  if (!(eodNum_(p.ersAmount) >= 0) || eodNum_(p.ersAmount) > 10000000) {
    errors.push('Invalid ERS amount.');
  }
  if (p.quantitiesHash !== eodQuantitiesHash_(p)) errors.push('Quantities hash mismatch.');
  return errors;
}

function eodValidateReversal_(p) {
  var errors = [];
  if (!p || (p.v !== 1 && p.v !== 2) || p.mode !== 'reversal') errors.push('Invalid payload.');
  if (!/^submit_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.submitId || '')) {
    errors.push('Invalid submitId.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey || '')) errors.push('Invalid dateKey.');
  if (!/^(?:[1-9]|[12]\d|3[01])$/.test(p.tab || '')) errors.push('Invalid tab.');
  return errors;
}

var EOD_STOCK_ROLES = { admin: 1, manager: 1, owner: 1, center_manager: 1 };
function eodStockCanonical_(p) {
  var lines = ['stock|' + p.dateKey];
  (p.items || []).forEach(function (item) {
    lines.push('si|' + (eodClean_(item.code) || eodClean_(item.name)) + '|'
      + eodFmtNum_(item.qty) + '|' + eodFmtNum_(eodStockUnitPrice_(item)) + '|'
      + eodClean_(item.invoice));
  });
  return lines.join('\n');
}
function eodStockUnitPrice_(item) {
  if (!item) return 0;
  return eodRound2_(item.unitPrice !== undefined ? item.unitPrice
    : (item.liftingPrice !== undefined ? item.liftingPrice : item.price));
}
function eodValidateStockIn_(p) {
  var errors = [];
  if (!p || (p.v !== 1 && p.v !== 2) || p.mode !== 'stockIn') errors.push('Invalid payload.');
  eodCheckDate_(p || {}, errors);
  if (!/^stock_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.stockInId || '')
      || String(p.stockInId).indexOf('stock_' + p.dateKey + '_') !== 0) {
    errors.push('Invalid stockInId.');
  }
  if (!EOD_STOCK_ROLES[eodClean_(p.role).toLowerCase()]) {
    errors.push('Stock In is Admin, Manager or Owner only.');
  }
  if (!Array.isArray(p.items) || !p.items.length || p.items.length > 50) {
    errors.push('Stock In needs 1 to 50 item rows.');
  }
  (p.items || []).forEach(function (item) {
    var name = eodClean_(item && item.name);
    if (!name && !eodClean_(item && item.code)) errors.push('Invalid stock item.');
    if (!(eodNum_(item.qty) > 0) || eodNum_(item.qty) > 1000000) {
      errors.push('Invalid stock quantity for ' + (name || 'item') + '.');
    }
    if (!(eodStockUnitPrice_(item) > 0) || eodStockUnitPrice_(item) > 10000000) {
      errors.push('Lifting price required for ' + (name || 'item') + '.');
    }
  });
  if (p.hash !== undefined && p.hash !== eodHash_(eodStockCanonical_(p))) {
    errors.push('Stock In hash mismatch.');
  }
  return errors;
}

// ---- Sheet planning ---------------------------------------------------------------
var EOD_SECTIONS = {
  products: { range: 'A3:B20', firstRow: 3, qtyCol: 'B' },
  services: { range: 'A25:B34', firstRow: 25, qtyCol: 'B' },
  handsets: { range: 'A39:C53', firstRow: 39, qtyCol: 'B', priceCol: 'C' },
  devices: { range: 'A39:C53', firstRow: 39, qtyCol: 'B', priceCol: 'C' }
};

function eodFindRow_(values, firstRow, name) {
  var key = eodNameKey_(name);
  for (var i = 0; i < values.length; i++) {
    if (key && eodNameKey_(values[i][0]) === key) return firstRow + i;
  }
  return 0;
}
function eodEmptyRow_(values, firstRow, usedRows) {
  for (var i = 0; i < values.length; i++) {
    var row = firstRow + i;
    if (!eodClean_(values[i][0]) && !(usedRows && usedRows[row])) return row;
  }
  return 0;
}
function eodCellValue_(values, firstRow, row, colIndex) {
  var r = values[row - firstRow];
  return r ? r[colIndex] : '';
}

// Resolve every payload item through the registry before planning.
// Returns {resolved: {products:[...],...}, errors:[]}; each resolved
// entry keeps the payload item plus sheetName/code for row lookup.
function eodResolvePayload_(payload, registry) {
  var errors = [];
  var resolved = { products: [], services: [], handsets: [], devices: [] };
  function resolveList(section, list) {
    (list || []).forEach(function (item) {
      var hit = eodResolveItem_(registry, item);
      var label = eodDeviceModel_(item) || eodClean_(item && item.name);
      if (!hit) {
        if (item.qty > 0) {
          errors.push('Item not in Items registry: ' + label
            + '. Add it to Items first. Nothing was written.');
        }
        resolved[section].push({ item: item, sheetName: label, code: '', missing: true });
        return;
      }
      resolved[section].push({
        item: item, sheetName: hit.sheetName, code: hit.code,
        category: hit.category
      });
    });
  }
  resolveList('products', payload.products);
  resolveList('services', payload.services);
  resolveList('handsets', payload.handsets);
  resolveList('devices', payload.devices);
  return { resolved: resolved, errors: errors };
}

// Plan every write before touching the sheet. Handover rows already in
// the sheet are preserved; expenses fill only non-handover rows.
function eodPlanWrites_(payload, sheet, resolved) {
  var errors = [];
  var writes = [];
  var cells = [];
  if (!resolved) {
    resolved = eodResolvePayload_(payload, null).resolved;
  }
  var sectionValues = {};
  ['products', 'services', 'handsets'].forEach(function (section) {
    sectionValues[section] = sheet.getValues(EOD_SECTIONS[section].range);
  });
  var expenseValues = sheet.getValues('A57:D66');
  var ersPrior = sheet.getValue('C24');
  var deviceUsedRows = {};

  function planSection(section, entries) {
    var def = EOD_SECTIONS[section];
    var values = sectionValues[section === 'devices' ? 'handsets' : section];
    var usedRows = section === 'devices' || section === 'handsets'
      ? deviceUsedRows : {};
    entries.forEach(function (entry) {
      var item = entry.item;
      var isDevice = section === 'devices' || section === 'handsets';
      var label = isDevice ? eodDeviceModel_(item) : eodClean_(item.name);
      var row = entry.missing ? 0 : eodFindRow_(values, def.firstRow, entry.sheetName);
      if (row && usedRows[row] && isDevice) row = 0; // same model, new price: new row
      if (!row && item.qty === 0) {
        cells.push({
          section: section, name: label, code: entry.code, cell: '',
          value: 0, skipped: true
        });
        return;
      }
      if (!row) {
        if (section === 'services') {
          errors.push('Service row not found in Sheet tab ' + payload.tab
            + ': ' + entry.sheetName + '. Add the row in the Sheet first.');
          return;
        }
        row = eodEmptyRow_(values, def.firstRow, usedRows);
        if (!row) {
          errors.push('No empty ' + section + ' row in Sheet tab ' + payload.tab
            + ' for ' + label + '.');
          return;
        }
        writes.push({
          cell: 'A' + row, value: entry.sheetName,
          prior: eodCellValue_(values, def.firstRow, row, 0)
        });
        values[row - def.firstRow][0] = entry.sheetName;
      }
      usedRows[row] = true;
      writes.push({
        cell: def.qtyCol + row, value: item.qty,
        prior: eodCellValue_(values, def.firstRow, row, 1)
      });
      var proof = {
        section: section, name: label, code: entry.code,
        sheetName: entry.sheetName, cell: def.qtyCol + row, value: item.qty
      };
      if (isDevice) {
        var price = section === 'devices' ? eodDevicePrice_(item)
          : eodRound2_(item.price);
        writes.push({
          cell: def.priceCol + row, value: price,
          prior: eodCellValue_(values, def.firstRow, row, 2)
        });
        proof.price = price;
      }
      cells.push(proof);
    });
  }
  planSection('products', resolved.products);
  planSection('services', resolved.services);
  planSection('handsets', resolved.handsets);
  planSection('devices', resolved.devices);

  writes.push({ cell: 'C24', value: eodRound2_(payload.ersAmount), prior: ersPrior });

  // Expenses + handover, rows 57-66. Existing handover-labelled rows
  // are kept exactly as they are unless the payload sends that
  // handover type, in which case that row is updated in place.
  var handovers = eodNormalizeHandovers_(payload.handovers);
  var handoverRowFor = {};
  var preservedRows = {};
  for (var r = 57; r <= 66; r++) {
    var label = expenseValues[r - 57] ? expenseValues[r - 57][0] : '';
    var type = eodHandoverTypeOfLabel_(label);
    if (type && !handoverRowFor[type]) handoverRowFor[type] = r;
    if (type) preservedRows[r] = type;
  }
  ['cash', 'mfs'].forEach(function (type) {
    if (handovers[type] === null) return;
    var row = handoverRowFor[type] || EOD_HANDOVER_ROWS[type];
    handoverRowFor[type] = row;
    preservedRows[row] = type;
    writes.push({
      cell: 'A' + row,
      value: type === 'cash' ? 'Cash Handover' : 'MFS Handover',
      prior: expenseValues[row - 57] ? expenseValues[row - 57][0] : ''
    });
    writes.push({
      cell: 'D' + row, value: handovers[type],
      prior: expenseValues[row - 57] ? expenseValues[row - 57][3] : ''
    });
    cells.push({
      section: 'handovers', name: type, cell: 'D' + row, value: handovers[type]
    });
  });
  var expenseRows = [];
  for (var er = 57; er <= 63; er++) {
    if (!preservedRows[er]) expenseRows.push(er);
  }
  var expenses = payload.expenses || [];
  if (expenses.length > expenseRows.length) {
    errors.push('Not enough expense rows in Sheet tab ' + payload.tab
      + ' (handover rows are never wiped). Nothing was written.');
  }
  expenseRows.forEach(function (rowNum, i) {
    var expense = expenses[i];
    writes.push({
      cell: 'A' + rowNum,
      value: expense ? eodSafeText_(expense.description) : '',
      prior: expenseValues[rowNum - 57] ? expenseValues[rowNum - 57][0] : ''
    });
    writes.push({
      cell: 'D' + rowNum,
      value: expense ? eodRound2_(expense.amount) : '',
      prior: expenseValues[rowNum - 57] ? expenseValues[rowNum - 57][3] : ''
    });
  });
  writes.forEach(function (w) {
    if (!eodEditableCell_(w.cell)) errors.push('Refusing to write cell ' + w.cell + '.');
  });
  return { writes: writes, cells: cells, errors: errors };
}

// Read the daily tab back and shape the proof the app verifies.
function eodReadBack_(payload, sheet, resolved) {
  if (!resolved) resolved = eodResolvePayload_(payload, null).resolved;
  var cells = [];
  var readData = {
    dateKey: payload.dateKey, tab: payload.tab,
    products: [], services: [], handsets: [], devices: [], expenses: [],
    ersAmount: eodRound2_(sheet.getValue('C24'))
  };
  var handovers = eodNormalizeHandovers_(payload.handovers);
  if (handovers.cash !== null || handovers.mfs !== null) {
    readData.handovers = {};
  }
  function readSection(section, entries, target) {
    var def = EOD_SECTIONS[section];
    var values = sheet.getValues(def.range);
    var usedRows = {};
    entries.forEach(function (entry) {
      var item = entry.item;
      var isDevice = section === 'devices' || section === 'handsets';
      var label = isDevice ? eodDeviceModel_(item) : eodClean_(item.name);
      var row = 0;
      // Devices: match model + selling price so duplicate models at
      // different prices read back from their own rows.
      for (var i = 0; i < values.length; i++) {
        var candidate = def.firstRow + i;
        if (usedRows[candidate]) continue;
        if (eodNameKey_(values[i][0]) !== eodNameKey_(entry.sheetName)) continue;
        if (isDevice && item.qty > 0) {
          var wantPrice = section === 'devices' ? eodDevicePrice_(item)
            : eodRound2_(item.price);
          if (eodRound2_(values[i][2]) !== wantPrice
              && eodNum_(values[i][1]) !== item.qty) continue;
        }
        row = candidate;
        break;
      }
      if (!row) {
        cells.push({
          section: section, name: label, code: entry.code, cell: '',
          value: 0, skipped: true
        });
        target.push(isDevice
          ? (section === 'devices'
            ? { model: label, qty: 0, sellingPrice: 0 }
            : { name: label, qty: 0, price: 0 })
          : { name: label, qty: 0 });
        return;
      }
      usedRows[row] = true;
      var qty = eodNum_(eodCellValue_(values, def.firstRow, row, 1));
      var proof = {
        section: section, name: label, code: entry.code,
        sheetName: entry.sheetName, cell: def.qtyCol + row, value: qty
      };
      if (isDevice) {
        proof.price = eodRound2_(eodCellValue_(values, def.firstRow, row, 2));
        target.push(section === 'devices'
          ? { model: label, qty: qty, sellingPrice: proof.price }
          : { name: label, qty: qty, price: proof.price });
      } else {
        target.push({ name: label, qty: qty });
      }
      cells.push(proof);
    });
  }
  readSection('products', resolved.products, readData.products);
  readSection('services', resolved.services, readData.services);
  readSection('handsets', resolved.handsets, readData.handsets);
  readSection('devices', resolved.devices, readData.devices);
  var expenseValues = sheet.getValues('A57:D66');
  expenseValues.forEach(function (rowValues, i) {
    var description = eodUnsafeText_(rowValues[0]);
    var amount = eodRound2_(rowValues[3]);
    var type = eodHandoverTypeOfLabel_(description);
    if (type) {
      if (readData.handovers && handovers[type] !== null
          && readData.handovers[type] === undefined) {
        readData.handovers[type] = amount;
        cells.push({
          section: 'handovers', name: type, cell: 'D' + (57 + i), value: amount
        });
      }
      return; // handover is never an expense
    }
    if (57 + i <= 63 && description && amount !== 0) {
      readData.expenses.push({ description: description, amount: amount });
    }
  });
  if (readData.handovers) {
    ['cash', 'mfs'].forEach(function (type) {
      if (handovers[type] !== null && readData.handovers[type] === undefined) {
        readData.handovers[type] = 0;
      }
    });
  }
  return {
    cells: cells,
    ersAmount: readData.ersAmount,
    expenses: readData.expenses,
    handovers: readData.handovers || null,
    quantitiesHash: eodQuantitiesHash_(readData)
  };
}

// ---- Auto formula repair (all sheets, before any write) -------------------------

function eodColName_(n) {
  var out = '';
  while (n > 0) {
    var r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}
function eodNormalizeFormula_(formula) {
  return String(formula || '').replace(/\s+/g, '').toUpperCase();
}
// Template formula adapted for a daily tab: drop the template sheet's
// own name so references become same-sheet references.
function eodTemplateFormulaFor_(formula, templateName) {
  var out = String(formula || '');
  [templateName, 'Master_Template', 'Template'].forEach(function (name) {
    if (!name) return;
    out = out.split("'" + name + "'!").join('');
    out = out.split(name + '!').join('');
  });
  return out;
}
// Convert A1 refs to R1C1 offsets so same-pattern formulas compare equal
// across rows. Sheet-qualified and $-absolute parts stay literal.
function eodR1C1_(formula, row, col) {
  return String(formula || '').replace(
    /(^|[^A-Z0-9_'.!])(\$?)([A-Z]{1,3})(\$?)(\d+)/gi,
    function (match, pre, colAbs, colLetters, rowAbs, rowNum) {
      var refCol = 0;
      var letters = colLetters.toUpperCase();
      for (var i = 0; i < letters.length; i++) {
        refCol = refCol * 26 + letters.charCodeAt(i) - 64;
      }
      var cPart = colAbs ? 'C' + refCol : 'C[' + (refCol - col) + ']';
      var rPart = rowAbs ? 'R' + rowNum : 'R[' + (Number(rowNum) - row) + ']';
      return pre + rPart + cPart;
    });
}
// Shift relative row refs of a formula by delta rows (for hole repair).
function eodShiftFormulaRows_(formula, delta) {
  return String(formula || '').replace(
    /(^|[^A-Z0-9_'.!])(\$?[A-Z]{1,3})(\$?)(\d+)/gi,
    function (match, pre, colPart, rowAbs, rowNum) {
      if (rowAbs) return match;
      return pre + colPart + String(Number(rowNum) + delta);
    });
}

function eodSheetGrid_(sheet, maxRows) {
  if (!sheet || typeof sheet.getAllFormulas !== 'function'
      || typeof sheet.getAllValues !== 'function'
      || typeof sheet.setFormula !== 'function') return null;
  return {
    formulas: sheet.getAllFormulas(maxRows),
    values: sheet.getAllValues(maxRows)
  };
}

// Repair every sheet in the workbook. Daily tabs 1-31: full template
// pattern check. Other sheets: blank-hole repair only (blank cell
// between two same-pattern formulas in its column) — never guesses a
// different formula. Returns {repairs:[{sheet,cell,prior,formula}],
// checked:[names], skipped:[names]}. Throws only on adapter failure;
// callers abort before writing data if repair throws.
function eodRepairFormulas_(env) {
  var result = { repairs: [], checked: [], skipped: [] };
  if (!env || typeof env.getAllSheets !== 'function'
      || typeof env.getSheet !== 'function') return result;
  var templateName = '';
  var templateSheet = null;
  ['Master_Template', 'Template'].forEach(function (name) {
    if (!templateSheet) {
      var candidate = env.getSheet(name);
      if (candidate) { templateSheet = candidate; templateName = name; }
    }
  });
  var templateGrid = templateSheet ? eodSheetGrid_(templateSheet, 120) : null;
  var maxRepairs = 5000;

  env.getAllSheets().forEach(function (entry) {
    var name = String(entry.name);
    var sheet = entry.sheet;
    if (name === templateName || name === EOD_LOG_SHEET || name === 'Items') {
      result.skipped.push(name);
      return;
    }
    var isDaily = /^(?:[1-9]|[12]\d|3[01])$/.test(name);
    var grid = eodSheetGrid_(sheet, isDaily ? 120 : 1200);
    if (!grid) { result.skipped.push(name); return; }
    result.checked.push(name);

    if (isDaily && templateGrid) {
      var tFormulas = templateGrid.formulas;
      for (var r = 0; r < tFormulas.length; r++) {
        for (var c = 0; c < (tFormulas[r] || []).length; c++) {
          var expected = tFormulas[r][c];
          if (!expected || String(expected).charAt(0) !== '=') continue;
          var cell = eodColName_(c + 1) + (r + 1);
          if (eodEditableCell_(cell)) continue; // input cells: never repair
          if (cell === 'G70') continue; // ERS chain / date differs per day
          var wanted = eodTemplateFormulaFor_(expected, templateName);
          var actual = (grid.formulas[r] || [])[c] || '';
          if (eodNormalizeFormula_(actual) === eodNormalizeFormula_(wanted)) {
            continue;
          }
          if (result.repairs.length >= maxRepairs) return;
          var prior = actual || ((grid.values[r] || [])[c]);
          sheet.setFormula(cell, wanted);
          result.repairs.push({
            sheet: name, cell: cell,
            prior: prior === undefined ? '' : prior, formula: wanted
          });
        }
      }
      return;
    }

    // Non-daily (or no template): blank-hole repair by column pattern.
    var formulas = grid.formulas;
    var values = grid.values;
    var rowCount = Math.max(formulas.length, values.length);
    for (var col = 0; col < 30; col++) {
      for (var row = 1; row < rowCount - 1; row++) {
        var here = (formulas[row] || [])[col] || '';
        var hereValue = (values[row] || [])[col];
        if (here || (hereValue !== '' && hereValue !== null
            && hereValue !== undefined)) continue;
        var above = (formulas[row - 1] || [])[col] || '';
        var below = (formulas[row + 1] || [])[col] || '';
        if (!above || !below) continue;
        if (eodR1C1_(above, row, col + 1) !== eodR1C1_(below, row + 2, col + 1)) {
          continue;
        }
        if (result.repairs.length >= maxRepairs) return;
        var holeCell = eodColName_(col + 1) + (row + 1);
        var restored = eodShiftFormulaRows_(above, 1);
        sheet.setFormula(holeCell, restored);
        result.repairs.push({
          sheet: name, cell: holeCell, prior: '', formula: restored
        });
        if (!formulas[row]) formulas[row] = [];
        formulas[row][col] = restored;
      }
    }
  });
  return result;
}

function eodLogRepair_(logSheet, env, id, date, tab, by, repair) {
  if (!repair || !repair.repairs.length) return;
  var detail = JSON.stringify(repair.repairs.slice(0, 200));
  if (detail.length > 45000) detail = detail.slice(0, 45000);
  logSheet.appendRow([
    env.nowIso(), 'repair', id, date || '', tab || '', '',
    eodClean_(by).slice(0, 80), detail, 'repaired',
    repair.repairs.length + ' formula(s) restored on '
      + repair.checked.length + ' sheet(s) checked'
  ]);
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
  if (payload.mode === 'stockIn') return eodStockIn_(payload, env);
  if (payload.mode === 'stockInReversal') return eodStockInReversal_(payload, env);
  return { ok: false, error: 'Unknown mode.' };
}

function eodMonthCheck_(payload, sheet) {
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

  var registry = eodLoadRegistry_(env);
  var resolution = eodResolvePayload_(payload, registry);
  if (resolution.errors.length) return { ok: false, error: resolution.errors[0] };

  var logSheet = env.getLogSheet(true);
  var rows = eodLogRows_(logSheet);
  var existing = eodFindLog_(rows, 'submit', payload.submitId, 'written');
  if (existing) {
    if (existing[5] !== payload.quantitiesHash) {
      return { ok: false, error: 'Submit ID already used with different quantities.' };
    }
    var dupProof = eodReadBack_(payload, sheet, resolution.resolved);
    return {
      ok: true, duplicate: true, submitId: payload.submitId, tab: payload.tab,
      cells: dupProof.cells, ersAmount: dupProof.ersAmount,
      expenses: dupProof.expenses, handovers: dupProof.handovers,
      quantitiesHash: dupProof.quantitiesHash, backup: '', repairs: 0
    };
  }

  var plan = eodPlanWrites_(payload, sheet, resolution.resolved);
  if (plan.errors.length) return { ok: false, error: plan.errors[0] };
  var priorJson = JSON.stringify(plan.writes.map(function (w) {
    return { cell: w.cell, value: w.prior === undefined ? '' : w.prior };
  }));
  if (priorJson.length > 45000) {
    return { ok: false, error: 'Pre-submit record too large. Nothing was written.' };
  }

  // Backup before the first write of any kind (repair included).
  var backup = '';
  try {
    backup = env.backupOnce(payload) || '';
  } catch (err) {
    return { ok: false, error: 'Workbook backup failed. Nothing was written.' };
  }

  // Auto formula repair, all sheets, before writing quantities.
  var repair = { repairs: [], checked: [], skipped: [] };
  try {
    repair = eodRepairFormulas_(env);
  } catch (repairErr) {
    return {
      ok: false,
      error: 'Formula repair failed. Quantities were not written. Check the Sheet.'
    };
  }
  eodLogRepair_(logSheet, env, payload.submitId, payload.date,
    payload.tab, payload.by, repair);

  plan.writes.forEach(function (w) { sheet.setValue(w.cell, w.value); });

  var notes = [];
  if (backup) notes.push('Backup: ' + backup);
  if (repair.repairs.length) {
    notes.push('Repaired ' + repair.repairs.length + ' formula(s).');
  }
  logSheet.appendRow([
    env.nowIso(), 'submit', payload.submitId, payload.date, payload.tab,
    payload.quantitiesHash, eodClean_(payload.by).slice(0, 80),
    priorJson, 'written', notes.join(' ')
  ]);

  var proof = eodReadBack_(payload, sheet, resolution.resolved);
  return {
    ok: true, duplicate: false, submitId: payload.submitId, tab: payload.tab,
    cells: proof.cells, ersAmount: proof.ersAmount, expenses: proof.expenses,
    handovers: proof.handovers, quantitiesHash: proof.quantitiesHash,
    backup: backup, repairs: repair.repairs.length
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

// ---- Stock In endpoint ---------------------------------------------------------------
// Stock In columns (existing sheet): A Date · B Invoice No · C Item ·
// D Qty · E Unit Lifting · F Total (formula) · G Supplier ·
// H Commission (ERS 2.75% of lifting, formula) · I StockInId (trace)
function eodIsErsItem_(hit, item) {
  var code = eodClean_((hit && hit.code) || (item && item.code)).toUpperCase();
  var nameKey = eodNameKey_((hit && hit.sheetName) || (item && item.name));
  return code === 'ERS' || code.indexOf('ERS-') === 0
    || nameKey === 'ers' || nameKey.indexOf('ers') === 0;
}

function eodStockIn_(payload, env) {
  var errors = eodValidateStockIn_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  if (typeof env.getSheet !== 'function' || !env.getSheet('Stock In')) {
    return { ok: false, error: 'Stock In tab not found.' };
  }
  var stockSheet = env.getSheet('Stock In');
  var registry = eodLoadRegistry_(env);
  var planned = [];
  for (var i = 0; i < payload.items.length; i++) {
    var item = payload.items[i];
    var hit = eodResolveItem_(registry, item);
    if (!hit) {
      return {
        ok: false,
        error: 'Item not in Items registry: '
          + (eodClean_(item.name) || eodClean_(item.code))
          + '. Add it to Items first. Nothing was written.'
      };
    }
    planned.push({ item: item, hit: hit });
  }

  var logSheet = env.getLogSheet(true);
  var rows = eodLogRows_(logSheet);
  var hash = eodHash_(eodStockCanonical_(payload));
  var existing = eodFindLog_(rows, 'stockIn', payload.stockInId, 'written');
  if (existing) {
    if (existing[5] !== hash) {
      return { ok: false, error: 'Stock In ID already used with different rows.' };
    }
    var dupRows = [];
    try { dupRows = JSON.parse(existing[7] || '[]'); } catch (ignored) { dupRows = []; }
    return {
      ok: true, duplicate: true, stockInId: payload.stockInId,
      rows: dupRows, hash: hash, backup: '', repairs: 0
    };
  }

  var backup = '';
  try {
    backup = env.backupOnce(payload) || '';
  } catch (err) {
    return { ok: false, error: 'Workbook backup failed. Nothing was written.' };
  }
  var repair = { repairs: [], checked: [], skipped: [] };
  try {
    repair = eodRepairFormulas_(env);
  } catch (repairErr) {
    return {
      ok: false,
      error: 'Formula repair failed. Stock In was not written. Check the Sheet.'
    };
  }
  eodLogRepair_(logSheet, env, payload.stockInId, payload.date, '',
    payload.by, repair);

  var parts = payload.dateKey.split('-');
  var dateValue = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var writtenRows = [];
  planned.forEach(function (entry) {
    var item = entry.item;
    var qty = eodNum_(item.qty);
    var unitPrice = eodStockUnitPrice_(item);
    var isErs = eodIsErsItem_(entry.hit, item);
    var rowNum = stockSheet.appendRow([
      dateValue, eodSafeText_(item.invoice || ''), entry.hit.sheetName,
      qty, unitPrice, '', eodSafeText_(item.supplier || ''), '',
      payload.stockInId
    ]);
    if (!rowNum || typeof rowNum !== 'number') {
      rowNum = stockSheet.getAllValues().length;
    }
    stockSheet.setFormula('F' + rowNum, '=ROUND(D' + rowNum + '*E' + rowNum + ',2)');
    var commission = 0;
    if (isErs) {
      commission = eodRound2_(qty * unitPrice * EOD_ERS_COMMISSION_RATE);
      stockSheet.setFormula('H' + rowNum,
        '=ROUND(D' + rowNum + '*E' + rowNum + '*' + EOD_ERS_COMMISSION_RATE + ',2)');
    }
    writtenRows.push({
      row: rowNum, code: entry.hit.code, name: entry.hit.sheetName,
      qty: qty, unitPrice: unitPrice,
      total: eodRound2_(qty * unitPrice), commission: commission
    });
  });

  logSheet.appendRow([
    env.nowIso(), 'stockIn', payload.stockInId, payload.date, '',
    hash, eodClean_(payload.by).slice(0, 80),
    JSON.stringify(writtenRows), 'written',
    (backup ? 'Backup: ' + backup + ' ' : '')
      + writtenRows.length + ' Stock In row(s).'
      + (repair.repairs.length
        ? ' Repaired ' + repair.repairs.length + ' formula(s).' : '')
  ]);

  // Read-back proof.
  var values = stockSheet.getAllValues();
  var proofRows = writtenRows.map(function (written) {
    var rowValues = values[written.row - 1] || [];
    return {
      row: written.row, code: written.code,
      name: eodClean_(rowValues[2]), qty: eodNum_(rowValues[3]),
      unitPrice: eodRound2_(rowValues[4]),
      total: written.total, commission: written.commission
    };
  });
  return {
    ok: true, duplicate: false, stockInId: payload.stockInId,
    rows: proofRows, hash: hash, backup: backup,
    repairs: repair.repairs.length
  };
}

function eodStockInReversal_(payload, env) {
  if (!payload || (payload.v !== 1 && payload.v !== 2)
      || payload.mode !== 'stockInReversal'
      || !/^stock_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(payload.stockInId || '')) {
    return { ok: false, error: 'Invalid payload.' };
  }
  if (!EOD_STOCK_ROLES[eodClean_(payload.role).toLowerCase()]) {
    return { ok: false, error: 'Stock In is Admin, Manager or Owner only.' };
  }
  var logSheet = env.getLogSheet(false);
  var rows = eodLogRows_(logSheet);
  if (eodFindLog_(rows, 'stockInReversal', payload.stockInId, 'reversed')) {
    return { ok: true, duplicate: true, stockInId: payload.stockInId, blanked: 0 };
  }
  var submitted = eodFindLog_(rows, 'stockIn', payload.stockInId, 'written');
  if (!submitted) {
    return { ok: true, notFound: true, stockInId: payload.stockInId, blanked: 0 };
  }
  var stockSheet = typeof env.getSheet === 'function'
    ? env.getSheet('Stock In') : null;
  if (!stockSheet) return { ok: false, error: 'Stock In tab not found.' };
  var writtenRows;
  try {
    writtenRows = JSON.parse(submitted[7] || '[]');
  } catch (err) {
    return { ok: false, error: 'Stock In record in EOD Log is unreadable. Nothing was changed.' };
  }
  var values = stockSheet.getAllValues();
  var blanked = 0;
  (writtenRows || []).forEach(function (written) {
    var rowValues = values[written.row - 1] || [];
    // Only blank rows still carrying this stockInId marker.
    if (eodClean_(rowValues[8]) !== payload.stockInId) return;
    ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].forEach(function (col) {
      stockSheet.setValue(col + written.row, '');
    });
    blanked++;
  });
  logSheet.appendRow([
    env.nowIso(), 'stockInReversal', payload.stockInId, payload.date || '', '',
    submitted[5] || '', eodClean_(payload.by).slice(0, 80),
    JSON.stringify(writtenRows), 'reversed',
    eodClean_(payload.reason).slice(0, 120)
  ]);
  return { ok: true, duplicate: false, stockInId: payload.stockInId, blanked: blanked };
}

// ---- Google Apps Script adapter -------------------------------------------------------

function eodGasSheet_(sheet) {
  return {
    getValues: function (a1) { return sheet.getRange(a1).getValues(); },
    getValue: function (a1) { return sheet.getRange(a1).getValue(); },
    setValue: function (a1, value) { sheet.getRange(a1).setValue(value); },
    setFormula: function (a1, formula) { sheet.getRange(a1).setFormula(formula); },
    getAllValues: function (maxRows) {
      var rows = Math.min(sheet.getMaxRows(), maxRows || 1200);
      var cols = Math.min(sheet.getMaxColumns(), 30);
      return sheet.getRange(1, 1, rows, cols).getValues();
    },
    getAllFormulas: function (maxRows) {
      var rows = Math.min(sheet.getMaxRows(), maxRows || 1200);
      var cols = Math.min(sheet.getMaxColumns(), 30);
      return sheet.getRange(1, 1, rows, cols).getFormulas();
    },
    appendRow: function (row) {
      sheet.appendRow(row);
      return sheet.getLastRow();
    }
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
    getSheet: function (name) {
      var sheet = ss.getSheetByName(String(name));
      return sheet ? eodGasSheet_(sheet) : null;
    },
    getAllSheets: function () {
      return ss.getSheets().map(function (sheet) {
        return { name: sheet.getName(), sheet: eodGasSheet_(sheet) };
      });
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
