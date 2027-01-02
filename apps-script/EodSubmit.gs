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
 * - Stock In endpoint (Admin/Manager/Owner only): appends Stock In
 *   rows A-I (Date, Invoice, Item, Qty, Unit Lifting, Total,
 *   Commission, Supplier, StockInId); ERS lifting commission 2.75%
 *   auto in column G (Master G2 sums column G), idempotent by
 *   stockInId, read-back proof, reversal blanks the appended rows.
 * - Stock In model registry: an unknown model sent with
 *   isNewModel/modelCategory gets one Items row (next HND/ALO/DEV
 *   code) and one Master Database row (first blank A row, B-H
 *   live/received/sold/weighted-avg/fixed/commission/value
 *   formulas). Every non-ERS Master item receiving Stock In has
 *   Master E ensured as the weighted average lifting price
 *   (SUMIFS Stock In total / received qty, 0 when none); ERS is
 *   preserved. Duplicate retries create nothing twice; reversal
 *   blanks Stock In only and keeps Items/Master searchable.
 * - App payload accepted exactly, aliases included (see README):
 *   submit v1 devices [{item,qty,price}] + handovers
 *   [{name,amount}] with the app quantities hash, and Stock In
 *   type "stock-in" single item {item,qty,liftingPrice,invoice,
 *   actor} with stockin_ id + app hash. Script v2 shapes
 *   (devices [{code,model,qty,sellingPrice}], handovers {cash,mfs},
 *   mode "stockIn" items [...]) keep working. The read-back proof
 *   is returned in the caller's dialect (hash + handover shape).
 * - Strict data validation on input cells (e.g. device dropdown
 *   limited to handset models) never blocks a validated submit:
 *   the adapter clears validation on that one cell and retries.
 * - Kept from v1: secret check, validation before any write,
 *   quantities-hash check, workbook backup before first write,
 *   pre-submit cell record + append-only "EOD Log", idempotent
 *   submitId, read-back proof, reversal restores prior cells.
 *
 * Month Setup (app card, Admin/Manager/Owner): action
 * "monthRollover" / "monthStatus" dispatch to
 * MonthlyTemplateAndCalc (mtMonthRolloverFromApp_ / mtMonthStatus_,
 * which run mtExecuteRollover_ pre-checks/lock/copy-only/verify/
 * rollback). Duplicate target returns the existing sheet + verify
 * report. Same secret check as every other action.
 *
 * Pure logic takes an `env` adapter; unit-tested in Node with mocks
 * (tests/perfect-scripts.test.mjs, tests/eod-submit.test.mjs,
 * tests/month-setup.test.mjs).
 * Only doPost and eodGasEnv_ touch Google services.
 */

var EOD_SCRIPT_VERSION = '2027-01-02.3';
var EOD_SCRIPT_CAPABILITIES = ['monthConnect', 'monthRepair', 'monthShare', 'monthRollover', 'monthStatus', 'stockIn', 'submit'];
var EOD_LOG_SHEET = 'EOD Log';
var EOD_LOG_HEADER = ['At', 'Mode', 'SubmitId', 'Date', 'Tab', 'Hash', 'By',
  'PriorCells', 'Result', 'Note'];
var EOD_ERS_COMMISSION_RATE = 0.0275;
var EOD_HANDOVER_ROWS = { cash: 64, mfs: 65 };
var EOD_MONTH_SHARE_RECIPIENTS = {
  owner: { email: 'Grambanglarsp477@gmail.com', permission: 'editor' },
  manager: { email: 'rajumdnurunnobi@gmail.com', permission: 'viewer' }
};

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

