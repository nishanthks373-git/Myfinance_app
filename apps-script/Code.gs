/**
 * Spend Tracker backend  (bound to the "Finances_NS_test" Google Sheet)
 *
 * Setup: Extensions > Apps Script > paste this file > set SECRET below >
 * Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone.
 * Copy the /exec URL into the Android app's Settings screen.
 * After any later edit: Deploy > Manage deployments > Edit (pencil) > Version: New version > Deploy.
 *
 * Writes only INPUT cells; your formula columns are never overwritten:
 *   Monthly Expenses : B Utility, C Paid By, D Paid On, E Amount, F Payment mode, H Adhoc return
 *   CC bill          : C Bill Amount, D Payment method
 *   Rewards          : B (rate per payment method), plus new rows for new methods
 *   Card list        : card fields (text cells), bill date / due date / limit table
 */

const SECRET = 'CHANGE-ME-TO-A-LONG-RANDOM-STRING';

const EXP = 'Monthly Expenses';
const BILL = 'CC bill';
const REW = 'Rewards';
const HIST = 'Rewards History';   // old rates/limits kept for past months when a change is made "going forward"
const CARDS = 'Card list';

function doGet() {
  return json_({ ok: true, message: 'Spend Tracker backend is running. Use POST.' });
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.token !== SECRET) return json_({ ok: false, error: 'Unauthorized' });

    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      switch (req.action) {
        case 'state':           return json_(getState_(req.month));
        case 'itemHistory':     return json_(itemHistory_(req));
        case 'markExpense':     return json_(markExpense_(req));
        case 'clearExpense':    return json_(clearExpense_(req));
        case 'markCCBill':      return json_(markCCBill_(req));
        case 'markCCBillSplit': return json_(markCCBillSplit_(req));
        case 'clearBill':       return json_(clearBill_(req));
        case 'setRate':         return json_(setRate_(req));
        case 'updateCardField': return json_(updateCardField_(req));
        case 'updateDue':       return json_(updateDue_(req));
        case 'addCard':         return json_(addCard_(req));
        default:                return json_({ ok: false, error: 'Unknown action: ' + req.action });
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- helpers ---------- */

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function tz_() { return SpreadsheetApp.getActive().getSpreadsheetTimeZone(); }

function monthKey_(v) {               // Date | string -> 'yyyy-MM' (or '')
  if (v instanceof Date) return Utilities.formatDate(v, tz_(), 'yyyy-MM');
  const m = String(v).match(/^(\d{4})[\/-](\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) : '';
}

function dayStr_(v) {                 // Date | string -> 'yyyy-MM-dd' (or '')
  if (v instanceof Date) return Utilities.formatDate(v, tz_(), 'yyyy-MM-dd');
  return v === '' || v == null ? '' : String(v);
}

function monthToDate_(key) {          // 'yyyy-MM' -> Date at 00:00 on the 1st (a whole-number date, so SUMIF on the date matches)
  return Utilities.parseDate(key + '-01', tz_(), 'yyyy-MM-dd');
}

function dayToDate_(s) {              // 'yyyy-MM-dd' -> Date
  const p = s.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 12, 0, 0);
}

function num_(v) { return (v === '' || v == null || isNaN(Number(v))) ? null : Number(v); }

function lastDataRow_(sh, col) {      // last non-empty row in column `col`
  const vals = sh.getRange(1, col, sh.getMaxRows(), 1).getValues();
  for (let i = vals.length - 1; i >= 0; i--) if (vals[i][0] !== '') return i + 1;
  return 1;
}

/** Throws unless `row` of sheet `sh` still holds (month, name) in columns A and B. */
function validateRow_(sh, row, month, name) {
  const last = lastDataRow_(sh, 1);
  if (!(row > 0) || row > last) throw new Error('That row no longer exists. Refresh and try again.');
  const r = sh.getRange(row, 1, 1, 2).getValues()[0];
  if (!(r[0] instanceof Date) || monthKey_(r[0]) !== month || String(r[1]).trim() !== String(name).trim()) {
    throw new Error('The sheet changed since the app last loaded. Refresh and try again.');
  }
}

/* ---------- rate / limit history ---------- */

function histSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(HIST);
  if (!sh) {
    sh = ss.insertSheet(HIST);
    sh.getRange(1, 1, 1, 5).setValues([['Method', 'Applied to months before', 'Return rate', 'Per transaction limit (₹)', 'Monthly limit (₹)']]);
  }
  return sh;
}

function histRows_() {
  const v = histSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    if (String(v[i][0]).trim() === '' || !(v[i][1] instanceof Date)) continue;
    out.push({ row: i + 1, name: String(v[i][0]).trim(), until: v[i][1].getTime(), rate: Number(v[i][2]) || 0,
               txn: Number(v[i][3]) || 0, monthly: Number(v[i][4]) || 0 });
  }
  return out;
}

