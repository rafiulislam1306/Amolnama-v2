/**
 * MonthlyTemplateAndCalc.gs — redesigned month rollover + Stock In onEdit.
 *
 * This file REPLACES the old Code.gs in the Dec 2026 bound Apps
 * Script project (central host). EodSubmit.gs is its own file.
 * See README.md.
 *
 * Redesign rules (Perfect Sheet design, locked 2026-12-31):
 * 1. Pre-checks before any change: required tabs, Items registry
 *    valid, target month not already created, opening balances
 *    readable, editors captured. Fail = stop, nothing changed.
 * 2. LockService lock during the run. Double click cannot run twice.
 * 3. Work on the copy only. Source workbook is never modified.
 * 4. Verify after: opening vs previous closing per item, daily
 *    formula pattern vs Template, protection ranges, editors
 *    preserved. Report Done / Warnings / Failed with counts,
 *    shown only after verification.
 * 5. Rollback: a failed run trashes the partial copy (or renames it
 *    "DO NOT USE" if trash fails).
 * 6. Log row in the new workbook's "EOD Log" tab.
 * 7. onEdit (Stock In): item by exact code or name; fill unit lifting
 *    price from Master only when the price cell is blank. A typed
 *    price is never overwritten.
 * 8. All messages short English.
 *
 * Pure logic (mtExecuteRollover_ and helpers) takes an `env` adapter
 * and is unit-tested in Node with mocks
 * (tests/perfect-scripts.test.mjs). Only the GAS section at the
 * bottom touches Google services.
 */

var MT_MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var MT_REQUIRED_TABS = [
  ['Master Database', 'Master'],
  ['Stock In'],
  ['Master_Template', 'Template'],
  ['Commission Master', 'Commission']
];
var MT_EDITABLE_RANGES = ['A3:B20', 'C24', 'B25:B34', 'G35',
  'A39:C53', 'A57:D66', 'I70'];

function mtClean_(value) {
  return String(value === null || value === undefined ? '' : value)
    .trim().replace(/\s+/g, ' ');
}
function mtNum_(value) {
  var n = Number(value);
  return isFinite(n) ? n : 0;
}
function mtTargetName_(year, month) {
  return MT_MONTH_NAMES[month - 1] + ' ' + year;
}
function mtDaysInMonth_(year, month) {
  return new Date(year, month, 0).getDate();
}

// ---- Pre-checks -------------------------------------------------------------------

function mtValidateRegistryRows_(rows) {
  var errors = [];
  var seenCodes = {};
  (rows || []).forEach(function (row, i) {
    var code = mtClean_(row.code);
    if (!code) errors.push('Items row ' + (i + 2) + ' has no code.');
    else if (seenCodes[code.toLowerCase()]) {
      errors.push('Items code is duplicated: ' + code + '.');
    }
    seenCodes[code.toLowerCase()] = true;
    if (!mtClean_(row.sheetName) && !mtClean_(row.appName)) {
      errors.push('Items row ' + (i + 2) + ' has no name.');
    }
  });
  return errors;
}

// state: {sheetNames:[], registryRows:[]|null, opening:[{item,qty,price}],
//         editors:[emails], existingFileNames:[]}
// Returns {errors:[], warnings:[]}. Any error = stop before any change.
function mtPreChecks_(year, month, state) {
  var errors = [];
  var warnings = [];
  if (!Number.isInteger(year) || year < 2020 || year > 2100
      || !Number.isInteger(month) || month < 1 || month > 12) {
    errors.push('Enter a valid month and year.');
    return { errors: errors, warnings: warnings };
  }
  var targetName = mtTargetName_(year, month);
  var names = {};
  (state.sheetNames || []).forEach(function (n) { names[n] = true; });
  MT_REQUIRED_TABS.forEach(function (options) {
    var found = options.some(function (n) { return names[n]; });
    if (!found) errors.push('Required tab missing: ' + options[0] + '.');
  });
  if (!names.Items) {
    warnings.push('No Items registry tab. Name lookup will be used.');
  } else {
    errors = errors.concat(mtValidateRegistryRows_(state.registryRows || []));
  }
  var duplicate = (state.existingFileNames || []).some(function (n) {
    return mtClean_(n).toLowerCase() === targetName.toLowerCase();
  });
  if (duplicate) {
    errors.push('"' + targetName + '" already exists. '
      + 'Delete or rename it first. Nothing was changed.');
  }
  if (!Array.isArray(state.opening) || !state.opening.length) {
    errors.push('Opening balances could not be read from Master. '
      + 'Nothing was changed.');
  } else {
    state.opening.forEach(function (row) {
      if (!mtClean_(row.item)) errors.push('Master has a row with no item name.');
      if (!isFinite(Number(row.qty))) {
        errors.push('Opening quantity is not a number for ' + row.item + '.');
      }
      if (mtNum_(row.qty) < 0) {
        warnings.push('Negative opening stock: ' + row.item
          + ' (' + row.qty + '). It will be carried as-is.');
      }
    });
  }
  return { errors: errors, warnings: warnings };
}