// Handover entry type from either alias: {type:'cash'|'mfs'} (script)
// or {name:'Cash Handover'|'MFS Handover'} (app). '' if neither.
function eodHandoverEntryType_(h) {
  var type = eodClean_(h && h.type).toLowerCase();
  if (type === 'cash' || type === 'mfs') return type;
  var name = eodClean_(h && h.name);
  if (name === 'Cash Handover') return 'cash';
  if (name === 'MFS Handover') return 'mfs';
  return '';
}
// Ordered [{type, name, amount}] from either alias. Array order is
// preserved (the app hash covers handovers in payload order);
// object form is Cash then MFS.
function eodHandoverList_(handovers) {
  var list = [];
  if (!handovers) return list;
  if (Array.isArray(handovers)) {
    handovers.forEach(function (h) {
      var type = eodHandoverEntryType_(h);
      if (type) {
        list.push({
          type: type,
          name: type === 'cash' ? 'Cash Handover' : 'MFS Handover',
          amount: eodRound2_(h.amount)
        });
      }
    });
    return list;
  }
  ['cash', 'mfs'].forEach(function (type) {
    if (handovers[type] !== undefined && handovers[type] !== null) {
      list.push({
        type: type,
        name: type === 'cash' ? 'Cash Handover' : 'MFS Handover',
        amount: eodRound2_(handovers[type])
      });
    }
  });
  return list;
}
// Normalize handovers from {cash, mfs}, [{type, amount}] or the app
// [{name, amount}] to {cash: number|null, mfs: number|null};
// null = not provided (never wipe).
function eodNormalizeHandovers_(handovers) {
  var out = { cash: null, mfs: null };
  if (!handovers) return out;
  if (Array.isArray(handovers)) {
    handovers.forEach(function (h) {
      var type = eodHandoverEntryType_(h);
      if (type) out[type] = eodRound2_(h.amount);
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
  // Script v2 {model}, app {item}, legacy handset {name}.
  return eodClean_((d && (d.model || d.item || d.name)) || '');
}
function eodDevicePrice_(d) {
  if (!d) return 0;
  return eodRound2_(d.sellingPrice !== undefined ? d.sellingPrice : d.price);
}

// Two quantities-hash schemes, both accepted; the proof hash is
// computed in the scheme the caller used:
//  'v2'  (script + legacy): p, s, ers, handset h, device d,
//        ho|cash / ho|mfs, expense e lines (absent sections omitted).
//  'app' (app submit v1): p, s, ers, device d|item|qty|price,
//        h|Cash Handover|amount / h|MFS Handover|amount in payload
//        order. App payloads carry no handsets/expenses, so 'app'
//        is only a candidate when both are absent (nothing the
//        hash does not cover may be written under it).
function eodCanonicalLines_(data, scheme) {
  var lines = [data.dateKey + '|' + data.tab];
  (data.products || []).forEach(function (p) {
    lines.push('p|' + p.name + '|' + eodFmtNum_(p.qty));
  });
  (data.services || []).forEach(function (s) {
    lines.push('s|' + s.name + '|' + eodFmtNum_(s.qty));
  });
  lines.push('ers||' + eodFmtNum_(data.ersAmount));
  if (scheme === 'app') {
    (data.devices || []).forEach(function (d) {
      lines.push('d|' + eodDeviceModel_(d) + '|' + eodFmtNum_(d.qty)
        + '|' + eodFmtNum_(eodDevicePrice_(d)));
    });
    eodHandoverList_(data.handovers).forEach(function (h) {
      lines.push('h|' + h.name + '|' + eodFmtNum_(h.amount));
    });
    return lines.join('\n');
  }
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
function eodQuantitiesHash_(data, scheme) {
  return eodHash_(eodCanonicalLines_(data, scheme));
}
// Which scheme the payload's quantitiesHash was computed with, or ''.
function eodSubmitHashScheme_(p) {
  if (!p || !p.quantitiesHash) return '';
  var appCandidate = !(p.handsets || []).length
    && !(p.expenses || []).length;
  // App-shaped handovers can only carry the app hash; prefer it so
  // the proof comes back in the app dialect.
  var appShaped = Array.isArray(p.handovers)
    && p.handovers.some(function (h) { return h && h.name; });
  if (appCandidate && appShaped
      && p.quantitiesHash === eodQuantitiesHash_(p, 'app')) return 'app';
  if (p.quantitiesHash === eodQuantitiesHash_(p, 'v2')) return 'v2';
  if (appCandidate && p.quantitiesHash === eodQuantitiesHash_(p, 'app')) {
    return 'app';
  }
  return '';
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
// Raw Items state for Stock In model creation: the sheet itself
// (null when the adapter cannot reach it) plus every registry row,
// inactive rows included, with 1-based sheet row numbers. Duplicate
// checks and next-code generation must see inactive rows too, or a
// retry could create a second row / reuse a code.
function eodRegistryState_(env) {
  if (!env || typeof env.getSheet !== 'function') {
    return { sheet: null, rows: [], values: [] };
  }
  var sheet = env.getSheet('Items');
  if (!sheet || typeof sheet.getAllValues !== 'function') {
    return { sheet: null, rows: [], values: [] };
  }
  var values = sheet.getAllValues(1200, 8) || [];
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var code = eodClean_(values[i][0]);
    var sheetName = eodClean_(values[i][1]);
    var appName = eodClean_(values[i][2]);
    if (!code && !sheetName && !appName) continue;
    var active = eodClean_(values[i][7]).toLowerCase();
    rows.push({
      row: i + 1,
      code: code, sheetName: sheetName || appName, appName: appName || sheetName,
      category: eodClean_(values[i][3]),
      liftingSource: eodClean_(values[i][4]),
      fixedPrice: eodNum_(values[i][5]),
      commissionRule: values[i][6],
      active: !(active === 'no' || active === 'false' || active === '0'
        || active === 'inactive')
    });
  }
  return { sheet: sheet, rows: rows, values: values };
}
function eodLoadRegistry_(env) {
  var rows = eodRegistryState_(env).rows;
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
    category: row.category, fixedPrice: row.fixedPrice, fromRegistry: true,
    registryRow: row.row || 0, liftingSource: row.liftingSource || ''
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
  if (p.expenses !== undefined && p.expenses !== null
      && !Array.isArray(p.expenses)) errors.push('Invalid expenses.');
  if ((p.expenses || []).length > 7) errors.push('Too many expense rows.');
  if (Array.isArray(p.handovers) && p.handovers.length > 2) {
    errors.push('Too many handover rows.');
  }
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
    // sellingPrice (script) or price (app) must be present; the app
    // may send 0 for a report-only device row, so 0 is accepted.
    var hasPrice = d && (d.sellingPrice !== undefined || d.price !== undefined);
    var price = eodDevicePrice_(d);
    if (!hasPrice || !(price >= 0) || price > 10000000) {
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
  if (Array.isArray(p.handovers)) {
    var seenHandover = {};
    p.handovers.forEach(function (h) {
      var type = eodHandoverEntryType_(h);
      // App form is exact: name Cash/MFS Handover, amount > 0.
      // Script form: type cash/mfs, amount >= 0 (explicit zero).
      var appForm = h && h.name !== undefined;
      if (!type || (appForm && eodClean_(h.name) !== 'Cash Handover'
          && eodClean_(h.name) !== 'MFS Handover')) {
        errors.push('Invalid handover row.');
        return;
      }
      if (seenHandover[type]) errors.push('Duplicate ' + type + ' handover.');
      seenHandover[type] = true;
      if (!(eodNum_(h.amount) >= 0) || eodNum_(h.amount) > 10000000
          || (appForm && !(eodNum_(h.amount) > 0))) {
        errors.push('Invalid ' + type + ' handover amount.');
      }
    });
  }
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
  if (!eodSubmitHashScheme_(p)) errors.push('Quantities hash mismatch.');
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

var EOD_STOCK_ROLES = { admin: 1, super_admin: 1, manager: 1, owner: 1, center_manager: 1 };
// Stock In aliases: script {mode:'stockIn', role, items:[{code,name,
// qty,unitPrice,invoice,supplier}], stock_... id, optional hash} and
// app {type:'stock-in', actor:{uid,name,role}, item, qty,
// liftingPrice, invoice, total, stockin_... id, app hash}. Either
// mode/type spelling is accepted in either field.
function eodStockMode_(p) {
  var mode = eodClean_(p && (p.mode || p.type));
  if (mode === 'stockIn' || mode === 'stock-in') return 'stockIn';
  if (mode === 'stockInReversal' || mode === 'stock-in-reversal') {
    return 'stockInReversal';
  }
  return '';
}
function eodStockItems_(p) {
  if (p && Array.isArray(p.items)) {
    // Top-level isNewModel/modelCategory act as defaults for item
    // rows that do not carry their own (app single-item shape sent
    // through the script items[] shape keeps working).
    return p.items.map(function (item) {
      var copy = {};
      Object.keys(item || {}).forEach(function (key) { copy[key] = item[key]; });
      if (copy.isNewModel === undefined && p.isNewModel !== undefined) {
        copy.isNewModel = p.isNewModel;
      }
      if (copy.modelCategory === undefined && p.modelCategory !== undefined) {
        copy.modelCategory = p.modelCategory;
      }
      if (copy.category === undefined && p.category !== undefined) {
        copy.category = p.category;
      }
      return copy;
    });
  }
  if (p && p.item !== undefined) {
    return [{
      name: p.item, qty: p.qty, liftingPrice: p.liftingPrice,
      invoice: p.invoice, supplier: p.supplier,
      isNewModel: p.isNewModel, modelCategory: p.modelCategory,
      category: p.category
    }];
  }
  return [];
}
function eodNormalizeRole_(role) {
  var slug = eodClean_(role).toLowerCase().replace(/[\s-]+/g, '_');
  var aliases = {
    superadmin: 'super_admin', center_admin: 'admin',
    centre_admin: 'admin', floor_manager: 'manager',
    shop_manager: 'manager', centre_manager: 'center_manager',
    system_owner: 'owner', center_owner: 'owner',
    centre_owner: 'owner', shop_owner: 'owner',
    floor_agent: 'user', agent: 'user', staff: 'user'
  };
  return aliases[slug] || slug;
}
function eodStockRole_(p) {
  return eodNormalizeRole_((p && p.role) || (p && p.actor && p.actor.role));
}
function eodStockBy_(p) {
  return eodClean_((p && p.by) || (p && p.actor && p.actor.name));
}
function eodStockItemName_(item) {
  return eodClean_(item && (item.name || item.item || item.model));
}
// Model category as sent (modelCategory, category alias accepted),
// '' when absent. Presence matters for the hash, so callers check
// eodStockHasModelFields_ before reading values.
function eodStockModelCategoryRaw_(item) {
  if (!item) return '';
  if (item.modelCategory !== undefined) return eodClean_(item.modelCategory);
  if (item.category !== undefined) return eodClean_(item.category);
  return '';
}
function eodStockHasModelFields_(item) {
  return !!item && (item.isNewModel !== undefined
    || item.modelCategory !== undefined || item.category !== undefined);
}
// Canonical device category + Items code prefix. Accepts the app
// group labels (Handsets, Router / Modem, Alo) and singular/slug
// spellings. Returns null for anything else: a model category the
// endpoint does not know must never guess a code prefix.
function eodNormalizeModelCategory_(raw) {
  var key = eodClean_(raw).toLowerCase().replace(/[^a-z]+/g, '');
  var map = {
    handset: { label: 'Handset', prefix: 'HND' },
    handsets: { label: 'Handset', prefix: 'HND' },
    phone: { label: 'Handset', prefix: 'HND' },
    mobile: { label: 'Handset', prefix: 'HND' },
    smartphone: { label: 'Handset', prefix: 'HND' },
    alo: { label: 'Alo', prefix: 'ALO' },
    alocamera: { label: 'Alo', prefix: 'ALO' },
    aloccamera: { label: 'Alo', prefix: 'ALO' },
    camera: { label: 'Alo', prefix: 'ALO' },
    router: { label: 'Router', prefix: 'DEV' },
    pocketrouter: { label: 'Router', prefix: 'DEV' },
    modem: { label: 'Modem', prefix: 'DEV' },
    routermodem: { label: 'Router / Modem', prefix: 'DEV' },
    modemrouter: { label: 'Router / Modem', prefix: 'DEV' },
    device: { label: 'Device', prefix: 'DEV' },
    devices: { label: 'Device', prefix: 'DEV' },
    other: { label: 'Device', prefix: 'DEV' }
  };
  return map[key] || null;
}
// Hash suffix for the model fields, appended only when either field
// is present so pre-model payloads keep their exact old hash. The
// new-model form matches the app exactly (stockInHashOf):
// "|new-model|Handset" with the canonical category. Known-model /
// category-only script rows use "|0|Handset" / "||Handset".
function eodStockModelHashSuffix_(item) {
  if (!eodStockHasModelFields_(item)) return '';
  var category = eodNormalizeModelCategory_(
    eodStockModelCategoryRaw_(item));
  var label = category ? category.label : '';
  if (item.isNewModel === true) return '|new-model|' + label;
  var flag = item.isNewModel === undefined ? '' : '0';
  return '|' + flag + '|' + label;
}
function eodStockCanonical_(p) {
  var lines = ['stock|' + p.dateKey];
  eodStockItems_(p).forEach(function (item) {
    lines.push('si|' + (eodClean_(item.code) || eodStockItemName_(item)) + '|'
      + eodFmtNum_(item.qty) + '|' + eodFmtNum_(eodStockUnitPrice_(item)) + '|'
      + eodClean_(item.invoice) + eodStockModelHashSuffix_(item));
  });
  return lines.join('\n');
}
function eodStockUnitPrice_(item) {
  if (!item) return 0;
  return eodRound2_(item.unitPrice !== undefined ? item.unitPrice
    : (item.liftingPrice !== undefined ? item.liftingPrice : item.price));
}
// App Stock In hash: dateKey|item|qty|liftingPrice|invoice|actorUid,
// plus "|new-model|modelCategory" for a new model (app exact).
function eodAppStockHash_(p) {
  return eodHash_([
    p.dateKey, eodClean_(p.item), String(eodNum_(p.qty)),
    eodFmtNum_(p.liftingPrice), eodClean_(p.invoice),
    eodClean_(p.actor && p.actor.uid)
  ].join('|') + eodStockModelHashSuffix_(p));
}
function eodStockHash_(p) {
  // The hash stored in EOD Log / returned in the proof: the caller's
  // hash when sent (validated), else the script canonical hash.
  return eodClean_(p && p.hash) || eodHash_(eodStockCanonical_(p));
}
function eodValidateStockIn_(p) {
  var errors = [];
  if (!p || (p.v !== 1 && p.v !== 2) || eodStockMode_(p) !== 'stockIn') {
    errors.push('Invalid payload.');
  }
  eodCheckDate_(p || {}, errors);
  var appId = /^stockin_\d{4}-\d{2}-\d{2}_[0-9a-f]{12}$/.test(p.stockInId || '');
  var scriptId = /^stock_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}$/.test(p.stockInId || '');
  if ((!appId && !scriptId)
      || String(p.stockInId).indexOf((appId ? 'stockin_' : 'stock_')
        + p.dateKey + '_') !== 0) {
    errors.push('Invalid stockInId.');
  }
  if (!EOD_STOCK_ROLES[eodStockRole_(p)]) {
    errors.push('Stock In is Admin, Manager or Owner only.');
  }
  var items = eodStockItems_(p);
  if (!items.length || items.length > 50) {
    errors.push('Stock In needs 1 to 50 item rows.');
  }
  items.forEach(function (item) {
    var name = eodStockItemName_(item);
    if ((!name && !eodClean_(item && item.code))
        || name.length > 80 || /^[=]/.test(name)) {
      errors.push('Invalid stock item.');
    }
    if (item && item.code !== undefined && eodClean_(item.code)
        && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(eodClean_(item.code))) {
      errors.push('Invalid stock item code for ' + (name || 'item') + '.');
    }
    if (!(eodNum_(item.qty) > 0) || eodNum_(item.qty) > 1000000
        || (appId && !Number.isInteger(item.qty))) {
      errors.push('Invalid stock quantity for ' + (name || 'item') + '.');
    }
    if (!(eodStockUnitPrice_(item) > 0) || eodStockUnitPrice_(item) > 10000000) {
      errors.push('Lifting price required for ' + (name || 'item') + '.');
    }
    if (appId && !eodClean_(item.invoice)) {
      errors.push('Invoice number is required.');
    }
    // Model fields: exact types, known category, category required
    // for a new model, and the Sheet generates the code (a sent
    // code for a new model would fight the next-code rule).
    if (item && item.isNewModel !== undefined
        && typeof item.isNewModel !== 'boolean') {
      errors.push('Invalid isNewModel for ' + (name || 'item') + '.');
    }
    if (eodStockHasModelFields_(item)) {
      var categoryRaw = eodStockModelCategoryRaw_(item);
      if (item.isNewModel === true && !categoryRaw) {
        errors.push('Model category is required for new model '
          + (name || 'item') + '.');
      } else if (categoryRaw && !eodNormalizeModelCategory_(categoryRaw)) {
        errors.push('Invalid model category for ' + (name || 'item') + '.');
      }
      if (item.isNewModel === true && eodClean_(item.code)) {
        errors.push('New model code is generated by the Sheet for '
          + (name || 'item') + '.');
      }
      if (/^[=+\-@]/.test(name)) {
        errors.push('Invalid model name: ' + name + '.');
      }
    }
  });
  if (appId) {
    // App dialect: single item, actor uid, exact hash + id + total.
    if (items.length !== 1 || p.item === undefined) {
      errors.push('Invalid Stock In payload.');
    }
    if (!eodClean_(p.actor && p.actor.uid)) errors.push('Actor is required.');
    var appHash = eodAppStockHash_(p);
    if (p.hash !== appHash) errors.push('Stock In hash mismatch.');
    if (p.stockInId !== 'stockin_' + p.dateKey + '_' + appHash.slice(0, 12)) {
      errors.push('Invalid Stock In ID.');
    }
    if (p.total !== undefined
        && eodRound2_(p.total) !== eodRound2_(eodNum_(p.qty)
          * eodNum_(p.liftingPrice))) {
      errors.push('Stock In total mismatch.');
    }
  } else if (p.hash !== undefined
      && p.hash !== eodHash_(eodStockCanonical_(p))) {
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
        // Device models are free-form rows (A39:C53): a name-only
        // device with no registry row writes under its own model
        // name (the app sends catalog models, not codes). A device
        // WITH a code, and every product/service, must resolve in
        // the registry or the submit blocks with nothing written.
        if (section === 'devices' && !eodClean_(item && item.code)) {
          resolved[section].push({
            item: item, sheetName: label, code: '', freeform: true
          });
          return;
        }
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
  // Expenses omitted (app payload: handovers only, no expenses
  // field) = expense rows are not touched. An expenses array,
  // including an empty one, replaces the non-handover rows.
  var expenses = (payload.expenses === undefined || payload.expenses === null)
    ? null : payload.expenses;
  if (expenses && expenses.length > expenseRows.length) {
    errors.push('Not enough expense rows in Sheet tab ' + payload.tab
      + ' (handover rows are never wiped). Nothing was written.');
  }
  (expenses ? expenseRows : []).forEach(function (rowNum, i) {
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

// Read the daily tab back and shape the proof the caller verifies.
// Proof handovers keep the caller's shape: app [{name, amount}]
// (empty array stays []), script {cash, mfs}, omitted stays null.
// Proof quantitiesHash uses the caller's hash scheme.
function eodReadBack_(payload, sheet, resolved) {
  if (!resolved) resolved = eodResolvePayload_(payload, null).resolved;
  var cells = [];
  var readData = {
    dateKey: payload.dateKey, tab: payload.tab,
    products: [], services: [], handsets: [], devices: [], expenses: [],
    ersAmount: eodRound2_(sheet.getValue('C24'))
  };
  var wantedHandovers = eodHandoverList_(payload.handovers);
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
          value: 0, skipped: true,
          price: isDevice ? eodDevicePrice_(item) : undefined
        });
        target.push(isDevice
          ? (section === 'devices'
            ? { model: label, item: label, qty: 0,
                sellingPrice: eodDevicePrice_(item),
                price: eodDevicePrice_(item) }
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
          ? { model: label, item: label, qty: qty,
              sellingPrice: proof.price, price: proof.price }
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
  var foundHandovers = {};
  expenseValues.forEach(function (rowValues, i) {
    var description = eodUnsafeText_(rowValues[0]);
    var amount = eodRound2_(rowValues[3]);
    var type = eodHandoverTypeOfLabel_(description);
    if (type) {
      if (foundHandovers[type] === undefined) {
        foundHandovers[type] = amount;
        if (wantedHandovers.some(function (h) { return h.type === type; })) {
          cells.push({
            section: 'handovers', name: type, cell: 'D' + (57 + i), value: amount
          });
        }
      }
      return; // handover is never an expense
    }
    if (57 + i <= 63 && description && amount !== 0) {
      readData.expenses.push({ description: description, amount: amount });
    }
  });
  // Read-back handovers in payload order (missing row reads as 0,
  // so the proof hash visibly mismatches instead of hiding it).
  readData.handovers = wantedHandovers.map(function (h) {
    return {
      name: h.name,
      amount: foundHandovers[h.type] === undefined ? 0 : foundHandovers[h.type]
    };
  });
  var readExpenses = readData.expenses;
  if (payload.expenses === undefined || payload.expenses === null) {
    readData.expenses = []; // not part of this submit; not hashed
  }
  var scheme = eodSubmitHashScheme_(payload) || 'v2';
  var proofHandovers;
  if (Array.isArray(payload.handovers)
      && (payload.handovers.length === 0
        || payload.handovers.some(function (h) { return h && h.name; }))) {
    proofHandovers = readData.handovers; // app [{name, amount}]
  } else if (wantedHandovers.length) {
    proofHandovers = {};
    wantedHandovers.forEach(function (h, i) {
      proofHandovers[h.type] = readData.handovers[i].amount;
    });
  } else {
    proofHandovers = null;
  }
  return {
    cells: cells,
    ersAmount: readData.ersAmount,
    expenses: readExpenses,
    handovers: proofHandovers,
    quantitiesHash: eodQuantitiesHash_(readData, scheme)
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

function eodSheetGrid_(sheet, maxRows, maxCols, formulasOnly) {
  if (!sheet || typeof sheet.getAllFormulas !== 'function'
      || typeof sheet.getAllValues !== 'function'
      || typeof sheet.setFormula !== 'function') return null;
  return {
    formulas: sheet.getAllFormulas(maxRows, maxCols),
    // Daily repair compares formulas only; reading the same grid as
    // values doubled every Final Submit scan for no decision value.
    values: formulasOnly ? [] : sheet.getAllValues(maxRows, maxCols)
  };
}

// Repair every sheet in the workbook. Daily tabs 1-31: full template
// pattern check. Other sheets: blank-hole repair only (blank cell
// between two same-pattern formulas in its column) — never guesses a
// different formula. Returns {repairs:[{sheet,cell,prior,formula}],
// checked:[names], skipped:[names]}. Throws only on adapter failure;
// callers abort before writing data if repair throws.
function eodRepairFormulas_(env, onlyNames) {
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
  var templateGrid = templateSheet ? eodSheetGrid_(templateSheet, 120, 20, true) : null;
  var maxRepairs = 5000;

  env.getAllSheets().forEach(function (entry) {
    var name = String(entry.name);
    var sheet = entry.sheet;
    if (onlyNames && onlyNames.indexOf(name) === -1) {
      result.skipped.push(name);
      return;
    }
    if (name === templateName || name === EOD_LOG_SHEET || name === 'Items') {
      result.skipped.push(name);
      return;
    }
    var isDaily = /^(?:[1-9]|[12]\d|3[01])$/.test(name);
    var grid = eodSheetGrid_(sheet, isDaily ? 120 : 1200,
      isDaily ? 20 : 30, isDaily && !!templateGrid);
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
          var prior = actual || '';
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
      // Stock In column G is ERS commission only: a blank G between
      // two ERS rows is a non-ERS row, never a hole to repair.
      if (name === 'Stock In' && col === 6) continue;
      for (var row = 1; row < rowCount - 1; row++) {
        // Section-header row (label in A, blank B with no formula,
        // e.g. Master "Handset" row 33): blanks are intentional,
        // never a hole to repair.
        if (col > 0 && eodClean_((values[row] || [])[0])
            && !eodClean_((values[row] || [])[1])
            && !((formulas[row] || [])[1])) continue;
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
  var values = logSheet.getAllValues(10000, 10);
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

// ---- Month Setup dispatch ------------------------------------------------------------
// App payload: {v:1, action:'monthRollover'|'monthStatus', monthKey,
// year, month, fromMonthKey, idempotencyKey:'month_yyyy-mm', by,
// actor:{uid,name,role}, secret}. Role gate mirrors the app card
// (Admin/Manager/Owner, normalized aliases incl. super_admin).
function eodMonthAction_(payload) {
  var action = eodClean_(payload && (payload.action || payload.mode));
  return (action === 'monthRollover' || action === 'monthStatus'
    || action === 'monthShare' || action === 'monthConnect'
    || action === 'monthRepair') ? action : '';
}
function eodMonthShareRoleOk_(role) {
  return ['admin', 'super_admin'].indexOf(eodNormalizeRole_(role)) !== -1;
}
function eodMonthRoleOk_(role) {
  return ['admin', 'super_admin', 'manager', 'center_manager', 'owner']
    .indexOf(eodNormalizeRole_(role)) !== -1;
}
function eodValidateMonth_(payload) {
  var errors = [];
  if (!payload || payload.v !== 1) errors.push('Invalid payload.');
  var m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(eodClean_(payload && payload.monthKey));
  if (!m) {
    errors.push('Invalid month.');
    return errors;
  }
  var year = Number(m[1]);
  var month = Number(m[2]);
  if (year < 2020 || year > 2100
      || Number(payload.year) !== year || Number(payload.month) !== month) {
    errors.push('Month does not match year/month.');
  }
  if (eodClean_(payload.idempotencyKey) !== 'month_' + payload.monthKey) {
    errors.push('Invalid idempotency key.');
  }
  var prevTotal = year * 12 + (month - 1) - 1;
  var prevKey = Math.floor(prevTotal / 12) + '-'
    + ('0' + ((prevTotal % 12) + 1)).slice(-2);
  if (eodClean_(payload.fromMonthKey) !== prevKey) {
    errors.push('Source month must be the previous month.');
  }
  if (eodMonthAction_(payload) === 'monthShare'
      || eodMonthAction_(payload) === 'monthConnect'
      || eodMonthAction_(payload) === 'monthRepair') {
    if (!eodMonthShareRoleOk_(payload.actor && payload.actor.role)) {
      errors.push('Admin only.');
    }
    if (eodMonthAction_(payload) === 'monthShare'
        && !EOD_MONTH_SHARE_RECIPIENTS[eodClean_(payload.recipient)]) {
      errors.push('Invalid share recipient.');
    }
  } else if (!eodMonthRoleOk_(payload.actor && payload.actor.role)) {
    errors.push('Admin, Manager or Owner only.');
  }
  return errors;
}
function eodMonthShare_(payload, env) {
  var recipientKey = eodClean_(payload.recipient);
  var recipient = EOD_MONTH_SHARE_RECIPIENTS[recipientKey];
  if (typeof env.monthShare !== 'function') {
    return {
      ok: false,
      error: 'Sheet sharing is not available in this script version. '
        + 'Update both script files, then deploy a new version.'
    };
  }
  var result = env.monthShare(payload.monthKey, recipientKey, recipient);
  if (!result || typeof result !== 'object') {
    return { ok: false, error: 'Share failed. Nothing confirmed.' };
  }
  var emailKey = recipient.email.toLowerCase();
  var editors = (result.editors || []).map(function (e) {
    return eodClean_(e).toLowerCase();
  });
  var viewers = (result.viewers || []).map(function (e) {
    return eodClean_(e).toLowerCase();
  });
  var shared = recipient.permission === 'editor'
    ? editors.indexOf(emailKey) !== -1
    : viewers.indexOf(emailKey) !== -1 && editors.indexOf(emailKey) === -1;
  if (!shared) {
    return { ok: false, error: 'Share could not be verified. Nothing confirmed.' };
  }
  return {
    ok: true,
    shared: true,
    recipient: recipientKey,
    permission: recipient.permission,
    email: recipient.email,
    targetName: eodClean_(result.targetName).slice(0, 60),
    url: typeof result.url === 'string' && result.url.indexOf('https://') === 0
      ? result.url.slice(0, 300) : '',
    monthKey: payload.monthKey,
    idempotencyKey: payload.idempotencyKey,
    action: 'monthShare'
  };
}

function eodMonthConnect_(payload, env) {
  if (typeof env.monthConnect !== 'function') {
    return { ok: false, error: 'Connect is not available in this script version. Update both script files, then deploy a new version.' };
  }
  var result = env.monthConnect(payload.fromMonthKey, payload);
  if (!result || result.connected !== true) {
    return { ok: false, error: eodClean_(result && result.error) || 'Connect failed. Nothing changed.' };
  }
  return {
    ok: true, connected: true, sourceMonthKey: payload.fromMonthKey,
    targetName: eodClean_(result.targetName).slice(0, 60),
    url: typeof result.url === 'string' && result.url.indexOf('https://') === 0 ? result.url.slice(0, 300) : '',
    monthKey: payload.monthKey, idempotencyKey: payload.idempotencyKey,
    action: 'monthConnect', scriptVersion: EOD_SCRIPT_VERSION
  };
}

function eodMonth_(payload, env) {
  var errors = eodValidateMonth_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  var action = eodMonthAction_(payload);
  if (action === 'monthShare') return eodMonthShare_(payload, env);
  if (action === 'monthConnect') return eodMonthConnect_(payload, env);
  if (action === 'monthRepair') {
    if (typeof env.monthRepair !== 'function') {
      return { ok: false, error: 'Repair is not available in this script version. Update both script files, then deploy a new version.' };
    }
    var repaired = env.monthRepair(Number(payload.year), Number(payload.month), payload);
    if (!repaired || typeof repaired !== 'object') return { ok: false, error: 'Repair failed. Nothing confirmed.' };
    repaired.monthKey = payload.monthKey;
    repaired.idempotencyKey = payload.idempotencyKey;
    repaired.action = action;
    return repaired;
  }
  // Source guard: create only from the previous month workbook
  // (Jan 2027 from Dec 2026). Endpoint already on the target month
  // = existing sheet, never a second copy. Unknown source (old
  // workbook without a date formula/title month) falls through to
  // the duplicate check in the rollover core.
  var sourceMonthKey = eodWorkbookMonthKey_(env, null);
  if (action === 'monthRollover' && sourceMonthKey) {
    if (sourceMonthKey === payload.monthKey) {
      return {
        ok: true, exists: true, duplicate: true,
        targetName: '', url: '', verify: null,
        sourceMonthKey: sourceMonthKey,
        report: 'Endpoint already points at this month sheet.',
        monthKey: payload.monthKey,
        idempotencyKey: payload.idempotencyKey, action: action
      };
    }
    if (sourceMonthKey !== payload.fromMonthKey) {
      return {
        ok: false, sourceMonthKey: sourceMonthKey,
        error: 'Wrong source month workbook. Open the previous month Sheet.'
      };
    }
  }
  var fn = action === 'monthStatus' && payload.probe === true
    && typeof env.monthStatusProbe === 'function'
    ? env.monthStatusProbe
    : action === 'monthRollover' ? env.monthRollover : env.monthStatus;
  if (typeof fn !== 'function') {
    return {
      ok: false,
      error: 'Month Setup is not available in this script version. '
        + 'Update both script files, then deploy a new version.'
    };
  }
  var result = fn(Number(payload.year), Number(payload.month), payload);
  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      error: 'Month Setup is not available in this script version. '
        + 'Update both script files, then deploy a new version.'
    };
  }
  // Echo identity for the app parser; never echo the secret.
  result.monthKey = payload.monthKey;
  result.idempotencyKey = payload.idempotencyKey;
  result.action = action;
  if (sourceMonthKey) result.sourceMonthKey = sourceMonthKey;
  return result;
}

function eodExecute_(payload, env) {
  if (!env || !env.secret) return { ok: false, error: 'Endpoint secret is not set.' };
  if (!payload || payload.secret !== env.secret) {
    return { ok: false, error: 'Unauthorized.', scriptVersion: EOD_SCRIPT_VERSION };
  }
  if (payload.action === 'scriptVersion' || payload.mode === 'scriptVersion') {
    var info = (env && env.scriptInfo) || {};
    return {
      ok: true, action: 'scriptVersion', scriptVersion: EOD_SCRIPT_VERSION,
      capabilities: EOD_SCRIPT_CAPABILITIES.slice(),
      boundWorkbookName: eodClean_(info.boundWorkbookName).slice(0, 80),
      deploymentId: eodClean_(info.deploymentId).slice(0, 200)
    };
  }
  var targetMonth = eodClean_(payload.targetMonthKey);
  var payloadDateKey = eodClean_(payload.dateKey);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(targetMonth)
      && /^\d{4}-\d{2}-\d{2}$/.test(payloadDateKey)
      && payloadDateKey.slice(0, 7) !== targetMonth) {
    return {
      ok: false,
      error: 'Active sheet is ' + targetMonth
        + '. Use a date in the active month, or Activate the other month first. '
        + 'Nothing was written.'
    };
  }
  // Metrics cache is per-request only (env may be reused in tests).
  if (env._eodMetricsCache) delete env._eodMetricsCache;
  // Workbook maintenance (unhide daily tabs + protection repair)
  // scans every sheet and its protections. It belongs to Month
  // Setup/status/share, not every Stock In / Final Submit: running
  // it on each write made ordinary submits take far too long.
  // Month create already shows/protects tabs; Month Setup opening
  // (monthStatus) repairs an existing routed workbook.
  if (eodMonthAction_(payload)) {
    if (typeof env.showDailyTabs === 'function') env.showDailyTabs();
    if (typeof env.repairProtection === 'function') env.repairProtection();
    return eodMonth_(payload, env);
  }
  if (payload.mode === 'submit') return eodSubmit_(payload, env);
  if (payload.mode === 'reversal') return eodReversal_(payload, env);
  if (eodStockMode_(payload) === 'stockIn') return eodStockIn_(payload, env);
  if (eodStockMode_(payload) === 'stockInReversal') {
    return eodStockInReversal_(payload, env);
  }
  return { ok: false, error: 'Unknown mode: '
    + eodClean_(payload.action || payload.mode).slice(0, 40)
    + '. Update EodSubmit.gs and deploy a new version.' };
}

function eodWorkbookMonthKey_(env, sheet) {
  if (env && typeof env.getWorkbookMonthKey === 'function') {
    var fromEnv = eodClean_(env.getWorkbookMonthKey());
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(fromEnv)) return fromEnv;
  }
  var dayOne = sheet || (env && typeof env.getSheet === 'function'
    && env.getSheet('1')) || (env && typeof env.getDaySheet === 'function'
    && env.getDaySheet('1'));
  if (dayOne) {
    var g70 = dayOne.getValue('G70');
    if (g70 && typeof g70.getTime === 'function' && !isNaN(g70.getTime())) {
      var month = g70.getMonth() + 1;
      return g70.getFullYear() + '-' + (month < 10 ? '0' : '') + month;
    }
    // Real G70 is a numeric ERS balance; its formula carries
    // DATE(year,month,day). Parse that, never the balance value.
    var formula = typeof dayOne.getFormula === 'function'
      ? eodClean_(dayOne.getFormula('G70')) : '';
    var dateMatch = /DATE\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,/i.exec(formula);
    if (dateMatch) {
      var formulaMonth = Number(dateMatch[2]);
      if (formulaMonth >= 1 && formulaMonth <= 12) {
        return dateMatch[1] + '-'
          + (formulaMonth < 10 ? '0' : '') + formulaMonth;
      }
    }
  }
  var title = env && typeof env.getWorkbookName === 'function'
    ? eodClean_(env.getWorkbookName()) : '';
  var titleMatch = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i
    .exec(title);
  if (titleMatch) {
    var names = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul',
      'aug', 'sep', 'oct', 'nov', 'dec'];
    var titleMonth = names.indexOf(titleMatch[1].slice(0, 3).toLowerCase()) + 1;
    return titleMatch[2] + '-'
      + (titleMonth < 10 ? '0' : '') + titleMonth;
  }
  return '';
}

function eodMonthCheck_(payload, sheet, env) {
  var workbookMonth = eodWorkbookMonthKey_(env, sheet);
  if (workbookMonth && payload.dateKey.slice(0, 7) !== workbookMonth) {
    return 'Wrong month workbook for ' + payload.dateKey
      + '. Open the correct month Sheet.';
  }
  return '';
}


// Write planned cells in contiguous column runs. GAS setValue is a
// separate service call per cell (~100 on Final Submit); one
// setValues per run is the same validated write, far fewer calls.
// Adapters without writeRange (Node mocks) keep per-cell writes.
function eodWriteCells_(sheet, writes) {
  var parsed = (writes || []).map(function (w) {
    var m = /^([A-Z]+)(\d+)$/.exec(w.cell);
    return m ? { cell: w.cell, col: m[1], row: Number(m[2]), value: w.value } : null;
  }).filter(Boolean);
  if (!sheet || typeof sheet.writeRange !== 'function') {
    parsed.forEach(function (w) { sheet.setValue(w.cell, w.value); });
    return;
  }
  var lastByCell = {};
  parsed.forEach(function (w) { lastByCell[w.cell] = w; });
  parsed = Object.keys(lastByCell).map(function (cell) { return lastByCell[cell]; });
  var byCol = {};
  parsed.forEach(function (w) {
    if (!byCol[w.col]) byCol[w.col] = [];
    byCol[w.col].push(w);
  });
  Object.keys(byCol).forEach(function (col) {
    var rows = byCol[col].sort(function (a, b) { return a.row - b.row; });
    var run = [rows[0]];
    function flushRun() {
      if (!run.length) return;
      sheet.writeRange(col + run[0].row + ':' + col + run[run.length - 1].row,
        run.map(function (w) { return [w.value]; }));
      run = [];
    }
    for (var i = 1; i < rows.length; i++) {
      if (rows[i].row === run[run.length - 1].row + 1) run.push(rows[i]);
      else { flushRun(); run = [rows[i]]; }
    }
    flushRun();
  });
}

function eodSubmit_(payload, env) {
  var errors = eodValidateSubmit_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  var sheet = env.getDaySheet(payload.tab);
  if (!sheet) return { ok: false, error: 'Sheet tab "' + payload.tab + '" not found.' };
  var monthError = eodMonthCheck_(payload, sheet, env);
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

  // Device dropdown validation may list handsets only; clear it on
  // the device input block BEFORE writing (clear+retry per cell is
  // not enough in GAS without a flush). Payload is already validated.
  if (typeof sheet.clearValidations === 'function') {
    sheet.clearValidations('A39:C53');
  }
  eodWriteCells_(sheet, plan.writes);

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
  eodWriteCells_(sheet, prior.map(function (entry) {
    return { cell: entry.cell, value: entry.value === undefined ? '' : entry.value };
  }));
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
// Stock In columns (TEST sheet): A Date · B Invoice No · C Item ·
// D Qty · E Unit Lifting · F Total (formula) · G Commission
// (ERS 2.75% of lifting, formula; Master G2 sums column G) ·
// H Supplier · I StockInId (trace). The app's own append was A-F
// only; G/H/I are added here so commission lands where Master
// reads it and every row stays traceable/reversible by stockInId.
//
// Master Database columns: A Item · B Live Stock (=C-D) ·
// C Received (SUMIFS Stock In D) · D Sold (SUMIF daily tabs A/B) ·
// E Avg Lifting (weighted: SUMIFS Stock In F / C, 0 when C=0) ·
// F Fixed selling price (blank for devices: agent price) ·
// G Commission (SUMIFS Stock In G; 0 for non-ERS models) ·
// H Stock Value (=ROUND(B*E,2)).
function eodIsErsItem_(hit, item) {
  var code = eodClean_((hit && hit.code) || (item && item.code)).toUpperCase();
  var nameKey = eodNameKey_((hit && hit.sheetName) || eodStockItemName_(item));
  return code === 'ERS' || code.indexOf('ERS-') === 0
    || nameKey === 'ers' || nameKey.indexOf('ers') === 0;
}
function eodStockSheet_(env) {
  if (env && typeof env.getSheet === 'function') {
    var sheet = env.getSheet('Stock In');
    if (sheet) return sheet;
  }
  if (env && typeof env.getStockInSheet === 'function') {
    return env.getStockInSheet();
  }
  return null;
}
function eodMasterSheet_(env) {
  if (!env || typeof env.getSheet !== 'function') return null;
  return env.getSheet('Master Database') || env.getSheet('Master') || null;
}
function eodSheetValues_(sheet, maxRows, maxCols) {
  if (!sheet || typeof sheet.getAllValues !== 'function') return [];
  return sheet.getAllValues(maxRows || 1200, maxCols) || [];
}
function eodSheetFormulas_(sheet, maxRows, maxCols) {
  if (!sheet || typeof sheet.getAllFormulas !== 'function') return [];
  return sheet.getAllFormulas(maxRows || 1200, maxCols) || [];
}
function eodSheetCanWrite_(sheet) {
  return !!sheet && (typeof sheet.setValue === 'function'
    || typeof sheet.setFormula === 'function');
}
function eodSheetWriteValue_(sheet, cell, value) {
  if (typeof sheet.setValue === 'function') { sheet.setValue(cell, value); return; }
  sheet.setFormula(cell, value);
}
function eodSheetWriteFormula_(sheet, cell, formula) {
  if (typeof sheet.setFormula === 'function') { sheet.setFormula(cell, formula); return; }
  sheet.setValue(cell, formula);
}
// Daily tabs that actually exist in this workbook (Feb has 28):
// a sold formula referencing a missing tab would be #REF!.
function eodDailySheetNames_(env) {
  var names = [];
  if (env && typeof env.getAllSheets === 'function') {
    (env.getAllSheets() || []).forEach(function (entry) {
      var name = String(entry && entry.name);
      if (/^(?:[1-9]|[12]\d|3[01])$/.test(name)) names.push(name);
    });
  }
  if (!names.length && env) {
    for (var day = 1; day <= 31; day++) {
      var sheet = (typeof env.getSheet === 'function' && env.getSheet(String(day)))
        || (typeof env.getDaySheet === 'function' && env.getDaySheet(String(day)));
      if (sheet) names.push(String(day));
    }
  }
  return names.sort(function (a, b) { return Number(a) - Number(b); });
}
function eodMasterFormulas_(row, dailyNames) {
  var sold = (dailyNames || []).map(function (day) {
    return "SUMIF('" + day + "'!$A:$A,$A" + row + ",'" + day + "'!$B:$B)";
  }).join('+');
  return {
    liveStock: '=C' + row + '-D' + row,
    received: "=SUMIFS('Stock In'!$D:$D,'Stock In'!$C:$C,$A" + row + ')',
    sold: '=' + (sold || '0'),
    avgLifting: '=IF(C' + row + "=0,0,SUMIFS('Stock In'!$F:$F,"
      + "'Stock In'!$C:$C,$A" + row + ')/C' + row + ')',
    commission: "=SUMIFS('Stock In'!$G:$G,'Stock In'!$C:$C,$A" + row + ')',
    stockValue: '=ROUND(B' + row + '*E' + row + ',2)'
  };
}
// Next HND/ALO/DEV code: max numeric suffix for the prefix + 1,
// zero-padded to 3 (HND-001, ALO-003, DEV-010). Inactive rows
// count, and the candidate is checked against every code, so a
// retry or a hand-added row can never collide.
function eodNextModelCode_(registryRows, prefix) {
  var max = 0;
  var taken = {};
  (registryRows || []).forEach(function (row) {
    var code = eodClean_(row.code);
    taken[code.toLowerCase()] = true;
    var m = new RegExp('^' + prefix + '-(\\d+)$', 'i').exec(code);
    if (m) max = Math.max(max, Number(m[1]));
  });
  var next = max + 1;
  var candidate;
  do {
    var digits = String(next);
    while (digits.length < 3) digits = '0' + digits;
    candidate = prefix + '-' + digits;
    next++;
  } while (taken[candidate.toLowerCase()]);
  return candidate;
}
function eodFindRegistryRowAny_(registryRows, name) {
  var key = eodNameKey_(name);
  for (var i = 0; i < (registryRows || []).length; i++) {
    var row = registryRows[i];
    if (eodNameKey_(row.appName) === key
        || eodNameKey_(row.sheetName) === key) return row;
  }
  return null;
}
function eodFindMasterRow_(values, sheetName) {
  var key = eodNameKey_(sheetName);
  for (var i = 1; i < (values || []).length; i++) {
    if (key && eodNameKey_((values[i] || [])[0]) === key) return i + 1;
  }
  return 0;
}
// Existing Master row for an entry, matching sheet name first, then
// app/item name variants, so a variant row is reused (and aligned
// to the sheet name) instead of duplicated.
function eodFindMasterRowForEntry_(values, entry) {
  var names = [entry.hit.sheetName, entry.hit.appName,
    eodStockItemName_(entry.item)];
  for (var n = 0; n < names.length; n++) {
    if (!names[n]) continue;
    var row = eodFindMasterRow_(values, names[n]);
    if (row) return row;
  }
  return 0;
}
// First blank-A Master row that is safe to claim: B-H blank, or
// B-H holding item-row formulas (a prefilled expansion row). A
// blank-A row carrying hard-coded totals, or a SUM total formula,
// is skipped, never overwritten.
function eodFirstBlankMasterRow_(values, formulas) {
  var last = Math.max((values || []).length, (formulas || []).length);
  for (var row = 2; row <= last + 1; row++) {
    var valueRow = (values || [])[row - 1] || [];
    var formulaRow = (formulas || [])[row - 1] || [];
    if (eodClean_(valueRow[0])) continue;
    var safe = true;
    for (var col = 1; col <= 7; col++) {
      var formula = eodClean_(formulaRow[col]);
      if (formula) {
        if (/SUM\(/i.test(formula) && !/SUMIF/i.test(formula)) safe = false;
      } else if (eodClean_(valueRow[col]) !== '') {
        safe = false;
      }
    }
    if (safe) return row;
  }
  return last + 1;
}
function eodFirstBlankItemsRow_(values) {
  for (var row = 2; row <= (values || []).length + 1; row++) {
    var valueRow = (values || [])[row - 1] || [];
    var blank = true;
    for (var col = 0; col <= 7; col++) {
      if (eodClean_(valueRow[col]) !== '') blank = false;
    }
    if (blank) return row;
  }
  return (values || []).length + 1;
}
// Expected Master numbers computed from Stock In + daily sales
// (the same inputs the B-E formulas read), so the proof is exact
// even before Sheets recalculates or in Node mocks. Stock In F is
// a formula cell: use its value when numeric, else D*E.
function eodMasterMetrics_(env, stockSheet, sheetName, dailyNames) {
  var key = eodNameKey_(sheetName);
  // One Stock In scan + one A:B scan per daily tab per request,
  // shared by every entry proof. Re-scanning all 31 daily tabs
  // (120x30 each) for each model dominated Stock In latency.
  var cache = env && env._eodMetricsCache;
  if (!cache) {
    cache = { stock: {}, sold: {} };
    eodSheetValues_(stockSheet, 10000, 9).forEach(function (rowValues, i) {
      if (i === 0) return; // header
      var rowKey = eodNameKey_((rowValues || [])[2]);
      if (!rowKey) return;
      var bucket = cache.stock[rowKey]
        || (cache.stock[rowKey] = { received: 0, totalLifting: 0, commission: 0 });
      var qty = eodNum_(rowValues[3]);
      bucket.received += qty;
      bucket.totalLifting += typeof rowValues[5] === 'number'
        ? rowValues[5] : qty * eodNum_(rowValues[4]);
      bucket.commission += eodNum_(rowValues[6]);
    });
    (dailyNames || []).forEach(function (day) {
      var sheet = (typeof env.getSheet === 'function' && env.getSheet(day))
        || (typeof env.getDaySheet === 'function' && env.getDaySheet(day));
      eodSheetValues_(sheet, 120, 2).forEach(function (rowValues) {
        var rowKey = eodNameKey_((rowValues || [])[0]);
        if (rowKey) cache.sold[rowKey] = (cache.sold[rowKey] || 0)
          + eodNum_((rowValues || [])[1]);
      });
    });
    if (env) env._eodMetricsCache = cache;
  }
  var stock = cache.stock[key] || { received: 0, totalLifting: 0, commission: 0 };
  var received = stock.received;
  var totalLifting = stock.totalLifting;
  var commission = stock.commission;
  var sold = cache.sold[key] || 0;
  return {
    received: eodRound2_(received),
    sold: eodRound2_(sold),
    liveStock: eodRound2_(received - sold),
    totalLifting: eodRound2_(totalLifting),
    commission: eodRound2_(commission),
    avgLifting: received === 0 ? 0 : eodRound2_(totalLifting / received)
  };
}
function eodMasterProof_(entry, env, stockSheet, dailyNames) {
  if (!entry || entry.isErs || !entry.masterRow) return null;
  var metrics = eodMasterMetrics_(env, stockSheet,
    entry.hit.sheetName, dailyNames);
  var intended = eodMasterFormulas_(entry.masterRow, dailyNames);
  var master = eodMasterSheet_(env);
  var formulaRow = (master && typeof master.getValues === 'function'
    && typeof master.getFormula === 'function')
    ? [0,1,2,3,4,5,6,7].map(function (c) {
        return master.getFormula(eodColName_(c + 1) + entry.masterRow);
      })
    : eodSheetFormulas_(master, 1200, 8)[entry.masterRow - 1] || [];
  var valueRow = (master && typeof master.getValues === 'function')
    ? ((master.getValues('A' + entry.masterRow + ':H' + entry.masterRow) || [])[0] || [])
    : eodSheetValues_(master, 1200, 8)[entry.masterRow - 1] || [];
  function actual(colIndex, fallback) {
    var formula = eodClean_(formulaRow[colIndex]);
    if (formula) return formula;
    var value = valueRow[colIndex];
    if (typeof value === 'string' && value.charAt(0) === '=') return value;
    return fallback || '';
  }
  return {
    row: entry.masterRow,
    received: metrics.received,
    sold: metrics.sold,
    liveStock: metrics.liveStock,
    avgLifting: metrics.avgLifting,
    totalLifting: metrics.totalLifting,
    commission: metrics.commission,
    stockValue: eodRound2_(metrics.liveStock * metrics.avgLifting),
    createdModel: !!(entry.createdRegistry || entry.createdMaster),
    createdRegistry: !!entry.createdRegistry,
    createdMaster: !!entry.createdMaster,
    reactivatedRegistry: !!entry.reactivatedRegistry,
    code: entry.hit.code || '',
    category: entry.hit.category || (entry.categoryInfo
      ? entry.categoryInfo.label : ''),
    formulas: {
      liveStock: actual(1, entry.createdMaster ? intended.liveStock : ''),
      received: actual(2, entry.createdMaster ? intended.received : ''),
      sold: actual(3, entry.createdMaster ? intended.sold : ''),
      avgLifting: actual(4, intended.avgLifting),
      commission: actual(6, entry.createdMaster ? intended.commission : ''),
      stockValue: actual(7, entry.createdMaster ? intended.stockValue : '')
    }
  };
}
// Create/reactivate the Items row and create/ensure the Master row
// for one planned Stock In entry. Re-reads both sheets on every
// call, so a retry (or a second row for the same model in one
// payload) reuses what is already there and creates nothing twice.
// ERS is preserved untouched. Returns '' or an error message.
function eodEnsureStockModel_(entry, env, dailyNames) {
  if (entry.isErs) return '';
  if (entry.createRegistry) {
    var state = eodRegistryState_(env);
    if (!state.sheet) return 'Items tab not found. Nothing was written.';
    var activeHit = eodResolveItem_(state.rows.length ? state.rows : null, {
      name: eodStockItemName_(entry.item)
    });
    if (activeHit && activeHit.fromRegistry) {
      entry.hit = activeHit;
    } else {
      var inactive = eodFindRegistryRowAny_(state.rows,
        eodStockItemName_(entry.item));
      if (inactive) {
        // Known but inactive: reactivate the one row, never add a
        // duplicate. Exact names/code/fixed price are preserved.
        eodSheetWriteValue_(state.sheet, 'D' + inactive.row,
          entry.categoryInfo.label);
        eodSheetWriteValue_(state.sheet, 'E' + inactive.row, 'Stock In');
        eodSheetWriteValue_(state.sheet, 'G' + inactive.row, 0);
        eodSheetWriteValue_(state.sheet, 'H' + inactive.row, 'Yes');
        entry.hit = {
          code: inactive.code, sheetName: inactive.sheetName,
          appName: inactive.appName, category: entry.categoryInfo.label,
          fixedPrice: inactive.fixedPrice, fromRegistry: true,
          registryRow: inactive.row, liftingSource: 'Stock In'
        };
        entry.reactivatedRegistry = true;
      } else {
        var name = eodStockItemName_(entry.item);
        var code = eodNextModelCode_(state.rows, entry.categoryInfo.prefix);
        var rowValues = [code, name, name, entry.categoryInfo.label,
          'Stock In', '', 0, 'Yes'];
        var itemsRow = eodFirstBlankItemsRow_(state.values);
        if (itemsRow <= state.values.length
            || typeof state.sheet.appendRow !== 'function') {
          rowValues.forEach(function (value, col) {
            eodSheetWriteValue_(state.sheet,
              eodColName_(col + 1) + itemsRow, value);
          });
        } else {
          state.sheet.appendRow(rowValues);
        }
        entry.hit = {
          code: code, sheetName: name, appName: name,
          category: entry.categoryInfo.label, fixedPrice: 0,
          fromRegistry: true, registryRow: itemsRow,
          liftingSource: 'Stock In'
        };
        entry.createdRegistry = true;
      }
    }
  }
  var master = eodMasterSheet_(env);
  if (!master) return ''; // legacy adapter without Master access
  var values = eodSheetValues_(master, 1200, 8);
  var formulas = eodSheetFormulas_(master, 1200, 8);
  var masterRow = eodFindMasterRowForEntry_(values, entry);
  if (masterRow) {
    // Existing Master item (device or product): ensure E is the
    // weighted-average formula. Only this row; a hard-coded
    // lifting price in E is replaced. B/C/D/G/H formulas are
    // filled only when blank (never overwriting a value/formula),
    // F fixed price is preserved, and a variant A name is aligned
    // to the registry sheet name the SUMIFS/SUMIF formulas read.
    var rowFormulas = eodMasterFormulas_(masterRow, dailyNames);
    if (eodClean_((values[masterRow - 1] || [])[0])
        !== entry.hit.sheetName) {
      eodSheetWriteValue_(master, 'A' + masterRow, entry.hit.sheetName);
    }
    var fillBlank = [
      [1, 'B', rowFormulas.liveStock], [2, 'C', rowFormulas.received],
      [3, 'D', rowFormulas.sold], [6, 'G', rowFormulas.commission],
      [7, 'H', rowFormulas.stockValue]
    ];
    fillBlank.forEach(function (spec) {
      var hasFormula = eodClean_((formulas[masterRow - 1] || [])[spec[0]]);
      var hasValue = eodClean_((values[masterRow - 1] || [])[spec[0]]) !== '';
      if (!hasFormula && !hasValue) {
        eodSheetWriteFormula_(master, spec[1] + masterRow, spec[2]);
      }
    });
    var currentAvg = eodClean_((formulas[masterRow - 1] || [])[4]);
    if (eodNormalizeFormula_(currentAvg)
        !== eodNormalizeFormula_(rowFormulas.avgLifting)) {
      eodSheetWriteFormula_(master, 'E' + masterRow, rowFormulas.avgLifting);
    }
    entry.masterRow = masterRow;
    return '';
  }
  // No Master row yet: claim the first blank A row and write the
  // full B-H formula set (F fixed price blank, G commission 0 via
  // SUMIFS of Stock In G).
  var row = eodFirstBlankMasterRow_(values, formulas);
  var rowFormulas = eodMasterFormulas_(row, dailyNames);
  if (row <= Math.max(values.length, formulas.length)
      || typeof master.appendRow !== 'function') {
    eodSheetWriteValue_(master, 'A' + row, entry.hit.sheetName);
    eodSheetWriteFormula_(master, 'B' + row, rowFormulas.liveStock);
    eodSheetWriteFormula_(master, 'C' + row, rowFormulas.received);
    eodSheetWriteFormula_(master, 'D' + row, rowFormulas.sold);
    eodSheetWriteFormula_(master, 'E' + row, rowFormulas.avgLifting);
    eodSheetWriteValue_(master, 'F' + row, '');
    eodSheetWriteFormula_(master, 'G' + row, rowFormulas.commission);
    eodSheetWriteFormula_(master, 'H' + row, rowFormulas.stockValue);
    entry.masterRow = row;
  } else {
    var appended = master.appendRow([entry.hit.sheetName,
      rowFormulas.liveStock, rowFormulas.received, rowFormulas.sold,
      rowFormulas.avgLifting, '', rowFormulas.commission,
      rowFormulas.stockValue]);
    var appendedRow = (appended && typeof appended === 'number')
      ? appended : row;
    if (appendedRow !== row) {
      var fixed = eodMasterFormulas_(appendedRow, dailyNames);
      eodSheetWriteFormula_(master, 'B' + appendedRow, fixed.liveStock);
      eodSheetWriteFormula_(master, 'C' + appendedRow, fixed.received);
      eodSheetWriteFormula_(master, 'D' + appendedRow, fixed.sold);
      eodSheetWriteFormula_(master, 'E' + appendedRow, fixed.avgLifting);
      eodSheetWriteFormula_(master, 'G' + appendedRow, fixed.commission);
      eodSheetWriteFormula_(master, 'H' + appendedRow, fixed.stockValue);
    }
    entry.masterRow = appendedRow;
  }
  entry.createdMaster = true;
  return '';
}
// Resolve + preflight every Stock In entry before any write.
// Returns {entries, errors, dailyNames}; entries carry the
// registry hit, category, ERS flag and creation intent.
function eodPlanStockEntries_(payload, env) {
  var errors = [];
  var entries = [];
  var dailyNames = eodDailySheetNames_(env);
  var registryState = eodRegistryState_(env);
  var registry = registryState.rows.length ? registryState.rows : null;
  var master = eodMasterSheet_(env);
  var masterValues = master ? eodSheetValues_(master, 1200, 8) : [];
  eodStockItems_(payload).forEach(function (item) {
    var name = eodStockItemName_(item);
    var categoryInfo = eodNormalizeModelCategory_(
      eodStockModelCategoryRaw_(item));
    var hit = eodResolveItem_(registry, {
      code: item.code, name: name
    });
    if (!hit) {
      if (eodClean_(item.code)) {
        errors.push('Item not in Items registry: ' + eodClean_(item.code)
          + '. Add it to Items first. Nothing was written.');
        hit = { code: eodClean_(item.code), sheetName: name, appName: name,
          category: '', fromRegistry: false };
      } else {
        // Name-only item with no registry row writes under its own
        // name, as the app did; with a model category (or
        // isNewModel) it also gets its Items + Master rows below.
        hit = { code: '', sheetName: name, appName: name,
          category: categoryInfo ? categoryInfo.label : '',
          fromRegistry: false };
      }
    }
    var entry = {
      item: item, hit: hit, categoryInfo: categoryInfo,
      isNewModel: item.isNewModel,
      hasModelFields: eodStockHasModelFields_(item),
      isErs: eodIsErsItem_(hit, item),
      createRegistry: false, createdRegistry: false,
      createdMaster: false, reactivatedRegistry: false, masterRow: 0
    };
    if (entry.isErs && (item.isNewModel === true || categoryInfo)) {
      errors.push('Model category is for device models only: ' + name + '.');
    }
    // Auto-add intent (isNewModel) with a registry hit means the
    // model already exists (e.g. lifted on another phone): reuse
    // it, never error on the inferred category, never duplicate.
    if (hit.fromRegistry && categoryInfo && hit.category
        && item.isNewModel !== true) {
      var registryCategory = eodNormalizeModelCategory_(hit.category);
      if (!registryCategory
          || registryCategory.prefix !== categoryInfo.prefix) {
        errors.push('Model category does not match Items registry for '
          + name + ' (' + hit.category + '). Nothing was written.');
      }
    }
    entry.createRegistry = !entry.isErs && !hit.fromRegistry
      && (item.isNewModel === true || !!categoryInfo);
    if (entry.createRegistry && !registryState.sheet) {
      errors.push('Items tab not found. Nothing was written.');
    }
    if (entry.createRegistry && registryState.sheet
        && !eodSheetCanWrite_(registryState.sheet)
        && (typeof registryState.sheet.appendRow !== 'function'
          || eodFindRegistryRowAny_(registryState.rows, name))) {
      // Append-only can create a row but cannot reactivate one.
      errors.push('Items tab cannot be edited by this endpoint. '
        + 'Nothing was written.');
    }
    if (!entry.isErs && typeof env.getSheet === 'function' && !master) {
      errors.push('Master Database tab not found. Nothing was written.');
    }
    if (!entry.isErs && master && !eodSheetCanWrite_(master)) {
      errors.push('Master Database tab cannot be edited by this endpoint. '
        + 'Nothing was written.');
    }
    if (!entry.isErs && master
        && !eodFindMasterRowForEntry_(masterValues, entry)
        && !dailyNames.length) {
      errors.push('Daily tabs not found. Nothing was written.');
    }
    entries.push(entry);
  });
  return { entries: entries, errors: errors, dailyNames: dailyNames };
}
// Written-rows record from EOD Log, either dialect: v2 array of row
// objects, or the app script's single {row, item, qty, ...} object.
function eodStockWrittenRows_(logRow) {
  var parsed;
  try { parsed = JSON.parse((logRow && logRow[7]) || '[]'); }
  catch (ignored) { return null; }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && parsed.row) {
    return [{
      row: parsed.row, code: '', name: parsed.item || '',
      qty: parsed.qty, unitPrice: parsed.liftingPrice,
      invoice: parsed.invoice, legacy: true
    }];
  }
  return [];
}
function eodFindStockLog_(rows, modes, stockInId, result) {
  for (var i = 0; i < modes.length; i++) {
    var found = eodFindLog_(rows, modes[i], stockInId, result);
    if (found) return found;
  }
  return null;
}
// Proof rows for a duplicate retry: the logged rows, with Master
// formulas re-read/rebuilt (the log stores Master metrics/code/row
// without the long sold formula, to stay inside one log cell).
function eodStockDuplicateRows_(payload, env, stockSheet, loggedRows) {
  var dailyNames = eodDailySheetNames_(env);
  var planned = null;
  return (loggedRows || []).map(function (row, i) {
    var copy = {};
    Object.keys(row || {}).forEach(function (key) { copy[key] = row[key]; });
    if (!copy.master && stockSheet) {
      // Pre-model log row: best-effort current Master proof.
      try {
        if (!planned) planned = eodPlanStockEntries_(payload, env).entries;
        var entry = planned[i];
        if (entry && !entry.isErs) {
          var master = eodMasterSheet_(env);
          entry.masterRow = master
            ? eodFindMasterRowForEntry_(eodSheetValues_(master, 1200, 8), entry)
            : 0;
          copy.master = eodMasterProof_(entry, env, stockSheet, dailyNames);
        }
      } catch (ignored) { copy.master = null; }
    } else if (copy.master && copy.master.row
        && !(copy.master.formulas && copy.master.formulas.avgLifting)) {
      var intended = eodMasterFormulas_(copy.master.row, dailyNames);
      var masterSheet = eodMasterSheet_(env);
      var formulaRow = eodSheetFormulas_(masterSheet, 1200, 8)[copy.master.row - 1] || [];
      var valueRow = eodSheetValues_(masterSheet, 1200, 8)[copy.master.row - 1] || [];
      function actualFormula(colIndex, fallback) {
        var formula = eodClean_(formulaRow[colIndex]);
        if (formula) return formula;
        var value = valueRow[colIndex];
        if (typeof value === 'string' && value.charAt(0) === '=') return value;
        return fallback || '';
      }
      copy.master.formulas = {
        liveStock: actualFormula(1,
          copy.master.createdMaster ? intended.liveStock : ''),
        received: actualFormula(2,
          copy.master.createdMaster ? intended.received : ''),
        sold: actualFormula(3,
          copy.master.createdMaster ? intended.sold : ''),
        avgLifting: actualFormula(4, intended.avgLifting),
        commission: actualFormula(6,
          copy.master.createdMaster ? intended.commission : ''),
        stockValue: actualFormula(7,
          copy.master.createdMaster ? intended.stockValue : '')
      };
    }
    if (copy.master === undefined) copy.master = null;
    return copy;
  });
}
function eodStockProofTop_(proofRows) {
  var masters = (proofRows || []).map(function (row) {
    return row.master || null;
  });
  return {
    master: masters.length ? masters[0] : null,
    masters: masters
  };
}
// Backup, formula repair, then Items/Master ensure — in that order,
// before the Stock In append. Returns {backup, repair} or {error}.
function eodStockPrepare_(payload, env, logSheet, entries, dailyNames, stockSheet, stockValues) {
  var backup = '';
  try {
    backup = env.backupOnce(payload) || '';
  } catch (err) {
    return { error: 'Workbook backup failed. Nothing was written.' };
  }
  // No grid repair scan on Stock In: eodEnsureStockModel_ already
  // repairs the exact Master row (blank B/C/D/G/H + weighted E),
  // and the Stock In row writes its own F/G formulas. Scanning
  // Master+Stock In grids (1000+ rows x 30 cols, values+formulas)
  // was the Stock In latency. Full repair runs on Final Submit.
  var repair = { repairs: [], checked: [], skipped: [] };
  // Targeted F-total hole repair from already-read rows only.
  if (stockSheet && stockValues) {
    stockValues.forEach(function (rowValues, i) {
      if (i === 0) return;
      var hasData = eodClean_((rowValues || [])[2])
        && eodClean_((rowValues || [])[3]) !== ''
        && eodClean_((rowValues || [])[4]) !== '';
      var fBlank = eodClean_((rowValues || [])[5]) === '';
      if (!hasData || !fBlank) return;
      var cell = 'F' + (i + 1);
      var existing = typeof stockSheet.getFormula === 'function'
        ? stockSheet.getFormula(cell) : '';
      if (existing) return;
      var formula = '=ROUND(D' + (i + 1) + '*E' + (i + 1) + ',2)';
      eodSheetWriteFormula_(stockSheet, cell, formula);
      repair.repairs.push({ sheet: 'Stock In', cell: cell, prior: '', formula: formula });
    });
    if (repair.repairs.length) {
      repair.checked.push('Stock In');
      eodLogRepair_(logSheet, env, payload.stockInId, payload.date,
        'Stock In', eodStockBy_(payload), repair);
    }
  }
  for (var i = 0; i < entries.length; i++) {
    var ensureError = eodEnsureStockModel_(entries[i], env, dailyNames);
    if (ensureError) return { error: ensureError };
  }
  return { backup: backup, repair: repair };
}
function eodStockCreatedNote_(entries) {
  var notes = [];
  entries.forEach(function (entry) {
    var master = entry.masterRow ? ', Master row ' + entry.masterRow : '';
    if (entry.createdRegistry) {
      notes.push('Created model ' + entry.hit.code + ' '
        + entry.hit.sheetName + ' (' + entry.hit.category + ')' + master + '.');
    } else if (entry.reactivatedRegistry) {
      notes.push('Reactivated model ' + entry.hit.code + ' '
        + entry.hit.sheetName + master + '.');
    } else if (entry.createdMaster) {
      notes.push('Created Master row ' + entry.masterRow + ' for '
        + entry.hit.sheetName
        + (entry.hit.code ? ' (' + entry.hit.code + ')' : '') + '.');
    }
  });
  return notes.join(' ');
}

function eodStockIn_(payload, env) {
  var errors = eodValidateStockIn_(payload);
  if (errors.length) return { ok: false, error: errors[0] };
  var stockSheet = eodStockSheet_(env);
  if (!stockSheet) return { ok: false, error: 'Stock In tab not found.' };
  // Wrong-month workbook guard: G70 formula DATE + title fallback.
  var monthError = eodMonthCheck_(payload, null, env);
  if (monthError) return { ok: false, error: monthError };
  var logSheet = env.getLogSheet(true);
  var rows = eodLogRows_(logSheet);
  var hash = eodStockHash_(payload);
  var existing = eodFindStockLog_(rows, ['stockIn', 'stock-in'],
    payload.stockInId, 'written');
  if (existing) {
    if (existing[5] !== hash) {
      return { ok: false, error: 'Stock In ID already used with different rows.' };
    }
    var dupRows = eodStockDuplicateRows_(payload, env, stockSheet,
      eodStockWrittenRows_(existing) || []);
    var dupTop = eodStockProofTop_(dupRows);
    return {
      ok: true, duplicate: true, stockInId: payload.stockInId,
      row: dupRows.length ? dupRows[0].row : 0,
      rows: dupRows, master: dupTop.master, masters: dupTop.masters,
      hash: hash, backup: '', repairs: 0
    };
  }

  var plan = eodPlanStockEntries_(payload, env);
  if (plan.errors.length) return { ok: false, error: plan.errors[0] };
  var entries = plan.entries;
  var dailyNames = plan.dailyNames;

  // Partial-failure duplicate safety: Stock In rows already carry
  // this stockInId in column I but the EOD Log row never landed.
  // Matching rows are completed (Items/Master ensured, log written)
  // and returned as duplicate; nothing is appended twice.
  var stockValuesBefore = eodSheetValues_(stockSheet, 10000, 9);
  var markedRows = [];
  stockValuesBefore.forEach(function (rowValues, i) {
    if (eodClean_((rowValues || [])[8]) === payload.stockInId) {
      markedRows.push({ row: i + 1, values: rowValues });
    }
  });
  if (markedRows.length) {
    var matches = markedRows.length === entries.length
      && markedRows.every(function (marked, i) {
        var entry = entries[i];
        return eodNameKey_(marked.values[2])
            === eodNameKey_(entry.hit.sheetName)
          && eodNum_(marked.values[3]) === eodNum_(entry.item.qty)
          && eodRound2_(marked.values[4])
            === eodStockUnitPrice_(entry.item)
          && eodUnsafeText_(marked.values[1])
            === eodClean_(entry.item.invoice);
      });
    if (!matches) {
      return { ok: false, error: 'Stock In ID already used with different rows.' };
    }
    var recovered = eodStockPrepare_(payload, env, logSheet, entries,
      dailyNames, stockSheet, stockValuesBefore);
    if (recovered.error) return { ok: false, error: recovered.error };
    var recoveredRows = markedRows.map(function (marked, i) {
      var entry = entries[i];
      var qty = eodNum_(entry.item.qty);
      var unitPrice = eodStockUnitPrice_(entry.item);
      return {
        row: marked.row, code: entry.hit.code, name: entry.hit.sheetName,
        qty: qty, unitPrice: unitPrice,
        total: eodRound2_(qty * unitPrice),
        commission: entry.isErs
          ? eodRound2_(qty * unitPrice * EOD_ERS_COMMISSION_RATE) : 0,
        invoice: eodClean_(entry.item.invoice),
        supplier: eodClean_(entry.item.supplier),
        totalCell: 'F' + marked.row,
        commissionCell: entry.isErs ? 'G' + marked.row : '',
        master: eodMasterProof_(entry, env, stockSheet, dailyNames)
      };
    });
    logSheet.appendRow([
      env.nowIso(), 'stockIn', payload.stockInId, payload.date, 'Stock In',
      hash, eodStockBy_(payload).slice(0, 80),
      JSON.stringify(eodStockLogRows_(recoveredRows)), 'written',
      'Recovered duplicate Stock In. ' + eodStockCreatedNote_(entries)
    ]);
    var recoveredTop = eodStockProofTop_(recoveredRows);
    return {
      ok: true, duplicate: true, stockInId: payload.stockInId,
      row: recoveredRows.length ? recoveredRows[0].row : 0,
      rows: recoveredRows, master: recoveredTop.master,
      masters: recoveredTop.masters, hash: hash,
      backup: recovered.backup, repairs: recovered.repair.repairs.length
    };
  }

  var prepared = eodStockPrepare_(payload, env, logSheet, entries,
    dailyNames, stockSheet, stockValuesBefore);
  if (prepared.error) return { ok: false, error: prepared.error };
  var backup = prepared.backup;
  var repair = prepared.repair;

  var parts = payload.dateKey.split('-');
  var dateValue = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  var writtenRows = [];
  entries.forEach(function (entry) {
    var stockItem = entry.item;
    var qty = eodNum_(stockItem.qty);
    var unitPrice = eodStockUnitPrice_(stockItem);
    var isErs = entry.isErs;
    // First truly blank data row after the data block. Stock In
    // F/G formulas are pre-filled hundreds of rows past the data
    // (TEST: data to row 201, F formulas to row 1048), and GAS
    // appendRow() lands after the last formula cell (row 1049) —
    // so write the row directly instead of appending. A blank
    // row only counts when the next 20 rows are also data-blank,
    // so small historical gaps inside the data are not filled.
    var valuesBefore = stockValuesBefore;
    var isDataRow = function (rowValues) {
      return [0, 1, 2, 3, 4, 7, 8].some(function (col) {
        return eodClean_((rowValues || [])[col]) !== '';
      });
    };
    var nextRow = valuesBefore.length + 1;
    for (var r = 1; r < valuesBefore.length; r++) {
      if (isDataRow(valuesBefore[r])) continue;
      var tailBlank = true;
      for (var t = r + 1; t < Math.min(r + 21, valuesBefore.length); t++) {
        if (isDataRow(valuesBefore[t])) { tailBlank = false; break; }
      }
      if (tailBlank) { nextRow = r + 1; break; }
    }
    var commission = isErs
      ? eodRound2_(qty * unitPrice * EOD_ERS_COMMISSION_RATE) : 0;
    var rowValues = [
      dateValue, eodSafeText_(stockItem.invoice || ''), entry.hit.sheetName,
      qty, unitPrice,
      '=ROUND(D' + nextRow + '*E' + nextRow + ',2)',
      isErs
        ? '=ROUND(D' + nextRow + '*E' + nextRow + '*'
          + EOD_ERS_COMMISSION_RATE + ',2)'
        : '',
      eodSafeText_(stockItem.supplier || ''),
      payload.stockInId
    ];
    if (typeof stockSheet.writeRow === 'function') {
      stockSheet.writeRow(nextRow, rowValues);
    } else {
      rowValues.forEach(function (value, col) {
        var a1 = String.fromCharCode(65 + col) + nextRow;
        if ((col === 5 || col === 6) && value
          && typeof stockSheet.setFormula === 'function') {
          stockSheet.setFormula(a1, value);
        } else {
          stockSheet.setValue(a1, value);
        }
      });
    }
    while (stockValuesBefore.length < nextRow) stockValuesBefore.push([]);
    stockValuesBefore[nextRow - 1] = rowValues.slice();
    var rowNum = nextRow;
    writtenRows.push({
      entry: entry,
      row: rowNum, code: entry.hit.code, name: entry.hit.sheetName,
      qty: qty, unitPrice: unitPrice,
      total: eodRound2_(qty * unitPrice), commission: commission,
      invoice: eodClean_(stockItem.invoice),
      supplier: eodClean_(stockItem.supplier),
      totalCell: 'F' + rowNum,
      commissionCell: isErs ? 'G' + rowNum : ''
    });
  });

  // Read-back proof (total/commission are formula cells; the proof
  // carries their computed values, name/qty/price/invoice/id are
  // read back from the sheet). Master proof is computed from
  // Stock In + daily sales after the append, so received/live/avg
  // already include this receipt.
  var proofRows = writtenRows.map(function (written) {
    // Read back only the written row, not the whole Stock In grid.
    var rowValues = typeof stockSheet.getValues === 'function'
      ? ((stockSheet.getValues(
        'A' + written.row + ':I' + written.row) || [])[0] || [])
      : (stockValuesBefore[written.row - 1] || []);
    var proof = {
      row: written.row, code: written.code,
      name: eodClean_(rowValues[2]), qty: eodNum_(rowValues[3]),
      unitPrice: eodRound2_(rowValues[4]),
      total: written.total, commission: written.commission,
      invoice: eodUnsafeText_(rowValues[1]),
      supplier: eodUnsafeText_(rowValues[7]),
      stockInId: eodClean_(rowValues[8]),
      totalCell: written.totalCell, commissionCell: written.commissionCell,
      master: eodMasterProof_(written.entry, env, stockSheet, dailyNames)
    };
    if (written.entry.hasModelFields) {
      proof.isNewModel = written.entry.isNewModel;
      proof.modelCategory = written.entry.categoryInfo
        ? written.entry.categoryInfo.label : '';
    }
    return proof;
  });
  var createdNote = eodStockCreatedNote_(entries);
  logSheet.appendRow([
    env.nowIso(), 'stockIn', payload.stockInId, payload.date, 'Stock In',
    hash, eodStockBy_(payload).slice(0, 80),
    JSON.stringify(eodStockLogRows_(proofRows)), 'written',
    (backup ? 'Backup: ' + backup + ' ' : '')
      + writtenRows.length + ' Stock In row(s).'
      + (createdNote ? ' ' + createdNote : '')
      + (repair.repairs.length
        ? ' Repaired ' + repair.repairs.length + ' formula(s).' : '')
  ]);
  var top = eodStockProofTop_(proofRows);
  return {
    ok: true, duplicate: false, stockInId: payload.stockInId,
    row: proofRows.length ? proofRows[0].row : 0,
    rows: proofRows, master: top.master, masters: top.masters,
    hash: hash, backup: backup,
    repairs: repair.repairs.length
  };
}
// Log copy of proof rows: Master formulas stripped (the sold
// formula alone is ~1.5k chars; 50 rows would overflow the log
// cell). Duplicate proof rebuilds formulas from the Master row.
function eodStockLogRows_(proofRows) {
  return (proofRows || []).map(function (row) {
    var copy = {};
    Object.keys(row || {}).forEach(function (key) {
      if (key !== 'master') copy[key] = row[key];
    });
    if (row.master) {
      var master = {};
      Object.keys(row.master).forEach(function (key) {
        if (key !== 'formulas') master[key] = row.master[key];
      });
      copy.master = master;
    } else {
      copy.master = null;
    }
    return copy;
  });
}

function eodStockInReversal_(payload, env) {
  if (!payload || (payload.v !== 1 && payload.v !== 2)
      || eodStockMode_(payload) !== 'stockInReversal'
      || !(/^(stock_\d{4}-\d{2}-\d{2}_\d+_[0-9a-f]{8}|stockin_\d{4}-\d{2}-\d{2}_[0-9a-f]{12})$/
        .test(payload.stockInId || ''))) {
    return { ok: false, error: 'Invalid payload.' };
  }
  if (!EOD_STOCK_ROLES[eodStockRole_(payload)]) {
    return { ok: false, error: 'Stock In is Admin, Manager or Owner only.' };
  }
  var logSheet = env.getLogSheet(false);
  var rows = eodLogRows_(logSheet);
  var submitted = eodFindStockLog_(rows, ['stockIn', 'stock-in'],
    payload.stockInId, 'written');
  var submittedRows = submitted
    ? eodStockDuplicateRows_(payload, env, eodStockSheet_(env),
      eodStockWrittenRows_(submitted) || [])
    : [];
  var keptTop = eodStockProofTop_(submittedRows);
  var keptRegistry = submittedRows.some(function (row) {
    return row.master && (row.master.createdRegistry
      || row.master.reactivatedRegistry || row.master.code);
  });
  var keptMaster = submittedRows.some(function (row) {
    return row.master && row.master.row;
  });
  if (eodFindStockLog_(rows, ['stockInReversal', 'stock-in-reversal'],
      payload.stockInId, 'reversed')) {
    return {
      ok: true, duplicate: true, stockInId: payload.stockInId, blanked: 0,
      master: keptTop.master, masters: keptTop.masters,
      keptRegistry: keptRegistry, keptMaster: keptMaster
    };
  }
  if (!submitted) {
    return {
      ok: true, notFound: true, stockInId: payload.stockInId, blanked: 0,
      master: null, masters: [], keptRegistry: false, keptMaster: false
    };
  }
  var stockSheet = eodStockSheet_(env);
  if (!stockSheet) return { ok: false, error: 'Stock In tab not found.' };
  var writtenRows = eodStockWrittenRows_(submitted);
  if (!writtenRows) {
    return { ok: false, error: 'Stock In record in EOD Log is unreadable. Nothing was changed.' };
  }
  if (typeof stockSheet.setValue !== 'function') {
    return { ok: false, error: 'Stock In tab cannot be edited by this endpoint.' };
  }
  var values = stockSheet.getAllValues(10000, 9);
  var blanked = 0;
  writtenRows.forEach(function (written) {
    var rowValues = values[written.row - 1] || [];
    // Only blank rows still carrying this stockInId marker (column
    // I); legacy app rows have no marker, so their recorded
    // invoice + item must still match instead.
    var marked = eodClean_(rowValues[8]) === payload.stockInId;
    var legacyMatch = written.legacy
      && eodUnsafeText_(rowValues[1]) === eodClean_(written.invoice)
      && eodClean_(rowValues[2]) === eodClean_(written.name);
    if (!marked && !legacyMatch) return;
    ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'].forEach(function (col) {
      stockSheet.setValue(col + written.row, '');
    });
    blanked++;
  });
  // Reversal blanks Stock In only. The Items registry row and the
  // Master row stay, so the model remains searchable and a later
  // Stock In reuses them (received/avg recompute without the
  // blanked receipt).
  var keptNote = (keptRegistry || keptMaster)
    ? 'Items/Master kept.' : '';
  logSheet.appendRow([
    env.nowIso(), 'stockInReversal', payload.stockInId, payload.date || '',
    'Stock In', submitted[5] || '', eodStockBy_(payload).slice(0, 80),
    JSON.stringify(writtenRows), 'reversed',
    [eodClean_(payload.reason).slice(0, 120), keptNote]
      .filter(Boolean).join(' ')
  ]);
  return {
    ok: true, duplicate: false, stockInId: payload.stockInId,
    blanked: blanked, master: keptTop.master, masters: keptTop.masters,
    keptRegistry: keptRegistry, keptMaster: keptMaster
  };
}

// ---- Google Apps Script adapter -------------------------------------------------------

function eodGasSheet_(sheet) {
  // A validated endpoint write must not die on strict data
  // validation (device dropdowns list handset models only, so
  // Pocket Router / Modem / Alo writes throw). Clear validation
  // on that one cell and retry once; manual entry elsewhere
  // keeps its validation.
  function writeCell(a1, apply) {
    var range = sheet.getRange(a1);
    try {
      apply(range);
    } catch (err) {
      range.clearDataValidations();
      SpreadsheetApp.flush();
      apply(range);
    }
  }
  return {
    getValues: function (a1) { return sheet.getRange(a1).getValues(); },
    getValue: function (a1) { return sheet.getRange(a1).getValue(); },
    getFormula: function (a1) { return sheet.getRange(a1).getFormula(); },
    setValue: function (a1, value) {
      writeCell(a1, function (range) { range.setValue(value); });
    },
    setFormula: function (a1, formula) {
      writeCell(a1, function (range) { range.setFormula(formula); });
    },
    getAllValues: function (maxRows, maxCols) {
      // Used range only, narrow columns: the old 1000x30 grid on
      // every scan (log/registry/master/stock/daily) was the main
      // submit latency. Callers pass the columns they actually read.
      var rows = Math.min(sheet.getMaxRows(), maxRows || 1200,
        Math.max(sheet.getLastRow(), 1));
      var cols = Math.min(sheet.getMaxColumns(), maxCols || 20,
        Math.max(sheet.getLastColumn(), 1));
      return sheet.getRange(1, 1, rows, cols).getValues();
    },
    getAllFormulas: function (maxRows, maxCols) {
      var rows = Math.min(sheet.getMaxRows(), maxRows || 1200,
        Math.max(sheet.getLastRow(), 1));
      var cols = Math.min(sheet.getMaxColumns(), maxCols || 20,
        Math.max(sheet.getLastColumn(), 1));
      return sheet.getRange(1, 1, rows, cols).getFormulas();
    },
    writeRange: function (a1, values) {
      var range = sheet.getRange(a1);
      try {
        range.setValues(values);
      } catch (err) {
        range.clearDataValidations();
        SpreadsheetApp.flush();
        range.setValues(values);
      }
    },
    clearValidations: function (a1) {
      sheet.getRange(a1).clearDataValidations();
      SpreadsheetApp.flush();
    },
    appendRow: function (row) {
      sheet.appendRow(row);
      return sheet.getLastRow();
    },
    writeRow: function (rowNum, row) {
      var range = sheet.getRange(rowNum, 1, 1, row.length);
      try {
        range.setValues([row]);
      } catch (err) {
        range.clearDataValidations();
        SpreadsheetApp.flush();
        range.setValues([row]);
      }
      return rowNum;
    }
  };
}

// Central endpoint: ONE deployment routes every month workbook.
// Registry lives in Script Properties MONTH_WORKBOOKS (JSON
// {"2026-12":"<fileId>",...}); the bound workbook registers itself
// on first use. Month create adds the new workbook, so no new
// deployment or secret is ever needed for a new month.
function eodMonthRegistry_(props) {
  try {
    var parsed = JSON.parse(props.getProperty('MONTH_WORKBOOKS') || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) { return {}; }
}
function eodRegisterMonth_(props, monthKey, fileId) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey || '') || !fileId) return;
  var registry = eodMonthRegistry_(props);
  if (registry[monthKey] === fileId) return;
  registry[monthKey] = fileId;
  props.setProperty('MONTH_WORKBOOKS', JSON.stringify(registry));
}
function eodPayloadMonthKey_(payload) {
  if (!payload) return '';
  var action = eodClean_(payload.action || payload.mode);
  if (action === 'monthShare') return eodClean_(payload.monthKey);
  if (action === 'monthConnect' || action === 'monthRepair') return eodClean_(payload.fromMonthKey);
  if (action === 'monthRollover' || action === 'monthStatus') {
    return eodClean_(payload.fromMonthKey);
  }
  // App sends the Active workbook as targetMonthKey. Route there,
  // and eodExecute_ rejects a date outside that month, so a
  // rollback can never silently write the other month's sheet.
  var target = eodClean_(payload.targetMonthKey);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(target)) return target;
  var dateKey = eodClean_(payload.dateKey || payload.date);
  var m = /^(\d{4}-\d{2})-\d{2}/.exec(dateKey);
  return m ? m[1] : '';
}
function eodShowDailyTabs_(ss) {
  var shown = 0;
  ss.getSheets().forEach(function (sheet) {
    if (!/^(?:[1-9]|[12]\d|3[01])$/.test(sheet.getName())) return;
    if (sheet.isSheetHidden()) { sheet.showSheet(); shown++; }
  });
  if (shown) SpreadsheetApp.flush();
  return shown;
}
function eodGasEnv_(payload) {
  var props = PropertiesService.getScriptProperties();
  var active = SpreadsheetApp.getActiveSpreadsheet();
  var registry = eodMonthRegistry_(props);
  var wantKey = eodPayloadMonthKey_(payload);
  var ss = active;
  if (wantKey && registry[wantKey] && registry[wantKey] !== active.getId()) {
    ss = SpreadsheetApp.openById(registry[wantKey]);
  }
  // Self-register the bound workbook under its own month.
  var activeKey = '';
  var dayOne = active.getSheetByName('1');
  if (dayOne) {
    var f = dayOne.getRange('G70').getFormula() || '';
    var fm = /DATE\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,/i.exec(f);
    if (fm) activeKey = fm[1] + '-' + ('0' + fm[2]).slice(-2);
  }
  if (activeKey) eodRegisterMonth_(props, activeKey, active.getId());
  var workbookMonthCache = null;
  var serviceUrl = '';
  try { serviceUrl = ScriptApp.getService().getUrl() || ''; } catch (ignored) {}
  var deploymentMatch = /\/macros\/s\/([A-Za-z0-9_-]+)\/exec/.exec(serviceUrl);
  return {
    secret: props.getProperty('EOD_SHARED_SECRET') || '',
    scriptInfo: {
      boundWorkbookName: active.getName(),
      deploymentId: deploymentMatch ? deploymentMatch[1] : ''
    },
    nowIso: function () { return new Date().toISOString(); },
    showDailyTabs: function () { return eodShowDailyTabs_(ss); },
    repairProtection: function () {
      return typeof mtRepairWorkbookProtection_ === 'function'
        ? mtRepairWorkbookProtection_(ss) : false;
    },
    getDaySheet: function (tab) {
      var sheet = ss.getSheetByName(String(tab));
      return sheet ? eodGasSheet_(sheet) : null;
    },
    getSheet: function (name) {
      var sheet = ss.getSheetByName(String(name));
      return sheet ? eodGasSheet_(sheet) : null;
    },
    getStockInSheet: function () {
      var sheet = ss.getSheetByName('Stock In');
      return sheet ? eodGasSheet_(sheet) : null;
    },
    getWorkbookName: function () { return ss.getName(); },
    getWorkbookMonthKey: function () {
      if (workbookMonthCache !== null) return workbookMonthCache;
      workbookMonthCache = '';
      var sheet = ss.getSheetByName('1');
      if (!sheet) return workbookMonthCache;
      var formula = sheet.getRange('G70').getFormula() || '';
      var match = /DATE\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,/i.exec(formula);
      if (!match) return workbookMonthCache;
      var month = Number(match[2]);
      if (month < 1 || month > 12) return workbookMonthCache;
      workbookMonthCache = match[1] + '-' + (month < 10 ? '0' : '') + month;
      return workbookMonthCache;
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
    monthRollover: function (year, month, payload) {
      if (typeof mtMonthRolloverFromApp_ !== 'function') return null;
      var result = mtMonthRolloverFromApp_(year, month,
        eodClean_(payload && (payload.by
          || (payload.actor && payload.actor.name))).slice(0, 80), ss);
      if (result && result.ok && result.url) {
        var idm = /\/d\/([A-Za-z0-9_-]+)/.exec(result.url);
        if (idm) eodRegisterMonth_(props,
          year + '-' + ('0' + month).slice(-2), idm[1]);
      }
      return result;
    },
    monthRepair: function (year, month, payload) {
      if (typeof mtRepairMonthFromApp_ !== 'function') return null;
      var result = mtRepairMonthFromApp_(year, month,
        eodClean_(payload && (payload.by
          || (payload.actor && payload.actor.name))).slice(0, 80), ss);
      if (result && result.ok && result.url) {
        var idm = /\/d\/([A-Za-z0-9_-]+)/.exec(result.url);
        if (idm) eodRegisterMonth_(props,
          year + '-' + ('0' + month).slice(-2), idm[1]);
      }
      return result;
    },
    monthStatus: function (year, month) {
      if (typeof mtMonthStatus_ !== 'function') return null;
      var result = mtMonthStatus_(year, month, ss);
      if (result && result.ok && result.url) {
        var idm = /\/d\/([A-Za-z0-9_-]+)/.exec(result.url);
        if (idm) eodRegisterMonth_(props,
          year + '-' + ('0' + month).slice(-2), idm[1]);
      }
      return result;
    },
    monthStatusProbe: function (year, month) {
      if (typeof mtMonthProbe_ !== 'function') return null;
      return mtMonthProbe_(year, month, ss);
    },
    monthConnect: function (sourceMonthKey) {
      var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      var parts = String(sourceMonthKey).split('-');
      var targetName = names[Number(parts[1]) - 1] + ' ' + parts[0];
      var files = DriveApp.getFilesByName(targetName);
      var valid = [];
      while (files.hasNext()) {
        var candidate = files.next();
        if (candidate.isTrashed() || candidate.getName() !== targetName) continue;
        try {
          var candidateSs = SpreadsheetApp.openById(candidate.getId());
          var dayOne = candidateSs.getSheetByName('1');
          var formula = dayOne ? dayOne.getRange('G70').getFormula() || '' : '';
          var fm = /DATE\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,/i.exec(formula);
          var key = fm ? fm[1] + '-' + ('0' + fm[2]).slice(-2) : '';
          if (key === sourceMonthKey
              && candidateSs.getSheetByName('31')
              && candidateSs.getSheetByName('Master Database')
              && candidateSs.getSheetByName('Stock In')
              && candidateSs.getSheetByName('Items')) {
            valid.push({ file: candidate, ss: candidateSs });
          }
        } catch (ignored) { /* unreadable candidate is not valid */ }
      }
      if (valid.length !== 1) {
        return { connected: false, error: valid.length
          ? 'More than one ' + targetName + ' sheet found. Nothing changed.'
          : targetName + ' sheet not found or not ready. Nothing changed.' };
      }
      eodRegisterMonth_(props, sourceMonthKey, valid[0].file.getId());
      return { connected: true, targetName: targetName, url: valid[0].file.getUrl() };
    },
    monthShare: function (monthKey, recipientKey, recipient) {
      var registryNow = eodMonthRegistry_(props);
      var file = null;
      if (registryNow[monthKey]) {
        file = DriveApp.getFileById(registryNow[monthKey]);
      } else if (activeKey === monthKey) {
        file = DriveApp.getFileById(active.getId());
      } else {
        var names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
          'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        var parts = String(monthKey).split('-');
        var targetName = names[Number(parts[1]) - 1] + ' ' + parts[0];
        var files = DriveApp.getFilesByName(targetName);
        while (files.hasNext()) {
          var candidate = files.next();
          if (!candidate.isTrashed()) { file = candidate; break; }
        }
        if (file) eodRegisterMonth_(props, monthKey, file.getId());
      }
      if (!file) throw new Error('Month sheet not found.');
      if (recipient.permission === 'editor') {
        file.addEditor(recipient.email);
      } else {
        // Exact Viewer: remove Editor first if present.
        var wasEditor = file.getEditors().some(function (user) {
          return eodClean_(user.getEmail()).toLowerCase()
            === recipient.email.toLowerCase();
        });
        if (wasEditor) file.removeEditor(recipient.email);
        file.addViewer(recipient.email);
      }
      SpreadsheetApp.flush();
      return {
        targetName: file.getName(),
        url: file.getUrl(),
        editors: file.getEditors().map(function (u) { return u.getEmail(); }),
        viewers: file.getViewers().map(function (u) { return u.getEmail(); })
      };
    },
    backupOnce: function (payload) {
      var backupKey = 'EOD_BACKUP_' + ss.getId();
      if (props.getProperty(backupKey)) return '';
      var name = ss.getName() + ' — backup before EOD ' + payload.dateKey;
      // Reuse an existing backup copy instead of copying the whole
      // workbook again (the copy was minutes of submit latency).
      var existing = DriveApp.getFilesByName(name);
      while (existing.hasNext()) {
        var found = existing.next();
        if (!found.isTrashed()) {
          props.setProperty(backupKey, found.getId());
          return '';
        }
      }
      var copy = DriveApp.getFileById(ss.getId()).makeCopy(name);
      props.setProperty(backupKey, copy.getId());
      return name;
    }
  };
}

// Specific, short endpoint error for the app. Never echoes the
// secret or payload: long token-like strings are stripped.
function eodEndpointError_(err) {
  var message = eodClean_(err && err.message ? err.message : err)
    .replace(/[A-Za-z0-9_\-]{24,}/g, '[hidden]')
    .slice(0, 160);
  return 'Sheet write failed: ' + (message || 'unknown error')
    + '. Nothing was confirmed. Day stays locked; retry is safe.';
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var result;
  try {
    lock.waitLock(30000);
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    result = eodExecute_(payload, eodGasEnv_(payload));
    if (result && typeof result === 'object' && !result.scriptVersion) result.scriptVersion = EOD_SCRIPT_VERSION;
  } catch (err) {
    result = { ok: false, error: eodEndpointError_(err) };
  } finally {
    try { lock.releaseLock(); } catch (ignored) { /* lock already released */ }
  }
  return ContentService
    .createTextOutput(JSON.stringify(result))
    .setMimeType(ContentService.MimeType.JSON);
}