/** Rate and limits that apply to a given month ('yyyy-MM'): the earliest history entry that ends after it, else the current values. */
function effective_(rw, hist, month) {
  const start = Utilities.parseDate(month + '-01', tz_(), 'yyyy-MM-dd').getTime();
  let best = null;
  hist.forEach(h => { if (h.name === rw.name && h.until > start && (!best || h.until < best.until)) best = h; });
  if (best) return { eRate: best.rate, eTxn: best.txn > 0 ? best.txn : null, eMonthly: best.monthly > 0 ? best.monthly : null };
  return { eRate: rw.rate, eTxn: rw.perTxnLimit, eMonthly: rw.monthlyLimit };
}

/* ---------- state ---------- */

function getState_(month) {
  const ss = SpreadsheetApp.getActive();

  // Payment methods and rates
  const rewVals = ss.getSheetByName(REW).getDataRange().getValues();
  const rewards = rewVals
    .filter(r => String(r[0]).trim() !== '' && num_(r[1]) !== null)
    .map(r => ({
      name: String(r[0]).trim(), rate: Number(r[1]),
      perTxnLimit: num_(r[2]) > 0 ? Number(r[2]) : null,      // Rewards col C (optional)
      monthlyLimit: num_(r[3]) > 0 ? Number(r[3]) : null,     // Rewards col D (optional)
    }));

  const hist = histRows_();
  rewards.forEach(rw => Object.assign(rw, effective_(rw, hist, month)));

  // Monthly Expenses
  const es = ss.getSheetByName(EXP);
  const eLast = lastDataRow_(es, 1);
  const eVals = es.getRange(1, 1, eLast, 10).getValues();
  const expenses = [];
  const paidBy = {};
  const utilitySeen = {};
  const utilities = [];
  const months = {};
  const expByMonth = {};
  for (let i = 0; i < eVals.length; i++) {
    const r = eVals[i];
    const mk = monthKey_(r[0]);
    if (!mk || !(r[0] instanceof Date)) continue;       // skips headers / blank rows
    months[mk] = true;
    const util = String(r[1]).trim();
    const oneTime = String(r[9]).trim().toLowerCase() === 'yes';
    if (!oneTime) (expByMonth[mk] = expByMonth[mk] || []).push(util);   // "only this month" items are not templates
    if (r[2] !== '') paidBy[String(r[2]).trim()] = true;
    if (util && !utilitySeen[util]) { utilitySeen[util] = true; utilities.push(util); }
    if (mk === month) {
      expenses.push({
        row: i + 1, utility: util, paidBy: String(r[2]), paidOn: dayStr_(r[3]),
        amount: num_(r[4]), mode: String(r[5]), rate: num_(r[6]), adhoc: num_(r[7]) || 0,
        actual: num_(r[8]), oneTime: oneTime,
      });
    }
  }

  // CC bill
  const bs = ss.getSheetByName(BILL);
  const bLast = lastDataRow_(bs, 1);
  const bVals = bs.getRange(1, 1, bLast, 7).getValues();
  const ccBills = [];
  const billMonths = {};
  const billByMonth = {};
  for (let i = 0; i < bVals.length; i++) {
    const r = bVals[i];
    const mk = monthKey_(r[0]);
    if (!mk || !(r[0] instanceof Date)) continue;
    billMonths[mk] = true;
    (billByMonth[mk] = billByMonth[mk] || []).push(String(r[1]).trim());
    if (mk === month) {
      ccBills.push({
        row: i + 1, card: String(r[1]), amount: num_(r[2]), method: String(r[3]),
        rate: num_(r[4]), actual: num_(r[5]), adhoc: num_(r[6]) || 0,
      });
    }
  }

  // Card list + bill/due dates
  const cv = ss.getSheetByName(CARDS).getDataRange().getValues();
  const cardHeader = cv[0].map(String);
  const cards = [];
  const dues = [];
  let inDues = false;
  for (let i = 1; i < cv.length; i++) {
    const r = cv[i];
    const first = String(r[0]).trim();
    if (first === 'Credit Card') { inDues = true; continue; }
    if (first === '') continue;
    if (inDues) dues.push({ card: first, billDate: String(r[1]), dueDate: String(r[2]), limit: num_(r[3]) });
    else {
      const row = r.slice(0, cardHeader.length).map(x => String(x));
      while (row.length < cardHeader.length) row.push('');
      cards.push(row);
    }
  }

  // Monthly Returns (sheet-calculated history)
  const rs = ss.getSheetByName('Monthly Returns');
  const rv = rs.getDataRange().getValues();
  const history = [];
  for (let i = 1; i < rv.length; i++) {
    if (!(rv[i][0] instanceof Date)) continue;
    history.push({ month: monthKey_(rv[i][0]), spends: num_(rv[i][1]), returns: num_(rv[i][2]), pct: num_(rv[i][3]) });
  }

  const latestExp = Object.keys(expByMonth).sort().pop();
  const latestBill = Object.keys(billByMonth).sort().pop();

  return {
    ok: true, month: month,
    templateUtilities: latestExp ? expByMonth[latestExp] : [],
    templateCards: latestBill ? billByMonth[latestBill] : [],
    rewards: rewards,
    expenses: expenses,
    ccBills: ccBills,
    paidByOptions: Object.keys(paidBy),
    utilities: utilities,
    cardHeader: cardHeader, cards: cards, dues: dues,
    history: history,
    monthHasExpenseRows: !!months[month],
    monthHasBillRows: !!billMonths[month],
  };
}