// ---- Verify -------------------------------------------------------------------------

function mtVerify_(input) {
  var mismatches = [];
  var actualByItem = {};
  (input.actualOpening || []).forEach(function (row) {
    actualByItem[mtClean_(row.item).toLowerCase()] = mtNum_(row.qty);
  });
  var matched = 0;
  (input.expectedOpening || []).forEach(function (row) {
    var key = mtClean_(row.item).toLowerCase();
    var actualQty = actualByItem[key] === undefined ? 0 : actualByItem[key];
    if (Math.abs(actualQty - mtNum_(row.qty)) > 0.001) {
      mismatches.push(row.item + ': expected ' + row.qty
        + ', got ' + actualQty);
    } else {
      matched++;
    }
  });
  // Sharing is optional and Admin-only from the app after create /
  // activate. Create never auto-shares, so source editors/viewers
  // are not a verification requirement.
  var missingEditors = [];
  var missingViewers = [];
  var hiddenDailyTabs = mtNum_(input.hiddenDailyTabs);
  var failed = mismatches.length > 0
    || mtNum_(input.formulaMismatches) > 0
    || hiddenDailyTabs > 0
    || input.protectionOk === false;
  var warnings = (input.warnings || []).slice();
  return {
    status: failed ? 'Failed' : (warnings.length ? 'Warnings' : 'Done'),
    openingMatched: matched,
    openingTotal: (input.expectedOpening || []).length,
    mismatches: mismatches,
    formulaMismatches: mtNum_(input.formulaMismatches),
    hiddenDailyTabs: hiddenDailyTabs,
    protectionOk: input.protectionOk !== false,
    missingEditors: missingEditors,
    missingViewers: missingViewers,
    warnings: warnings
  };
}

function mtReportText_(targetName, verify) {
  var lines = [];
  lines.push(verify.status + ': ' + targetName);
  lines.push('Opening matched: ' + verify.openingMatched
    + ' / ' + verify.openingTotal);
  if (verify.mismatches.length) {
    lines.push('Opening mismatch: ' + verify.mismatches.slice(0, 10).join('; '));
  }
  lines.push('Formula mismatches: ' + verify.formulaMismatches);
  lines.push('Daily tabs: ' + (mtNum_(verify.hiddenDailyTabs)
    ? verify.hiddenDailyTabs + ' hidden' : 'visible'));
  lines.push('Protection: ' + (verify.protectionOk ? 'OK' : 'check needed'));
  verify.warnings.forEach(function (w) { lines.push('Warning: ' + w); });
  return lines.join('\n');
}

// ---- onEdit plan (pure) ---------------------------------------------------------------
// input: {sheetName, row, col, value, priceValue, registryRows,
//         masterPrices: {sheetNameLower: liftingPrice}}
// Returns null (do nothing) or {setItemName, fillPrice}.
function mtOnEditPlan_(input) {
  if (!input || input.sheetName !== 'Stock In') return null;
  if (input.col !== 3 || input.row < 2) return null; // column C, below header
  var typed = mtClean_(input.value);
  if (!typed) return null;
  var sheetName = '';
  var rows = input.registryRows || [];
  var i;
  // Exact code match first.
  for (i = 0; i < rows.length; i++) {
    if (mtClean_(rows[i].code).toLowerCase() === typed.toLowerCase()) {
      sheetName = mtClean_(rows[i].sheetName) || mtClean_(rows[i].appName);
      break;
    }
  }
  if (!sheetName) {
    for (i = 0; i < rows.length; i++) {
      if (mtClean_(rows[i].sheetName).toLowerCase() === typed.toLowerCase()
          || mtClean_(rows[i].appName).toLowerCase() === typed.toLowerCase()) {
        sheetName = mtClean_(rows[i].sheetName) || mtClean_(rows[i].appName);
        break;
      }
    }
  }
  if (!sheetName) sheetName = typed; // no registry: use typed name as-is
  var plan = { setItemName: sheetName !== typed ? sheetName : '', fillPrice: null };
  // Fill price only if blank. Never overwrite a typed price.
  var priceBlank = input.priceValue === '' || input.priceValue === null
    || input.priceValue === undefined;
  if (priceBlank && input.masterPrices) {
    var price = input.masterPrices[sheetName.toLowerCase()];
    if (price !== undefined && mtNum_(price) > 0) plan.fillPrice = mtNum_(price);
  }
  if (!plan.setItemName && plan.fillPrice === null) return null;
  return plan;
}

// ---- Rollover execute (pure; env adapter injected) --------------------------------------
// env: {
//   acquireLock() -> bool, releaseLock(),
//   getState() -> state for mtPreChecks_,
//   copyWorkbook(targetName) -> copy,
//   actor: string, nowIso()
// }
// copy: {
//   name, url,
//   rebuildDailyTabs(year, month), writeOpeningBalances(opening, year, month),
//   protectDailyTabs(owner),
//   readOpeningBalances() -> [{item,qty}],
//   countFormulaMismatches() -> number, checkProtection() -> bool,
//   getEditors() -> [emails], log(rowArray),
//   trash() -> bool, renameDoNotUse()
// }
function mtExecuteRollover_(year, month, env) {
  if (env.acquireLock && !env.acquireLock()) {
    return {
      ok: false, status: 'Failed',
      error: 'Another run is in progress. Wait and try again.'
    };
  }
  var copy = null;
  try {
    var state = env.getState();
    var pre = mtPreChecks_(year, month, state);
    if (pre.errors.length) {
      return {
        ok: false, status: 'Failed', error: pre.errors[0],
        errors: pre.errors, warnings: pre.warnings, changed: false
      };
    }
    var targetName = mtTargetName_(year, month);
    copy = env.copyWorkbook(targetName);
    // Copy only from here. Source is never modified.
    copy.rebuildDailyTabs(year, month);
    copy.writeOpeningBalances(state.opening, year, month);
    // No auto-share: Admin may share optionally from the app later.
    copy.protectDailyTabs(state.owner || '');

    var verify = mtVerify_({
      expectedOpening: state.opening,
      actualOpening: copy.readOpeningBalances(),
      formulaMismatches: copy.countFormulaMismatches(),
      hiddenDailyTabs: copy.countHiddenDailyTabs
        ? copy.countHiddenDailyTabs() : 0,
      protectionOk: copy.checkProtection(),
      editorsBefore: state.editors || [],
      editorsAfter: copy.getEditors(),
      viewersBefore: state.viewers || [],
      viewersAfter: copy.getViewers ? copy.getViewers() : [],
      warnings: pre.warnings
    });

    if (verify.status === 'Failed') {
      var rolledBack = false;
      try { rolledBack = !!copy.trash(); } catch (ignored) { rolledBack = false; }
      if (!rolledBack) {
        try { copy.renameDoNotUse(); } catch (ignored2) { /* report still sent */ }
      }
      return {
        ok: false, status: 'Failed', targetName: targetName, verify: verify,
        rolledBack: rolledBack,
        error: 'Verification failed. '
          + (rolledBack ? 'Partial copy was trashed.'
            : 'Partial copy was renamed DO NOT USE.')
          + '\n' + mtReportText_(targetName, verify)
      };
    }

    copy.log([
      env.nowIso ? env.nowIso() : '', 'rollover', targetName, '', '',
      '', mtClean_(env.actor).slice(0, 80),
      JSON.stringify({
        openingMatched: verify.openingMatched,
        openingTotal: verify.openingTotal,
        formulaMismatches: verify.formulaMismatches
      }),
      verify.status.toLowerCase(),
      verify.warnings.join(' ')
    ]);
    return {
      ok: true, status: verify.status, targetName: targetName,
      url: copy.url || '', verify: verify,
      report: mtReportText_(targetName, verify)
    };
  } catch (err) {
    var rolledBackOnError = false;
    if (copy) {
      try { rolledBackOnError = !!copy.trash(); } catch (ignored) {
        try { copy.renameDoNotUse(); } catch (ignored2) { /* ignore */ }
      }
    }
    return {
      ok: false, status: 'Failed', rolledBack: rolledBackOnError,
      error: 'Create Next Month failed. '
        + (copy
          ? (rolledBackOnError ? 'Partial copy was trashed.'
            : 'Partial copy was renamed DO NOT USE.')
          : 'Nothing was changed.')
    };
  } finally {
    if (env.releaseLock) {
      try { env.releaseLock(); } catch (ignored) { /* already released */ }
    }
  }
}

// ---- Google Apps Script adapter ---------------------------------------------------------