/* ---------- new-month scaffolding ---------- */

/** Copies the latest month's block of rows (incl. formulas) to a new month. */
function ensureBlock_(sh, ncols, month, resetFrom, resetTo, extraReset, skipCol) {
  const last = lastDataRow_(sh, 1);
  const vals = sh.getRange(1, 1, last, 1).getValues();
  let latestKey = '', latestTs = -1;
  for (let i = 0; i < vals.length; i++) {
    if (vals[i][0] instanceof Date) {
      const mk = monthKey_(vals[i][0]);
      if (mk === month) return;                         // already present
      const ts = vals[i][0].getTime();
      if (ts > latestTs) { latestTs = ts; latestKey = mk; }
    }
  }
  if (!latestKey) throw new Error('No template rows found in ' + sh.getName());

  let rows = [];
  for (let i = 0; i < vals.length; i++) if (monthKey_(vals[i][0]) === latestKey && vals[i][0] instanceof Date) rows.push(i + 1);
  if (skipCol) {                                        // rows flagged "Yes" (only this month) are not carried over
    const flags = sh.getRange(1, skipCol, last, 1).getValues();
    const kept = rows.filter(r => String(flags[r - 1][0]).trim().toLowerCase() !== 'yes');
    if (kept.length) rows = kept;
  }
  const count = rows.length;
  const dest = last + 1;
  if (dest + count - 1 > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), count + 20);

  // copy in runs of consecutive rows
  let runStart = 0;
  for (let k = 1; k <= count; k++) {
    if (k === count || rows[k] !== rows[k - 1] + 1) {
      sh.getRange(rows[runStart], 1, k - runStart, ncols).copyTo(sh.getRange(dest + runStart, 1, k - runStart, ncols));
      runStart = k;
    }
  }
  sh.getRange(dest, 1, count, 1).setValue(monthToDate_(month));
  // clear user-entered inputs so the new month starts "unpaid"
  sh.getRange(dest, resetFrom, count, resetTo - resetFrom + 1).clearContent();
  if (extraReset) sh.getRange(dest, extraReset, count, 1).clearContent();
}

/* ---------- expenses ---------- */

function markExpense_(req) {
  // req: month 'yyyy-MM', utility, paidBy, paidOn 'yyyy-MM-dd', amount, mode,
  //      adhoc?, row? (edit that exact row), origUtility? (row validation), createIfMissing?
  const sh = SpreadsheetApp.getActive().getSheetByName(EXP);
  if (!(req.amount > 0)) throw new Error('Amount must be greater than 0');
  if (!req.mode) throw new Error('Payment mode is required');
  if (!req.utility || !String(req.utility).trim()) throw new Error('Item name is required');

  ensureBlock_(sh, 9, req.month, 4, 6, 0, 10);                 // Paid On, Amount, Payment mode cleared (C = Paid By kept)

  const last = lastDataRow_(sh, 1);
  const a = sh.getRange(1, 1, last, 2).getValues();
  let target = -1;

  if (req.row > 0) {                                    // editing a specific row
    validateRow_(sh, req.row, req.month, req.origUtility || req.utility);
    target = req.row;
    const newName = String(req.utility).trim();
    if (newName !== String(a[target - 1][1]).trim()) sh.getRange(target, 2).setValue(newName);
  } else {
    for (let i = 0; i < a.length; i++) {
      if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month && String(a[i][1]).trim() === String(req.utility).trim()) {
        target = i + 1;
        if (num_(sh.getRange(target, 5).getValue()) === null) break;   // prefer an unpaid row for this utility
      }
    }
    if (target === -1) {                                // ad-hoc new item: append after the month's last row, formulas copied
      if (!req.createIfMissing) throw new Error('No row for "' + req.utility + '" in ' + req.month);
      let lastOfMonth = -1;
      for (let i = 0; i < a.length; i++) if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month) lastOfMonth = i + 1;
      sh.insertRowAfter(lastOfMonth);
      target = lastOfMonth + 1;
      sh.getRange(lastOfMonth, 1, 1, 9).copyTo(sh.getRange(target, 1, 1, 9));
      sh.getRange(target, 1).setValue(monthToDate_(req.month));
      sh.getRange(target, 2).setValue(String(req.utility).trim());
    }
  }

  sh.getRange(target, 3).setValue(req.paidBy || '');
  sh.getRange(target, 4).setValue(dayToDate_(req.paidOn));
  sh.getRange(target, 5).setValue(Number(req.amount));
  sh.getRange(target, 6).setValue(req.mode);
  if (req.adhoc != null) sh.getRange(target, 8).setValue(Number(req.adhoc));
  if (req.oneTime != null) {                            // column J: "Yes" = only this month, not copied to the next month
    if (String(sh.getRange(2, 10).getValue()).trim() === '') sh.getRange(2, 10).setValue('Only this month');
    const jc = sh.getRange(target, 10);
    if (req.oneTime) jc.setValue('Yes'); else jc.clearContent();
  }
  SpreadsheetApp.flush();
  return { ok: true, row: target };
}