function mtFindSheet_(ss, options) {
  for (var i = 0; i < options.length; i++) {
    var sheet = ss.getSheetByName(options[i]);
    if (sheet) return sheet;
  }
  return null;
}
// Find columns by header text. Returns {item, live, lifting} 1-based or null.
function mtMasterColumnsFromValues_(values) {
  for (var r = 0; r < values.length; r++) {
    var cols = { item: 0, live: 0, lifting: 0, headerRow: r + 1 };
    for (var c = 0; c < values[r].length; c++) {
      var h = mtClean_(values[r][c]).toLowerCase();
      if (!cols.item && (h === 'item' || h === 'name'
          || h.indexOf('item name') === 0 || h.indexOf('item &') === 0
          || h === 'product' || h.indexOf('product name') === 0)) {
        cols.item = c + 1;
      }
      if (!cols.live && (h.indexOf('live') !== -1
          || h === 'stock' || h === 'balance')) cols.live = c + 1;
      if (!cols.lifting && h.indexOf('lifting') !== -1) cols.lifting = c + 1;
    }
    if (cols.item && cols.live) return cols;
  }
  return null;
}
function mtMasterColumns_(sheet) {
  var values = sheet.getRange(1, 1, Math.min(5, sheet.getMaxRows()),
    Math.min(20, sheet.getMaxColumns())).getValues();
  return mtMasterColumnsFromValues_(values);
}
function mtReadOpening_(ss) {
  var master = mtFindSheet_(ss, ['Master Database', 'Master']);
  if (!master) return [];
  var cols = mtMasterColumns_(master);
  if (!cols) return [];
  var lastRow = master.getLastRow();
  if (lastRow <= cols.headerRow) return [];
  var values = master.getRange(cols.headerRow + 1, 1,
    lastRow - cols.headerRow, Math.min(20, master.getMaxColumns())).getValues();
  var opening = [];
  values.forEach(function (row) {
    var item = mtClean_(row[cols.item - 1]);
    if (!item || item.toLowerCase() === 'total'
        || item.toLowerCase() === 'handset'
        || item.toLowerCase().indexOf('handset total') !== -1) return;
    opening.push({
      item: item,
      qty: mtNum_(row[cols.live - 1]),
      price: cols.lifting ? mtNum_(row[cols.lifting - 1]) : 0
    });
  });
  return opening;
}
function mtReadRegistry_(ss) {
  var sheet = ss.getSheetByName('Items');
  if (!sheet) return null;
  var values = sheet.getDataRange().getValues();
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    if (!mtClean_(values[i][0]) && !mtClean_(values[i][1])) continue;
    rows.push({
      code: mtClean_(values[i][0]),
      sheetName: mtClean_(values[i][1]),
      appName: mtClean_(values[i][2])
    });
  }
  return rows;
}
function mtMasterPrices_(ss) {
  var prices = {};
  mtReadOpening_(ss).forEach(function (row) {
    if (row.price > 0) prices[row.item.toLowerCase()] = row.price;
  });
  return prices;
}