function clearExpense_(req) {
  // req: month, row, utility. Clears Paid On / Amount / Payment mode only (row and formulas stay).
  const sh = SpreadsheetApp.getActive().getSheetByName(EXP);
  validateRow_(sh, req.row, req.month, req.utility);
  sh.getRange(req.row, 4, 1, 3).clearContent();
  SpreadsheetApp.flush();
  return { ok: true, row: req.row };
}

/* ---------- card bills ---------- */

function markCCBill_(req) {
  // req: month, card, amount, method, row? (edit that exact row)
  const sh = SpreadsheetApp.getActive().getSheetByName(BILL);
  if (req.amount == null || Number(req.amount) < 0) throw new Error('Bill amount is required');
  const zero = Number(req.amount) === 0;                // no bill this month: only the amount is written
  if (!zero && !req.method) throw new Error('Payment method is required');

  const adhoc = Number(req.adhoc) || 0;
  if (adhoc !== 0) ensureBillAdhoc_(sh);                // adds the "Adhoc return" column on first use
  const hasAdhoc = billHasAdhoc_(sh);
  const ncols = hasAdhoc ? 7 : 6;
  ensureBlock_(sh, ncols, req.month, 3, 4, hasAdhoc ? 7 : 0);   // Bill Amount + Payment method (+ Adhoc) cleared

  const last = lastDataRow_(sh, 1);
  const a = sh.getRange(1, 1, last, 2).getValues();
  let target = -1;
  if (req.row > 0) {
    validateRow_(sh, req.row, req.month, req.card);
    target = req.row;
  } else {
    for (let i = 0; i < a.length; i++) {
      if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month && String(a[i][1]).trim() === req.card) { target = i + 1; break; }
    }
    if (target === -1) {                                // card not in that month's block yet: append with formulas
      let lastOfMonth = -1;
      for (let i = 0; i < a.length; i++) if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month) lastOfMonth = i + 1;
      sh.insertRowAfter(lastOfMonth);
      target = lastOfMonth + 1;
      sh.getRange(lastOfMonth, 1, 1, ncols).copyTo(sh.getRange(target, 1, 1, ncols));
      if (hasAdhoc) sh.getRange(target, 7).clearContent();
      sh.getRange(target, 1).setValue(monthToDate_(req.month));
      sh.getRange(target, 2).setValue(req.card);
    }
  }

  sh.getRange(target, 3).setValue(Number(req.amount));
  if (zero) sh.getRange(target, 4).clearContent();
  else sh.getRange(target, 4).setValue(req.method);
  if (hasAdhoc) {
    if (adhoc !== 0) sh.getRange(target, 7).setValue(adhoc); else sh.getRange(target, 7).clearContent();
  }
  // If this bill was previously split over several methods, the extra rows are no longer needed.
  const rowsNow = billRows_(sh, req.month, String(req.card));
  if (rowsNow.length > 1 && rowsNow.indexOf(target) >= 0) {
    const above = rowsNow.filter(r => r < target).length;
    rowsNow.filter(r => r !== target).sort((x, y) => y - x).forEach(r => sh.deleteRow(r));
    target -= above;
  }
  SpreadsheetApp.flush();
  return { ok: true, row: target };
}