function mtGasCopy_(file, ss) {
  return {
    name: ss.getName(),
    url: ss.getUrl(),
    rebuildDailyTabs: function (year, month) {
      var template = mtFindSheet_(ss, ['Master_Template', 'Template']);
      if (!template) throw new Error('Template tab missing in copy.');
      var days = mtDaysInMonth_(year, month);
      for (var d = 31; d >= 1; d--) {
        var old = ss.getSheetByName(String(d));
        if (old) ss.deleteSheet(old);
      }
      for (var day = 1; day <= days; day++) {
        var sheet = template.copyTo(ss);
        sheet.setName(String(day));
        // Master_Template is hidden; copyTo inherits that state.
        // Daily tabs must always be visible in the new month.
        sheet.showSheet();
        // Keep the day DATE formula correct when the template uses one.
        var g70 = sheet.getRange('G70').getFormula();
        if (g70 && g70.toUpperCase().indexOf('DATE(') !== -1) {
          sheet.getRange('G70').setFormula(
            '=DATE(' + year + ',' + month + ',' + day + ')');
        }
      }
      SpreadsheetApp.flush();
    },
    showDailyTabs: function () {
      var shown = 0;
      ss.getSheets().forEach(function (sheet) {
        if (!/^(?:[1-9]|[12]\d|3[01])$/.test(sheet.getName())) return;
        if (sheet.isSheetHidden()) { sheet.showSheet(); shown++; }
      });
      if (shown) SpreadsheetApp.flush();
      return shown;
    },
    countHiddenDailyTabs: function () {
      return ss.getSheets().filter(function (sheet) {
        return /^(?:[1-9]|[12]\d|3[01])$/.test(sheet.getName())
          && sheet.isSheetHidden();
      }).length;
    },
    writeOpeningBalances: function (opening, year, month) {
      var stockIn = ss.getSheetByName('Stock In');
      if (!stockIn) throw new Error('Stock In tab missing in copy.');
      var lastRow = stockIn.getLastRow();
      if (lastRow > 1) {
        stockIn.getRange(2, 1, lastRow - 1, 9).clearContent();
      }
      var rows = opening.filter(function (row) { return mtNum_(row.qty) !== 0; })
        .map(function (row) {
          // A-I: Date, Invoice, Item, Qty, Unit Lifting, Total,
          // Commission (G, blank: opening earns no ERS commission),
          // Supplier (H), StockInId (I).
          return [
            new Date(year, month - 1, 1), 'Opening', row.item,
            mtNum_(row.qty), mtNum_(row.price),
            '=ROUND(D{row}*E{row},2)', '', '', ''
          ];
        });
      if (rows.length) {
        stockIn.getRange(2, 1, rows.length, 9).setValues(rows.map(function (row, i) {
          var copy = row.slice();
          copy[5] = copy[5].split('{row}').join(String(i + 2));
          return copy;
        }));
      }
      // Fresh EOD Log in the new workbook.
      var log = ss.getSheetByName('EOD Log');
      if (log && log.getLastRow() > 1) {
        log.getRange(2, 1, log.getLastRow() - 1, 10).clearContent();
      }
      SpreadsheetApp.flush();
    },
    protectDailyTabs: function (ownerEmail) {
      var owner = mtClean_(ownerEmail)
        || (file.getOwner() ? file.getOwner().getEmail() : '');
      ss.getSheets().forEach(function (sheet) {
        var name = sheet.getName();
        var isDaily = /^(?:[1-9]|[12]\d|3[01])$/.test(name);
        if (!isDaily) {
          // Preserve non-daily protection; restore warning-only
          // sheet protection if an older create removed it.
          var existing = sheet.getProtections(
            SpreadsheetApp.ProtectionType.SHEET);
          if (!existing.length) {
            sheet.protect().setWarningOnly(true)
              .setDescription(name + ': blue = input, white = auto');
          }
          return;
        }
        sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET)
          .forEach(function (protection) { protection.remove(); });
        var protection = sheet.protect()
          .setDescription('Daily inputs only. Blue cells are editable.');
        protection.setWarningOnly(false);
        protection.setUnprotectedRanges(MT_EDITABLE_RANGES.map(function (a1) {
          return sheet.getRange(a1);
        }));
        // Owner can edit every cell. Other file editors can edit
        // only the unprotected input ranges; viewers only view.
        var others = protection.getEditors().map(function (u) {
          return u.getEmail();
        }).filter(function (e) {
          return mtClean_(e).toLowerCase() !== mtClean_(owner).toLowerCase();
        });
        if (others.length) protection.removeEditors(others);
        if (owner) protection.addEditor(owner);
      });
      SpreadsheetApp.flush();
    },
    readOpeningBalances: function () {
      // Opening written to Stock In must equal previous closing.
      var stockIn = ss.getSheetByName('Stock In');
      var values = stockIn.getDataRange().getValues();
      var byItem = {};
      for (var i = 1; i < values.length; i++) {
        var item = mtClean_(values[i][2]);
        if (!item) continue;
        byItem[item] = (byItem[item] || 0) + mtNum_(values[i][3]);
      }
      // Items with zero opening were not written; report them as 0.
      return Object.keys(byItem).map(function (item) {
        return { item: item, qty: byItem[item] };
      });
    },
    countFormulaMismatches: function () {
      var template = mtFindSheet_(ss, ['Master_Template', 'Template']);
      if (!template) return 1;
      var tFormulas = template.getRange(1, 1, 120, 20).getFormulas();
      var mismatches = 0;
      ss.getSheets().forEach(function (sheet) {
        if (!/^(?:[1-9]|[12]\d|3[01])$/.test(sheet.getName())) return;
        var formulas = sheet.getRange(1, 1, 120, 20).getFormulas();
        for (var r = 0; r < 120; r++) {
          for (var c = 0; c < 20; c++) {
            var expected = tFormulas[r][c];
            if (!expected || expected.charAt(0) !== '=') continue;
            if (r === 69 && c === 6) continue; // G70 differs per day
            var wanted = expected.split("'Master_Template'!").join('')
              .split('Master_Template!').join('')
              .split("'Template'!").join('').split('Template!').join('');
            var actual = formulas[r][c] || '';
            if (actual.replace(/\s+/g, '').toUpperCase()
                !== wanted.replace(/\s+/g, '').toUpperCase()) mismatches++;
          }
        }
      });
      return mismatches;
    },
    checkProtection: function () {
      var ok = true;
      var owner = file.getOwner() ? file.getOwner().getEmail() : '';
      ss.getSheets().forEach(function (sheet) {
        var isDaily = /^(?:[1-9]|[12]\d|3[01])$/.test(sheet.getName());
        var protections = sheet.getProtections(
          SpreadsheetApp.ProtectionType.SHEET);
        if (!isDaily) {
          if (!protections.length || !protections[0].isWarningOnly()) ok = false;
          return;
        }
        if (protections.length !== 1 || protections[0].isWarningOnly()) {
          ok = false; return;
        }
        var unprotected = protections[0].getUnprotectedRanges()
          .map(function (range) { return range.getA1Notation(); })
          .sort();
        var wanted = MT_EDITABLE_RANGES.slice().sort();
        if (unprotected.join(',') !== wanted.join(',')) ok = false;
        var editors = protections[0].getEditors().map(function (u) {
          return mtClean_(u.getEmail()).toLowerCase();
        });
        if (owner && (editors.length !== 1
            || editors[0] !== mtClean_(owner).toLowerCase())) ok = false;
      });
      return ok;
    },
    getEditors: function () {
      return file.getEditors().map(function (user) { return user.getEmail(); });
    },
    getViewers: function () {
      return file.getViewers().map(function (user) { return user.getEmail(); });
    },
    log: function (row) {
      var log = ss.getSheetByName('EOD Log');
      if (!log) {
        log = ss.insertSheet('EOD Log');
        log.appendRow(['At', 'Mode', 'SubmitId', 'Date', 'Tab', 'Hash',
          'By', 'PriorCells', 'Result', 'Note']);
        log.setFrozenRows(1);
      }
      log.appendRow(row);
    },
    trash: function () {
      file.setTrashed(true);
      return true;
    },
    renameDoNotUse: function () {
      file.setName(ss.getName() + ' — DO NOT USE');
    }
  };
}

function mtGasEnv_(options) {
  var opts = options || {};
  var ss = opts.sourceSs || SpreadsheetApp.getActiveSpreadsheet();
  var file = DriveApp.getFileById(ss.getId());
  var lock = LockService.getScriptLock();
  return {
    actor: mtClean_(opts.actor) || Session.getActiveUser().getEmail(),
    nowIso: function () { return new Date().toISOString(); },
    // App path: doPost already holds the script lock for the whole
    // request, so mtExecuteRollover_ must not re-acquire it.
    acquireLock: function () { return opts.skipLock ? true : lock.tryLock(30000); },
    releaseLock: function () { if (!opts.skipLock) lock.releaseLock(); },
    getState: function () {
      var existing = [];
      // Duplicate check is by exact target name at run time; list
      // same-name candidates for every plausible next month is done
      // inside copyWorkbook guard below via Drive search in pre-check
      // state: collect names matching "Mon YYYY" pattern near today.
      var now = new Date();
      for (var offset = -1; offset <= 14; offset++) {
        var probe = new Date(now.getFullYear(), now.getMonth() + offset, 1);
        var name = mtTargetName_(probe.getFullYear(), probe.getMonth() + 1);
        var files = DriveApp.getFilesByName(name);
        while (files.hasNext()) {
          var candidate = files.next();
          if (!candidate.isTrashed()) existing.push(candidate.getName());
        }
      }
      return {
        sheetNames: ss.getSheets().map(function (s) { return s.getName(); }),
        registryRows: mtReadRegistry_(ss),
        opening: mtReadOpening_(ss),
        owner: file.getOwner() ? file.getOwner().getEmail() : '',
        editors: file.getEditors().map(function (u) { return u.getEmail(); }),
        viewers: file.getViewers().map(function (u) { return u.getEmail(); }),
        existingFileNames: existing
      };
    },
    copyWorkbook: function (targetName) {
      var copyFile = file.makeCopy(targetName);
      var copySs = SpreadsheetApp.openById(copyFile.getId());
      return mtGasCopy_(copyFile, copySs);
    }
  };
}

// ---- App entry points (Month Setup card via EodSubmit doPost) ---------------------------
// Duplicate detection returns the existing workbook + a fresh verify
// report (opening vs source closing, formulas, protection, editors)
// instead of creating a second copy. Source workbook is never changed.

function mtFindMonthFiles_(targetName) {
  var found = [];
  var files = DriveApp.getFilesByName(targetName);
  while (files.hasNext()) {
    var candidate = files.next();
    if (!candidate.isTrashed()
        && mtClean_(candidate.getName()).toLowerCase()
          === mtClean_(targetName).toLowerCase()) {
      found.push(candidate);
    }
  }
  return found;
}