/** Row numbers (ascending) of a card's bill rows in a month. */
function billRows_(sh, month, card) {
  const last = lastDataRow_(sh, 1);
  const a = sh.getRange(1, 1, last, 2).getValues();
  const out = [];
  const want = String(card).trim().toLowerCase();
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] instanceof Date && monthKey_(a[i][0]) === month && String(a[i][1]).trim().toLowerCase() === want) out.push(i + 1);
  }
  return out;
}

/**
 * Pays one card's bill with several payment methods. The bill becomes one CC bill row per method
 * (amount = that method's share), so every formula and the Monthly Returns total keep working.
 * req: month, card, parts [{method, amount}] (2+; they define the bill total), adhoc? (kept on the first row)
 */
function markCCBillSplit_(req) {
  const sh = SpreadsheetApp.getActive().getSheetByName(BILL);
  const card = String(req.card || '').trim();
  const parts = Array.isArray(req.parts) ? req.parts : [];
  if (!card) throw new Error('Card is required');
  if (parts.length < 2) throw new Error('Pick at least two payment methods to split a bill');
  if (parts.length > 8) throw new Error('Too many payment methods');
  const seen = {};
  parts.forEach(p => {
    const m = String(p.method || '').trim();
    if (!m) throw new Error('Payment method is required');
    if (seen[m.toLowerCase()]) throw new Error('Each payment method can be used once');
    seen[m.toLowerCase()] = true;
    if (!(Number(p.amount) > 0)) throw new Error('Enter an amount for ' + m);
  });
  const adhoc = Number(req.adhoc) || 0;
  if (adhoc !== 0) ensureBillAdhoc_(sh);
  const hasAdhoc = billHasAdhoc_(sh);
  const ncols = hasAdhoc ? 7 : 6;
  ensureBlock_(sh, ncols, req.month, 3, 4, hasAdhoc ? 7 : 0);

  let rows = billRows_(sh, req.month, card);
  if (!rows.length) {                                   // card not in that month's block yet
    const last = lastDataRow_(sh, 1);
    const a = sh.getRange(1, 1, last, 1).getValues();
    let lastOfMonth = -1;
    for (let i = 0; i < a.length; i++) if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month) lastOfMonth = i + 1;
    sh.insertRowAfter(lastOfMonth);
    sh.getRange(lastOfMonth, 1, 1, ncols).copyTo(sh.getRange(lastOfMonth + 1, 1, 1, ncols));
    sh.getRange(lastOfMonth + 1, 3, 1, 2).clearContent();
    if (hasAdhoc) sh.getRange(lastOfMonth + 1, 7).clearContent();
    sh.getRange(lastOfMonth + 1, 1).setValue(monthToDate_(req.month));
    sh.getRange(lastOfMonth + 1, 2).setValue(card);
    rows = [lastOfMonth + 1];
  }
  // too many rows (was split into more parts before): remove the extras from the bottom
  while (rows.length > parts.length) sh.deleteRow(rows.pop());
  // too few: add rows right after the card's last row, formulas copied from its first row
  while (rows.length < parts.length) {
    const after = rows[rows.length - 1];
    sh.insertRowAfter(after);
    sh.getRange(rows[0], 1, 1, ncols).copyTo(sh.getRange(after + 1, 1, 1, ncols));
    sh.getRange(after + 1, 3, 1, 2).clearContent();
    if (hasAdhoc) sh.getRange(after + 1, 7).clearContent();
    sh.getRange(after + 1, 1).setValue(monthToDate_(req.month));
    sh.getRange(after + 1, 2).setValue(card);
    rows.push(after + 1);
  }
  parts.forEach((p, i) => {
    sh.getRange(rows[i], 3).setValue(Number(p.amount));
    sh.getRange(rows[i], 4).setValue(String(p.method).trim());
    if (hasAdhoc) {
      if (i === 0 && adhoc !== 0) sh.getRange(rows[i], 7).setValue(adhoc); else sh.getRange(rows[i], 7).clearContent();
    }
  });
  SpreadsheetApp.flush();
  return { ok: true, row: rows[0], rows: rows };
}

function clearBill_(req) {
  // req: month, row, card. Clears Bill Amount + Payment method only.
  const sh = SpreadsheetApp.getActive().getSheetByName(BILL);
  validateRow_(sh, req.row, req.month, req.card);
  const rows = billRows_(sh, req.month, String(req.card));
  const first = rows.length ? rows[0] : req.row;
  rows.filter(r => r !== first).sort((x, y) => y - x).forEach(r => sh.deleteRow(r));   // split rows collapse back to one
  sh.getRange(first, 3, 1, 2).clearContent();
  if (billHasAdhoc_(sh)) sh.getRange(first, 7).clearContent();
  SpreadsheetApp.flush();
  return { ok: true, row: first };
}

/* ---------- payment-method rates (Rewards tab) ---------- */

/**
 * Sets the rate of a payment method. NOTE: every row in Monthly Expenses and CC bill looks this
 * value up live (INDEX/MATCH), so changing it also changes past months' returns.
 * With create:true, appends a NEW method instead (no history is affected).
 */
function setRate_(req) {
  const sh = SpreadsheetApp.getActive().getSheetByName(REW);
  const name = String(req.name || '').trim();
  const rate = Number(req.rate);
  if (!name) throw new Error('Method name is required');
  if (isNaN(rate) || rate < 0 || rate > 1) throw new Error('Rate must be between 0% and 100%');

  const lim_ = v => { if (v === null || v === undefined || v === '') return ''; const n = Number(v); if (isNaN(n) || n < 0) throw new Error('Limits must be 0 or more'); return n > 0 ? n : ''; };
  const perTxn = lim_(req.perTxnLimit), monthly = lim_(req.monthlyLimit);
  if (String(sh.getRange(1, 3).getValue()).trim() === '') sh.getRange(1, 3).setValue('Per transaction limit (₹)');
  if (String(sh.getRange(1, 4).getValue()).trim() === '') sh.getRange(1, 4).setValue('Monthly limit (₹)');

  const last = lastDataRow_(sh, 1);
  const names = sh.getRange(1, 1, last, 1).getValues();
  let target = -1;
  for (let i = 0; i < names.length; i++) if (String(names[i][0]).trim().toLowerCase() === name.toLowerCase()) { target = i + 1; break; }

  const scope = req.scope === 'forward' ? 'forward' : 'all';
  if (!req.create && target !== -1) {
    const hs = histSheet_();
    const old = sh.getRange(target, 2, 1, 3).getValues()[0];
    const oldRate = Number(old[0]) || 0, oldTxn = Number(old[1]) || 0, oldMonthly = Number(old[2]) || 0;
    const changed = oldRate !== rate || oldTxn !== (Number(perTxn) || 0) || oldMonthly !== (Number(monthly) || 0);
    if (scope === 'forward') {
      if (changed) {
        const from = /^\d{4}-\d{2}$/.test(String(req.fromMonth || '')) ? req.fromMonth : Utilities.formatDate(new Date(), tz_(), 'yyyy-MM');
        const until = Utilities.parseDate(from + '-01', tz_(), 'yyyy-MM-dd');
        const exists = histRows_().some(h => h.name === name && h.until === until.getTime());
        // If this month already has an entry, it holds the real older values, so keep it.
        if (!exists) hs.appendRow([name, until, oldRate, oldTxn || '', oldMonthly || '']);
        hs.getRange(hs.getLastRow(), 2).setNumberFormat('yyyy/mm/dd');
      }
    } else {
      // All history: the new values apply to every month, so earlier "going forward" snapshots are dropped.
      histRows_().filter(h => h.name.toLowerCase() === name.toLowerCase()).forEach(h => hs.getRange(h.row, 1, 1, 5).clearContent());   // cleared, not deleted: blank rows are ignored
    }
  }

  if (req.create) {
    if (target !== -1) throw new Error('A method called "' + name + '" already exists');
    const row = last + 1;
    if (last >= 2) sh.getRange(last, 1, 1, 2).copyTo(sh.getRange(row, 1, 1, 2));
    sh.getRange(row, 1).setValue(name);
    sh.getRange(row, 2).setValue(rate);
    target = row;
    sh.getRange(row, 3).setValue(perTxn);
    sh.getRange(row, 4).setValue(monthly);
  } else {
    if (target === -1) throw new Error('Method "' + name + '" not found in the Rewards tab');
    sh.getRange(target, 2).setValue(rate);
    sh.getRange(target, 3).setValue(perTxn);
    sh.getRange(target, 4).setValue(monthly);
  }
  SpreadsheetApp.flush();
  return { ok: true, row: target };
}

/* ---------- Card list tab ---------- */

function updateCardField_(req) {
  // req: card, field (column header, e.g. 'Online spends'), value (text)
  const sh = SpreadsheetApp.getActive().getSheetByName(CARDS);
  const vals = sh.getDataRange().getValues();
  const header = vals[0].map(String);
  const col = header.indexOf(String(req.field));
  if (col < 1) throw new Error('Unknown field: ' + req.field);          // col 0 is the card name: not editable here
  const value = req.value == null ? '' : String(req.value);
  if (value.length > 500) throw new Error('Value is too long');

  let target = -1;
  for (let i = 1; i < vals.length; i++) {
    const first = String(vals[i][0]).trim();
    if (first === 'Credit Card') break;                                  // stop at the bill/due table
    if (first === String(req.card).trim()) { target = i + 1; break; }
  }
  if (target === -1) throw new Error('Card not found: ' + req.card);

  const cell = sh.getRange(target, col + 1);
  if (value === '') cell.clearContent(); else cell.setValue(value);
  SpreadsheetApp.flush();
  return { ok: true, row: target };
}