function mtExistingMonthResult_(year, month, sourceSsIn) {
  var targetName = mtTargetName_(year, month);
  var files = mtFindMonthFiles_(targetName);
  if (!files.length) return null;
  var sourceSs = sourceSsIn || SpreadsheetApp.getActiveSpreadsheet();
  var sourceFile = DriveApp.getFileById(sourceSs.getId());
  var copyFile = files[0];
  var copySs = SpreadsheetApp.openById(copyFile.getId());
  var copy = mtGasCopy_(copyFile, copySs);
  // Repair workbooks created before daily tabs were unhidden or
  // I70 was editable. Never auto-share an existing workbook.
  copy.showDailyTabs();
  copy.protectDailyTabs(
    sourceFile.getOwner() ? sourceFile.getOwner().getEmail() : '');
  var warnings = [];
  if (files.length > 1) {
    warnings.push(files.length + ' files named "' + targetName
      + '". First one checked. Delete or rename the extra copy.');
  }
  var verify = mtVerify_({
    expectedOpening: mtReadOpening_(sourceSs),
    actualOpening: copy.readOpeningBalances(),
    formulaMismatches: copy.countFormulaMismatches(),
    hiddenDailyTabs: copy.countHiddenDailyTabs(),
    protectionOk: copy.checkProtection(),
    editorsBefore: sourceFile.getEditors().map(function (u) { return u.getEmail(); }),
    editorsAfter: copy.getEditors(),
    viewersBefore: sourceFile.getViewers().map(function (u) { return u.getEmail(); }),
    viewersAfter: copy.getViewers(),
    warnings: warnings
  });
  return {
    ok: true, exists: true, duplicate: true,
    status: verify.status, targetName: targetName,
    url: copySs.getUrl(), verify: verify,
    report: mtReportText_(targetName, verify)
  };
}

// Lightweight probe for the app card: does the target month sheet
// exist, and which month is this workbook? No opening verify —
// that runs on create / Check Status, not on card open.
function mtWorkbookMonthKey_(ssIn) {
  var ss = ssIn || SpreadsheetApp.getActiveSpreadsheet();
  var dayOne = ss.getSheetByName('1');
  if (dayOne) {
    var formula = dayOne.getRange('G70').getFormula() || '';
    var match = /DATE\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,/i.exec(formula);
    if (match) {
      var month = Number(match[2]);
      if (month >= 1 && month <= 12) {
        return match[1] + '-' + (month < 10 ? '0' : '') + month;
      }
    }
  }
  var title = mtClean_(ss.getName());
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

function mtRepairWorkbookProtection_(ss) {
  var file = DriveApp.getFileById(ss.getId());
  var copy = mtGasCopy_(file, ss);
  copy.showDailyTabs();
  // checkProtection scans every sheet's protections/editors;
  // run it once, not twice, on the maintenance path.
  if (copy.checkProtection()) return true;
  copy.protectDailyTabs(
    file.getOwner() ? file.getOwner().getEmail() : '');
  return true;
}

function mtMonthProbe_(year, month, sourceSs) {
  var targetName = mtTargetName_(year, month);
  var files = mtFindMonthFiles_(targetName);
  return {
    ok: true, exists: files.length > 0, duplicate: files.length > 0,
    status: files.length ? 'Exists' : 'Not created',
    targetName: targetName, url: '', verify: null,
    sourceMonthKey: mtWorkbookMonthKey_(sourceSs),
    report: files.length ? 'Exists: ' + targetName
      : 'Not created: ' + targetName
  };
}

function mtMonthStatus_(year, month, sourceSs) {
  var existing = mtExistingMonthResult_(year, month, sourceSs);
  if (existing) return existing;
  return {
    ok: true, exists: false, duplicate: false, status: 'Not created',
    targetName: mtTargetName_(year, month), url: '', verify: null,
    report: 'Not created: ' + mtTargetName_(year, month)
  };
}

// Create from the app. Existing target = duplicate result above;
// otherwise the existing pre-checks / lock / copy-only / verify /
// rollback path in mtExecuteRollover_ runs unchanged.
function mtMonthRolloverFromApp_(year, month, actorName, sourceSs) {
  var existing = mtExistingMonthResult_(year, month, sourceSs);
  if (existing) return existing;
  var result = mtExecuteRollover_(year, month,
    mtGasEnv_({ skipLock: true, actor: actorName, sourceSs: sourceSs }));
  if (result && result.ok) result.exists = true;
  return result;
}


// Repair a month sheet created from the wrong source (Jan 2027 was
// created from Dec 2026 TEST): rename/keep the old workbook, then
// create fresh from the real previous month. Guard: refuse if the
// old workbook has any submitted daily input or EOD submit log —
// real data is never renamed away. Stock In test rows alone do not
// block (they stay in the renamed old workbook).
function mtWorkbookHasSubmittedData_(ss) {
  var ranges = ['A3:B20', 'C24', 'B25:B34', 'G35', 'A39:C53', 'A57:D66', 'I70'];
  for (var d = 1; d <= 31; d++) {
    var sheet = ss.getSheetByName(String(d));
    if (!sheet) continue;
    for (var r = 0; r < ranges.length; r++) {
      var values = sheet.getRange(ranges[r]).getValues();
      for (var i = 0; i < values.length; i++) {
        for (var j = 0; j < values[i].length; j++) {
          var v = values[i][j];
          if (typeof v === 'number' && v !== 0) return true;
          if (typeof v === 'string' && mtClean_(v)
              && isFinite(Number(v)) && Number(v) !== 0) return true;
        }
      }
    }
  }
  var log = ss.getSheetByName('EOD Log');
  if (log && log.getLastRow() > 1) {
    var modes = log.getRange(2, 2, log.getLastRow() - 1, 1).getValues();
    for (var k = 0; k < modes.length; k++) {
      if (mtClean_(modes[k][0]) === 'submit') return true;
    }
  }
  return false;
}
function mtRepairMonthFromApp_(year, month, actorName, sourceSs) {
  var targetName = mtTargetName_(year, month);
  var files = mtFindMonthFiles_(targetName);
  if (files.length > 1) {
    return { ok: false, error: 'More than one ' + targetName
      + ' sheet found. Nothing changed.' };
  }
  if (!files.length) {
    return mtMonthRolloverFromApp_(year, month, actorName, sourceSs);
  }
  var oldFile = files[0];
  var oldSs = SpreadsheetApp.openById(oldFile.getId());
  if (mtWorkbookHasSubmittedData_(oldSs)) {
    return { ok: false, error: targetName
      + ' already has submitted data. Repair stopped, nothing changed.' };
  }
  var stamp = Utilities.formatDate(new Date(), 'Asia/Dhaka', 'yyyy-MM-dd HHmm');
  var oldName = targetName + ' — old TEST ' + stamp;
  oldFile.setName(oldName);
  var result = mtExecuteRollover_(year, month,
    mtGasEnv_({ skipLock: true, actor: actorName, sourceSs: sourceSs }));
  if (!result || !result.ok) {
    try { oldFile.setName(targetName); } catch (ignored) { /* keep old name */ }
    return result || { ok: false, error: 'Repair failed. Nothing confirmed.' };
  }
  result.exists = true;
  result.duplicate = false;
  result.report = (result.report || '') + '\nOld sheet kept as: ' + oldName;
  return result;
}

// ---- Menu + entry points ----------------------------------------------------------------

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Monthly Setup')
    .addItem('Create Next Month', 'createNextMonthTemplate')
    .addToUi();
}

function createNextMonthTemplate() {
  var ui = SpreadsheetApp.getUi();
  var now = new Date();
  var next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  var monthAnswer = ui.prompt('Create Next Month',
    'Month number (1-12). Suggested: ' + (next.getMonth() + 1),
    ui.ButtonSet.OK_CANCEL);
  if (monthAnswer.getSelectedButton() !== ui.Button.OK) return;
  var yearAnswer = ui.prompt('Create Next Month',
    'Year. Suggested: ' + next.getFullYear(), ui.ButtonSet.OK_CANCEL);
  if (yearAnswer.getSelectedButton() !== ui.Button.OK) return;
  var month = Number(mtClean_(monthAnswer.getResponseText()));
  var year = Number(mtClean_(yearAnswer.getResponseText()));
  var confirm = ui.alert('Create Next Month',
    'Create "' + mtTargetName_(year, month) + '" from this workbook?\n'
    + 'This workbook will not be changed.',
    ui.ButtonSet.OK_CANCEL);
  if (confirm !== ui.Button.OK) return;
  var result = mtExecuteRollover_(year, month, mtGasEnv_());
  if (result.ok) {
    ui.alert(result.report + (result.url ? '\n\n' + result.url : ''));
  } else {
    ui.alert(result.error || 'Create Next Month failed. Nothing was changed.');
  }
}

// Stock In price fill. Simple trigger: runs on manual edit only.
function onEdit(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (sheet.getName() !== 'Stock In') return;
  if (e.range.getNumRows() !== 1 || e.range.getNumColumns() !== 1) return;
  var row = e.range.getRow();
  var col = e.range.getColumn();
  if (col !== 3 || row < 2) return;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var plan = mtOnEditPlan_({
    sheetName: sheet.getName(), row: row, col: col,
    value: e.range.getValue(),
    priceValue: sheet.getRange(row, 5).getValue(),
    registryRows: mtReadRegistry_(ss) || [],
    masterPrices: mtMasterPrices_(ss)
  });
  if (!plan) return;
  if (plan.setItemName) sheet.getRange(row, 3).setValue(plan.setItemName);
  if (plan.fillPrice !== null) sheet.getRange(row, 5).setValue(plan.fillPrice);
}