/**
 * Adds a new credit card in one go:
 *  - Card list tab   : a new row (name + the optional benefit columns)
 *  - Due-date table  : a new row (name + optional bill date, due date, limit)
 *  - CC bill tab     : a pending bill row in req.month
 * req: name, month 'yyyy-MM', fields {headerName: text}, billDate?, dueDate?, limit?
 */
function addCard_(req) {
  const ss = SpreadsheetApp.getActive();
  const name = String(req.name || '').trim();
  if (!name) throw new Error('Card name is required');
  if (name.length > 80) throw new Error('Card name is too long');
  if (name === 'Credit Card') throw new Error('Choose a different card name');
  if (!/^\d{4}-\d{2}$/.test(String(req.month || ''))) throw new Error('Month is required');
  let limit = null;
  if (req.limit !== null && req.limit !== undefined && req.limit !== '') {
    limit = Number(req.limit);
    if (isNaN(limit) || limit < 0) throw new Error('Card limit must be a number');
  }

  const cs = ss.getSheetByName(CARDS);
  const vals = cs.getDataRange().getValues();
  const header = vals[0].map(String);
  let lastCardRow = 1;
  let seenDues = false;
  for (let i = 1; i < vals.length; i++) {
    const first = String(vals[i][0]).trim();
    if (first === 'Credit Card') { seenDues = true; continue; }
    if (first === '') continue;
    if (first.toLowerCase() === name.toLowerCase()) throw new Error('A card called "' + first + '" already exists');
    if (!seenDues) lastCardRow = i + 1;
  }

  // 1) Card list row
  cs.insertRowAfter(lastCardRow);
  const cr = lastCardRow + 1;
  cs.getRange(lastCardRow, 1, 1, header.length).copyTo(cs.getRange(cr, 1, 1, header.length), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  cs.getRange(cr, 1, 1, header.length).clearContent();
  cs.getRange(cr, 1).setValue(name);
  const fields = req.fields || {};
  for (let c = 1; c < header.length; c++) {
    const v = fields[header[c]];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      if (String(v).length > 500) throw new Error('Value is too long: ' + header[c]);
      cs.getRange(cr, c + 1).setValue(String(v).trim());
    }
  }

  // 2) Due-date table row (appended after the last row of the table)
  const dueLast = lastDataRow_(cs, 1);
  const dr = dueLast + 1;
  if (dr > cs.getMaxRows()) cs.insertRowsAfter(cs.getMaxRows(), 5);
  cs.getRange(dueLast, 1, 1, 4).copyTo(cs.getRange(dr, 1, 1, 4), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  cs.getRange(dr, 1).setValue(name);
  if (String(req.billDate || '').trim() !== '') cs.getRange(dr, 2).setValue(String(req.billDate).trim());
  if (String(req.dueDate || '').trim() !== '') cs.getRange(dr, 3).setValue(String(req.dueDate).trim());
  if (limit !== null) cs.getRange(dr, 4).setValue(limit);

  // 3) CC bill row for the month (pending, formulas copied from the month's last row)
  const bs = ss.getSheetByName(BILL);
  const hasAdhoc = billHasAdhoc_(bs);
  const ncols = hasAdhoc ? 7 : 6;
  ensureBlock_(bs, ncols, req.month, 3, 4, hasAdhoc ? 7 : 0);
  const last = lastDataRow_(bs, 1);
  const a = bs.getRange(1, 1, last, 2).getValues();
  let lastOfMonth = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] instanceof Date && monthKey_(a[i][0]) === req.month) {
      lastOfMonth = i + 1;
      if (String(a[i][1]).trim().toLowerCase() === name.toLowerCase()) lastOfMonth = -2;
    }
    if (lastOfMonth === -2) break;
  }
  if (lastOfMonth > 0) {
    bs.insertRowAfter(lastOfMonth);
    const br = lastOfMonth + 1;
    bs.getRange(lastOfMonth, 1, 1, ncols).copyTo(bs.getRange(br, 1, 1, ncols));
    bs.getRange(br, 3, 1, 2).clearContent();            // Bill Amount + Payment method
    if (hasAdhoc) bs.getRange(br, 7).clearContent();
    bs.getRange(br, 1).setValue(monthToDate_(req.month));
    bs.getRange(br, 2).setValue(name);
  }
  SpreadsheetApp.flush();
  return { ok: true, row: cr };
}

function updateDue_(req) {
  // req: card, billDate?, dueDate?, limit? (number | null to clear)
  const sh = SpreadsheetApp.getActive().getSheetByName(CARDS);
  const vals = sh.getDataRange().getValues();
  let inDues = false, target = -1;
  for (let i = 1; i < vals.length; i++) {
    const first = String(vals[i][0]).trim();
    if (first === 'Credit Card') { inDues = true; continue; }
    if (inDues && first === String(req.card).trim()) { target = i + 1; break; }
  }
  if (target === -1) throw new Error('Card not found in the due-date table: ' + req.card);

  if (req.billDate !== undefined) sh.getRange(target, 2).setValue(String(req.billDate));
  if (req.dueDate !== undefined) sh.getRange(target, 3).setValue(String(req.dueDate));
  if (req.limit !== undefined) {
    if (req.limit === null || req.limit === '') sh.getRange(target, 4).clearContent();
    else {
      const lim = Number(req.limit);
      if (isNaN(lim) || lim < 0) throw new Error('Card limit must be a number');
      sh.getRange(target, 4).setValue(lim);
    }
  }
  SpreadsheetApp.flush();
  return { ok: true, row: target };
}


/* ---------- per-item history (expense or card bill, last 12 months up to `month`) ---------- */

// req: kind ('expense' | 'bill'), name, month ('yyyy-MM')
function itemHistory_(req) {
  const ss = SpreadsheetApp.getActive();
  const want = String(req.name || '').trim().toLowerCase();
  const end = String(req.month).split('-');
  const keys = [];
  for (let k = 11; k >= 0; k--) {
    const d = new Date(Number(end[0]), Number(end[1]) - 1 - k, 1, 12, 0, 0);
    keys.push(Utilities.formatDate(d, tz_(), 'yyyy-MM'));
  }
  const acc = {};
  keys.forEach(k => acc[k] = { month: k, amount: null, reward: null, mode: '' });

  const isBill = req.kind === 'bill';
  const sh = ss.getSheetByName(isBill ? BILL : EXP);
  const last = lastDataRow_(sh, 1);
  const vals = sh.getRange(1, 1, last, isBill ? 6 : 9).getValues();
  for (let i = 0; i < vals.length; i++) {
    const r = vals[i];
    if (!(r[0] instanceof Date)) continue;
    const mk = monthKey_(r[0]);
    if (!acc[mk]) continue;
    const name = String(r[1]).trim().toLowerCase();
    if (name !== want) continue;
    const amount = num_(isBill ? r[2] : r[4]);
    const mode = String(isBill ? r[3] : r[5]);
    if (amount === null || mode === '') continue;          // not paid in that month
    const reward = num_(isBill ? r[5] : r[8]);
    const a = acc[mk];
    a.amount = (a.amount || 0) + amount;
    a.reward = (a.reward || 0) + (reward || 0);
    a.mode = a.mode && a.mode !== mode ? a.mode + ', ' + mode : mode;
  }
  return { ok: true, name: req.name, points: keys.map(k => acc[k]) };
}


/* ---------- CC bill: optional "Adhoc return" column (flat rupees, like Monthly Expenses) ---------- */

function billHasAdhoc_(sh) {
  return /adhoc/i.test(String(sh.getRange(1, 7).getValue()));
}

/**
 * Creates column G "Adhoc return" on the CC bill tab the first time an extra reward is saved, and adds it to
 * every existing "Actual Return" formula in column F (F = existing formula + N(G)), so the monthly totals include it.
 */
function ensureBillAdhoc_(sh) {
  if (billHasAdhoc_(sh)) return;
  const head = String(sh.getRange(1, 7).getValue()).trim();
  if (head !== '') throw new Error("CC bill column G is already used ('" + head + "'). Move or clear it first.");
  const last = lastDataRow_(sh, 1);
  sh.getRange(1, 7).setValue('Adhoc return');
  sh.getRange(1, 6, last, 1).copyTo(sh.getRange(1, 7, last, 1), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
  const fr = sh.getRange(2, 6, last - 1, 1);
  const formulas = fr.getFormulas();
  for (let i = 0; i < formulas.length; i++) {
    const f = formulas[i][0];
    if (f && !/\bG\d+/i.test(f)) {
      const r = i + 2;
      const m = f.match(/^=IFERROR\((.*),\s*"No Bill"\)$/);
      // keep "No Bill" as text: add the extra reward inside the IFERROR, never onto the text result
      formulas[i][0] = m
        ? '=IFERROR(' + m[1] + '+N(G' + r + '),"No Bill")'
        : '=LET(x,' + f.slice(1) + ',IF(ISNUMBER(x),x+N(G' + r + '),x))';
    }
  }
  fr.setFormulas(formulas);
  SpreadsheetApp.flush();
}
