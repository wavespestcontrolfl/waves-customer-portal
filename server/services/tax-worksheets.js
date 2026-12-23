/**
 * Sales tax (Florida DR-15) and 1099-NEC worksheets for the Tax area
 * (nested under GATE_BANK_IMPORT). Both read the books
 * only; the one write on these screens is Mark filed, through the filing
 * calendar's own PUT /filings/:id.
 *
 * DR-15: gross sales are the P&L revenue for the period (receipts less the
 * sales tax inside them), and the tax, its taxable base and its county surtax
 * come from salesTaxLegsForWindow, the figures the P&L itself backs out, so
 * the worksheet, the P&L and the return engine never disagree. Exempt sales
 * are the rest: residential work, which Florida does not tax.
 *
 * 1099-NEC: contract labor (Schedule C line 11) and legal and professional
 * (line 17) payments, grouped by payee. Card, debit card and platform
 * payments are left out: the card network or the platform reports them on a
 * 1099-K. Payee names come from the bank text (the vendor name a bank-import
 * expense carries); W-9s and name corrections are a later phase.
 */
const db = require('../models/db');
const { buildPnlReport, salesTaxLegsForWindow, dateCellStr } = require('./pnl-report');
const sharedBills = require('./tax-shared-bills');
const { accountingGlLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { form1099ThresholdDollars } = require('./form-1099-threshold');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const isoDate = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const money = (n) => `$${round2(n).toFixed(2)}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Florida's DR-15 filing frequencies: monthly, quarterly, semiannual, annual.
// A month's label is the filing calendar's period_label ("Oct 2026").
const PERIOD_KINDS = {
  month: { count: 12, months: 1, label: (y, i) => `${MONTHS[i - 1]} ${y}` },
  quarter: { count: 4, months: 3, label: (y, i) => `Q${i} ${y}` },
  half: { count: 2, months: 6, label: (y, i) => `H${i} ${y}` },
  year: { count: 1, months: 12, label: (y) => `${y}` },
};

// DR-15N: the collection allowance is 2.5% of the first $1,200 of tax due ($30
// at most), only on a return filed electronically and paid on time. A late
// return owes 10% of the tax due, at least $50 even when no tax is due; DOR
// adds the interest itself.
const ALLOWANCE_RATE = 0.025;
const ALLOWANCE_TAX_CAP = 1200;
const PENALTY_RATE = 0.10;
const PENALTY_MIN = 50;

// A return or form due on a weekend or a state or federal holiday is due the
// next business day (DR-15N; IRS for the 1099-NEC). Holidays: the federal list
// (5 U.S.C. 6103; a Saturday holiday is observed Friday, a Sunday one Monday)
// plus Florida's day after Thanksgiving.
const FIXED_HOLIDAYS = [[1, 1], [6, 19], [7, 4], [11, 11], [12, 25]];
// [month, weekday (0 = Sunday), nth (-1 = last)]: MLK, Washington, Memorial,
// Labor, Columbus, Thanksgiving
const FLOATING_HOLIDAYS = [[1, 1, 3], [2, 1, 3], [5, 1, -1], [9, 1, 1], [10, 1, 2], [11, 4, 4]];

function nthWeekday(y, m, weekday, n) {
  if (n < 0) {
    const last = lastDay(y, m);
    return last - ((new Date(Date.UTC(y, m - 1, last)).getUTCDay() - weekday + 7) % 7);
  }
  return 1 + ((weekday - new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 7) % 7) + (n - 1) * 7;
}

function observed(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + ({ 6: -1, 0: 1 }[d.getUTCDay()] || 0));
  return d.toISOString().slice(0, 10);
}

function holidays(y) {
  const thanksgiving = nthWeekday(y, 11, 4, 4);
  return new Set([
    // next year's New Year's Day can be observed on Dec 31 of this year
    ...[...FIXED_HOLIDAYS.map(([m, d]) => isoDate(y, m, d)), isoDate(y + 1, 1, 1)].map(observed),
    ...FLOATING_HOLIDAYS.map(([m, wd, n]) => isoDate(y, m, nthWeekday(y, m, wd, n))),
    isoDate(y, 11, thanksgiving + 1),
  ]);
}

function nextBusinessDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  const closed = () => [0, 6].includes(d.getUTCDay()) || holidays(d.getUTCFullYear()).has(d.toISOString().slice(0, 10));
  while (closed()) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function periodFor(kind, year, index) {
  const k = PERIOD_KINDS[kind];
  if (!k) throw sharedBills.httpError(400, 'kind must be month, quarter, half or year');
  const y = sharedBills.parseYear(year);
  const i = kind === 'year' ? 1 : Number(index);
  if (!Number.isInteger(i) || i < 1 || i > k.count) {
    throw sharedBills.httpError(400, `index must be a whole number from 1 to ${k.count} for a ${kind}`);
  }
  const first = (i - 1) * k.months + 1;
  const last = first + k.months - 1;
  return {
    kind, year: y, index: kind === 'year' ? null : i, label: k.label(y, i),
    start: isoDate(y, first, 1), end: isoDate(y, last, lastDay(y, last)),
  };
}

// A DR-15 is due on the 20th of the month after the period.
function dr15DueDate(periodEnd) {
  const [y, m] = periodEnd.split('-').map(Number);
  return nextBusinessDay(m === 12 ? isoDate(y + 1, 1, 20) : isoDate(y, m + 1, 20));
}

// The DR-15 lines from the period's figures. Tax collected (line A column 4)
// and the tax refunded on earlier sales (line 6, lawful deductions) stay
// apart; line 6 may not exceed the tax collected (DR-15N), so refunds beyond
// it are an excess the next return deducts, never a negative amount due. Gross sales add the refunded taxable
// base back to the P&L revenue, which nets refunds, so column 3 never tops
// column 1. A return is on time only when it is filed AND its tax is paid by
// the due date: `filedOn` and `paidOn` come from the filing calendar row, and
// a missing one is judged from `today`.
function dr15Notes({ skipped, late, dueDate }) {
  if (skipped) {
    return {
      allowance_note: 'Not required: this filing period is marked skipped.',
      penalty_note: 'None: this filing period is marked skipped.',
    };
  }
  return {
    allowance_note: late
      ? `None: the return is past its ${dueDate} due date.`
      : `If you e-file and pay by ${dueDate}: 2.5% of the first $1,200 of tax, $30 at most.`,
    penalty_note: late
      ? 'Late: 10% of the tax due, at least $50 even with no tax due. DOR can waive it on request.'
      : `None if you file and pay by ${dueDate}.`,
  };
}

function dr15Lines({ revenue, collected, reversed, dueDate, today, filedOn = null, paidOn = null, skipped = false }) {
  const grossSales = round2(revenue + reversed.taxable);
  const taxDue = round2(Math.max(0, collected.tax - reversed.tax));
  const excessDeduction = round2(Math.max(0, reversed.tax - collected.tax));
  const late = !skipped && ((filedOn || today) > dueDate || (taxDue > 0 && (paidOn || today) > dueDate));
  const allowance = (skipped || late) ? 0 : round2(ALLOWANCE_RATE * Math.min(taxDue, ALLOWANCE_TAX_CAP));
  const penalty = late ? round2(Math.max(PENALTY_MIN, PENALTY_RATE * taxDue)) : 0;
  return {
    late,
    excess_deduction: excessDeduction,
    lines: {
      gross_sales: grossSales,
      exempt_sales: round2(Math.max(0, grossSales - collected.taxable)),
      taxable_amount: round2(collected.taxable),
      tax_collected: round2(collected.tax),
      lawful_deductions: round2(Math.min(reversed.tax, Math.max(0, collected.tax))),
      tax_due: taxDue,
      surtax_collected: round2(collected.surtax),
      collection_allowance: allowance,
      penalty,
      amount_due: skipped ? 0 : round2(taxDue - allowance + penalty),
    },
    ...dr15Notes({ skipped, late, dueDate }),
  };
}

function filingOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    period_label: row.period_label,
    due_date: dateCellStr(row.due_date) || null,
    filed_date: dateCellStr(row.filed_date) || null,
    paid_date: dateCellStr(row.paid_date) || null,
    amount_paid: row.amount_paid == null ? null : Number(row.amount_paid),
    confirmation_number: row.confirmation_number || null,
  };
}

function filingDatesForSheet(filing) {
  if (!filing) return { filedOn: null, paidOn: null, skipped: false };
  const filedOn = ['filed', 'paid'].includes(filing.status) ? (filing.filed_date || filing.paid_date) : null;
  return { filedOn, paidOn: filing.paid_date || null, skipped: filing.status === 'skipped' };
}

async function salesTaxSheet({ kind = 'month', year, index } = {}) {
  const period = periodFor(kind, year, index);
  const today = etDateString();
  if (period.start > today) throw sharedBills.httpError(400, `${period.label} has not started`);
  const [pnl, legs, filingRow] = await Promise.all([
    buildPnlReport(db, period.start, period.end),
    salesTaxLegsForWindow(db, period.start, period.end),
    db('tax_filing_calendar').where({ filing_type: 'dr15_sales_tax', period_label: period.label }).first(),
  ]);
  const filing = filingOut(filingRow);
  const dueDate = dr15DueDate(period.end);
  const revenue = Number(pnl.revenue?.total) || 0;
  const sheet = dr15Lines({ revenue, collected: legs.collected, reversed: legs.reversed, dueDate, today, ...filingDatesForSheet(filing) });
  const { gross_sales: grossSales, taxable_amount: taxable } = sheet.lines;
  const warnings = [
    period.end >= today && { code: 'in_progress', text: `This period runs to ${period.end}; the figures will change.` },
    pnl.coverage?.complete === false && { code: 'pnl_coverage', text: `Sales may be incomplete: ${pnl.coverage.note}` },
    sheet.excess_deduction > 0 && { code: 'excess_deduction', text: `Tax refunded (${money(legs.reversed.tax)}) is more than the tax collected. Carry the ${money(sheet.excess_deduction)} excess to the next return's line 6.` },
    taxable > grossSales && { code: 'taxable_over_gross', text: `The taxable amount (${money(taxable)}) is more than gross sales (${money(grossSales)}). Check the period's refunds and credits.` },
  ].filter(Boolean);
  return { period: { ...period, in_progress: period.end >= today }, due_date: dueDate, ...sheet, filing, warnings };
}

// 1099-NEC threshold: $600 for payments through 2025, $2,000 for payments made
// after 2025 (P.L. 119-21; indexed for inflation after 2026). Due Jan 31 of
// the next year, or the next business day.
const necThreshold = form1099ThresholdDollars; // one shared rule: services/form-1099-threshold.js
const necDueDate = (year) => nextBusinessDay(isoDate(year + 1, 1, 31));

const SCHEDULE_C_1099_LINES = ['11', '17'];
// Non-card service payments on Advertising (line 8) and Repairs & maintenance
// (line 21) are also reportable on 1099-NEC when paid via Zelle/check/ACH/P2P
// (cards/platforms stay excluded so Google/Meta/software charges never appear).
const SCHEDULE_C_1099_EXTRA_SERVICE_LINES = ['8', '21'];
const SCHEDULE_C_1099_RENT_LINE = '20b';
const SCHEDULE_C_1099_QUERY_LINES = [
  ...SCHEDULE_C_1099_LINES,
  ...SCHEDULE_C_1099_EXTRA_SERVICE_LINES,
  SCHEDULE_C_1099_RENT_LINE,
];
const LEFT_OUT_CHANNELS = new Set(['card', 'debit_card', 'platform']);
const DIRECT_NONCARD_CHANNELS = new Set(['zelle', 'wise', 'check', 'cash', 'bank_transfer']);
const THIRD_PARTY_APP_CHANNELS = new Set(['venmo', 'cash_app', 'paypal']);
const ATTORNEY_LEGAL_RE = /\b(?:attorney|lawyer|law\s+(?:firm|office|group|pc|pllc|llp)|esquire|esq\.?|counsel|litigation|legal\s+(?:fee|service|counsel|representation))\b/i;
const ACCOUNTING_CPA_RE = /\b(?:account(?:ing|ant)|cpa|bookkeep(?:ing|er)?|tax\s+(?:prep|return|advis|filing))\b/i;

const VALID_1099_FORM_TYPES = ['1099-NEC', '1099-MISC'];
const VALID_ENTITY_TYPES = ['unknown', 'individual', 'llc_disregarded', 'partnership', 's_corp', 'c_corp'];
const VALID_W9_STATUSES = ['needed', 'requested', 'received', 'exempt_corp'];
const PAYEE_KEY_MAX = 160;
const DISPLAY_NAME_MAX = 160;
const TRACKING_NOTES_MAX = 500;

// How a payment left the business: the expense's payment method first, then
// the bank text, first match wins. Fiverr and Upwork come first because they
// file 1099-Ks for the work bought through them, and a card purchase comes
// before the payment apps: "Debit Card Purchase - Cash App*..." was a card
// payment, which the network reports.
const CHANNEL_RULES = [
  ['platform', /\b(?:fiverr|upwork)\b/i],
  ['debit_card', /debit\s*card|card\s+purchase|\bpos\b|checkcard/i],
  ['zelle', /\bzelle\b/i],
  ['venmo', /\bvenmo\b/i],
  ['cash_app', /cash\s*app|square\s*cash/i],
  ['paypal', /\bpaypal\b/i],
  ['wise', /\bwise\b|transferwise/i],
  ['check', /\bche(?:ck|que)\b|\bchk\b/i],
  ['bank_transfer', /transfer|\bach\b|\bwire\b|bill\s*pay/i],
];

function paymentChannel(paymentMethod, text) {
  const method = String(paymentMethod || '').trim().toLowerCase();
  if (['card', 'credit', 'credit_card', 'personal_card'].includes(method)) return 'card';
  if (['cash', 'check'].includes(method)) return method;
  const hit = CHANNEL_RULES.find(([, re]) => re.test(String(text || '')));
  return hit ? hit[0] : 'unknown';
}

// The payee inside a bank text: "Zelle money sent to Pat Example" gives
// "Pat Example". A check or a Wise transfer does not name the person paid:
// such a payment is never added to anyone else's and is marked unresolved.
const ZELLE_TO = /\bzelle\b(?:\s+money)?(?:\s+sent)?(?:\s+payment)?\s+to\s+(.+)/i;
const PAYEE_PATTERNS = [
  ZELLE_TO,
  /\bvenmo\b(?:\s+payment)?(?:\s+to)?\s+(.+)/i,
  /cash\s*app\*?\s*(?:to\s+)?(.+)/i,
  /\bpaypal\s*\*\s*(.+)/i,
];
const NO_PAYEE = [/\bwise\b|transferwise/i, /^\s*che(?:ck|que)\b|^\s*chk\b/i];
// what is left of "VENMO PAYMENT" or "Online Transfer" names no one
const GENERIC_NAME = /^(?:(?:payment|transfer|purchase|withdrawal|deposit|online|mobile|web|ach|venmo|zelle|cash\s*app|paypal|wise)\s*)+$/i;
const REFERENCE_TAIL = /\s+(?:conf(?:irmation)?|ref(?:erence)?|id|trn|txn)\b.*$/i;
const tidy = (text) => text.replace(REFERENCE_TAIL, '').replace(/\b\d{5,}\b/g, '').replace(/[\s,.-]+$/, '').replace(/\s+/g, ' ').trim();

function payeeOf(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const pattern = PAYEE_PATTERNS.map((re) => re.exec(raw)).find(Boolean);
  if (!pattern && NO_PAYEE.some((re) => re.test(raw))) return { name: `${tidy(raw)} (payee not in the bank text)`, identified: false };
  const name = tidy(pattern ? pattern[1] : raw.replace(/^(?:debit\s+card\s+purchase|online\s+transfer\s+to|payment\s+to)\s*-?\s*/i, ''));
  if (/[a-z]/i.test(name) && !GENERIC_NAME.test(name)) return { name, identified: true };
  return { name: raw ? `${tidy(raw)} (payee not in the bank text)` : 'Unknown payee', identified: false };
}
const payeeKey = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// The bank's original wording (Plaid keeps it in original_description) names
// a payee only through Zelle's explicit recipient phrase: "Zelle money sent
// to Pat Example". Zelle files no 1099-K, so those are the payments this list
// is for. Every other raw descriptor ("PAYPAL INST XFER ...", "VENMO 1030
// PAYMENT ...", "CASH APP*CASH OUT") names an action, not a person: payeeOf's
// looser rules would read it as a name and add up everyone paid that way. A
// digit left in the name may be a reference code, a date or part of the name
// itself ("A1 Consulting LLC"), so such a payment stays unresolved too.
function zelleRecipientOf(text) {
  const m = ZELLE_TO.exec(String(text || '').replace(/\s+/g, ' ').trim());
  if (!m) return null;
  const name = tidy(m[1]);
  if (/\d/.test(name) || !/[a-z]/i.test(name) || GENERIC_NAME.test(name)) return null;
  return { name, identified: true };
}

// The expense's own name first: a vendor the operator typed (or a bank text
// that already names someone) is never overridden. When it names no one (a
// bank feed's cleaned name is often just "Zelle"), the bank's original Zelle
// wording may. If neither does, the payment stays unresolved on its own line.
function payeeOfRow(r) {
  const own = payeeOf(r.vendor_name || r.description || r.bank_text);
  return own.identified ? own : (zelleRecipientOf(r.bank_original) || own);
}

function normalizeTrackingRow(row) {
  if (!row) {
    return {
      display_name: null,
      entity_type: 'unknown',
      w9_status: 'needed',
      w9_received_on: null,
      filed_on: null,
      notes: null,
    };
  }
  return {
    display_name: row.display_name || null,
    entity_type: row.entity_type || 'unknown',
    w9_status: row.w9_status || 'needed',
    w9_received_on: row.w9_received_on ? dateCellStr(row.w9_received_on) : null,
    filed_on: row.filed_on ? dateCellStr(row.filed_on) : null,
    notes: row.notes || null,
  };
}

function recordLeftOut(leftOut, channel, amount) {
  const c = leftOut.by_channel[channel] || (leftOut.by_channel[channel] = { count: 0, total: 0 });
  c.count += 1;
  c.total = round2(c.total + amount);
  leftOut.count += 1;
  leftOut.total = round2(leftOut.total + amount);
}

function accumulatePayee(bucket, r, amount, channel, text) {
  const { name, identified } = payeeOfRow(r);
  const key = identified ? payeeKey(name) : `unresolved:${r.expense_id}`;
  const p = bucket.get(key) || {
    key, name, unresolved: !identified, total: 0, count: 0, channels: [], lines: [], payments: [], _line17Evidence: [],
  };
  p.total = round2(p.total + amount);
  p.count += 1;
  if (!p.channels.includes(channel)) p.channels.push(channel);
  if (!p.lines.includes(r.line)) p.lines.push(r.line);
  if (r.line === '17') {
    p._line17Evidence.push([r.category, r.vendor_name, r.description, r.bank_text, r.bank_original, text].filter(Boolean).join(' '));
  }
  p.payments.push({ expense_id: r.expense_id, date: r.date, amount, channel, line: r.line, category: r.category, text });
  bucket.set(key, p);
}

function classifyLine17Service(evidenceList, displayName) {
  let hasAttorney = false;
  let hasAmbiguous = false;
  for (const baseSample of evidenceList) {
    const sample = displayName ? `${baseSample} ${displayName}` : baseSample;
    // Explicit attorney/law-firm evidence always takes precedence even when
    // the memo mentions tax returns or accounting matters.
    if (ATTORNEY_LEGAL_RE.test(sample)) {
      hasAttorney = true;
    } else if (!ACCOUNTING_CPA_RE.test(sample)) {
      hasAmbiguous = true;
    }
  }
  return { hasAttorney, hasAmbiguous };
}

function finalizePayees(bucket, { formType, box, threshold, trackingByKey }) {
  return [...bucket.values()]
    .map(({ _line17Evidence, ...p }) => {
      const tracking = normalizeTrackingRow(trackingByKey.get(`${formType}:${p.key}`));
      const directTotal = round2(p.payments
        .filter((item) => !THIRD_PARTY_APP_CHANNELS.has(item.channel))
        .reduce((sum, item) => sum + item.amount, 0));
      const appReviewTotal = round2(p.total - directTotal);
      // Exclude unconfirmed third-party app payments on extra service lines (8, 21)
      // per payment so mixing with a small line 11/17 payment never flips them into filing_required.
      const extraAppReviewTotal = formType === '1099-NEC'
        ? round2(p.payments
          .filter((item) => SCHEDULE_C_1099_EXTRA_SERVICE_LINES.includes(item.line) && THIRD_PARTY_APP_CHANNELS.has(item.channel))
          .reduce((sum, item) => sum + item.amount, 0))
        : 0;
      const reportableTotal = round2(p.total - extraAppReviewTotal);
      const line17 = formType === '1099-NEC'
        ? classifyLine17Service(_line17Evidence, tracking.display_name)
        : { hasAttorney: false, hasAmbiguous: false };
      const corpFlagged = tracking.w9_status === 'exempt_corp' || ['s_corp', 'c_corp'].includes(tracking.entity_type);
      // Attorneys / legal services on line 17 are never corp-exempt; incorporated
      // accountants/CPAs on line 17 can be marked corp-exempt, and generic line 17
      // payments flag for review so legal fees are never accidentally skipped.
      const exemptCorp = corpFlagged && !line17.hasAttorney;
      const needs1099 = reportableTotal >= threshold;
      return {
        ...p,
        form_type: formType,
        ...(box ? { box } : {}),
        direct_total: directTotal,
        app_review_total: appReviewTotal,
        needs_settlement_review: appReviewTotal > 0,
        needs_attorney_review: line17.hasAmbiguous && (needs1099 || corpFlagged),
        needs_1099: needs1099,
        exempt_corp: exemptCorp,
        filing_required: needs1099 && !exemptCorp,
        unclear_method: p.channels.includes('unknown'),
        tracking,
      };
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}

function shouldIncludeExtraServiceRow(paymentMethod, channel) {
  if (LEFT_OUT_CHANNELS.has(channel)) return false;
  if (DIRECT_NONCARD_CHANNELS.has(channel) || THIRD_PARTY_APP_CHANNELS.has(channel)) return true;
  // Bank-imported checking debits store payment_method='ach' even when the bank
  // description names only the vendor; keep those in review instead of dropping them.
  return channel === 'unknown' && String(paymentMethod || '').toLowerCase() === 'ach';
}

// Only what the business paid counts: a shared bill's personal share is not a business payment.
function businessAmount(r) {
  const pct = sharedBills.bookedSharePct(r.notes);
  return pct === null ? round2(r.amount) : sharedBills.shareOf(r.amount, pct);
}

// rows: { expense_id, date, amount, payment_method, vendor_name, description, bank_text, bank_original, line, category }
function build1099List(year, rows, trackingRows = []) {
  const threshold = necThreshold(year);
  const necPayees = new Map();
  const miscPayees = new Map();
  const leftOut = { count: 0, total: 0, by_channel: {} };
  for (const r of rows) {
    const line = String(r.line || '').trim().toLowerCase();
    const amount = round2(r.amount);
    const text = r.bank_text || r.vendor_name || r.description || '';
    const channel = paymentChannel(r.payment_method, text);
    if (SCHEDULE_C_1099_EXTRA_SERVICE_LINES.includes(line)) {
      if (!shouldIncludeExtraServiceRow(r.payment_method, channel)) continue;
      accumulatePayee(necPayees, { ...r, line }, amount, channel, text);
      continue;
    }
    if (LEFT_OUT_CHANNELS.has(channel)) {
      recordLeftOut(leftOut, channel, amount);
      continue;
    }
    const target = line === SCHEDULE_C_1099_RENT_LINE ? miscPayees : necPayees;
    accumulatePayee(target, { ...r, line: line || r.line }, amount, channel, text);
  }
  const trackingByKey = new Map();
  for (const tr of Array.isArray(trackingRows) ? trackingRows : []) {
    if (tr && tr.form_type && tr.payee_key) trackingByKey.set(`${tr.form_type}:${tr.payee_key}`, tr);
  }
  return {
    year,
    threshold,
    due_date: necDueDate(year),
    payees: finalizePayees(necPayees, { formType: '1099-NEC', threshold, trackingByKey }),
    misc_payees: finalizePayees(miscPayees, { formType: '1099-MISC', box: 'Box 1 (Rents)', threshold, trackingByKey }),
    left_out: leftOut,
  };
}

async function load1099TrackingRows(year) {
  try {
    const rows = await db('tax_1099_payees').where({ tax_year: year });
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    if (err && err.code === '42P01') return [];
    throw err;
  }
}

function parseOptionalIsoDate(value, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (!validDateOnly(value)) {
    throw sharedBills.httpError(400, `${fieldName} must be a real date like 2027-01-15`);
  }
  return value;
}

function parseOptionalText(value, fieldName, maxLen) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maxLen) {
    throw sharedBills.httpError(400, `${fieldName} must be text of ${maxLen} characters or less`);
  }
  return value.trim() || null;
}

async function upsert1099PayeeStatus(year, input = {}) {
  const y = sharedBills.parseYear(year);
  const formType = String(input.form_type || '').trim();
  if (!VALID_1099_FORM_TYPES.includes(formType)) {
    throw sharedBills.httpError(400, `form_type must be one of ${VALID_1099_FORM_TYPES.join(', ')}`);
  }
  const key = typeof input.payee_key === 'string' ? input.payee_key.trim() : '';
  if (!key || key.length > PAYEE_KEY_MAX) {
    throw sharedBills.httpError(400, `payee_key is required (${PAYEE_KEY_MAX} characters or less)`);
  }
  const entityType = input.entity_type === undefined ? 'unknown' : String(input.entity_type).trim();
  if (!VALID_ENTITY_TYPES.includes(entityType)) {
    throw sharedBills.httpError(400, `entity_type must be one of ${VALID_ENTITY_TYPES.join(', ')}`);
  }
  const w9Status = input.w9_status === undefined ? 'needed' : String(input.w9_status).trim();
  if (!VALID_W9_STATUSES.includes(w9Status)) {
    throw sharedBills.httpError(400, `w9_status must be one of ${VALID_W9_STATUSES.join(', ')}`);
  }
  const patch = {
    display_name: parseOptionalText(input.display_name, 'display_name', DISPLAY_NAME_MAX),
    entity_type: entityType,
    w9_status: w9Status,
    w9_received_on: parseOptionalIsoDate(input.w9_received_on, 'w9_received_on'),
    filed_on: parseOptionalIsoDate(input.filed_on, 'filed_on'),
    notes: parseOptionalText(input.notes, 'notes', TRACKING_NOTES_MAX),
  };
  const [saved] = await db('tax_1099_payees')
    .insert({ tax_year: y, form_type: formType, payee_key: key, ...patch })
    .onConflict(['tax_year', 'form_type', 'payee_key'])
    .merge({ ...patch, updated_at: db.fn.now() })
    .returning('*');
  return {
    tax_year: y,
    form_type: formType,
    payee_key: key,
    tracking: normalizeTrackingRow(saved || patch),
  };
}

// No "?" in raw SQL: knex reads it as a binding. The bank's original wording
// counts too: a feed's cleaned name can drop the app ("Pat Example").
const P2P_TEXT_SQL = "concat_ws(' ', description, original_description) ~* '(zelle|venmo|cash\\s*app|\\mwise\\M)'";

async function form1099List(year) {
  // Loaded here because accounting/statements reads paymentChannel from this file.
  const { getLedgerOnly1099Payments } = require('./accounting/statements');
  const y = sharedBills.parseYear(year);
  const start = `${y}-01-01`;
  const end = `${y}-12-31`;
  const [rows, inbox, trackingRows, ledgerOnly] = await Promise.all([
    db('expenses as e')
      .join('expense_categories as c', 'c.id', 'e.category_id')
      .whereRaw('lower(trim(c.irs_line)) = ANY(?)', [SCHEDULE_C_1099_QUERY_LINES])
      .whereBetween('e.expense_date', [start, end])
      .orderBy([{ column: 'e.expense_date' }, { column: 'e.id' }])
      .select(
        'e.id as expense_id', 'e.expense_date', 'e.amount', 'e.notes', 'e.payment_method', 'e.vendor_name', 'e.description',
        db.raw('trim(c.irs_line) as line'), 'c.name as category',
        db.raw('(select b.description from bank_transactions b where b.matched_expense_id = e.id order by b.txn_date, b.id limit 1) as bank_text'),
        db.raw('(select b.original_description from bank_transactions b where b.matched_expense_id = e.id order by b.txn_date, b.id limit 1) as bank_original'),
      ),
    // Payment-app debits not booked yet: until they are, the list may be short.
    db('bank_transactions')
      .where({ direction: 'debit', status: 'unmatched' })
      .whereBetween('txn_date', [start, end])
      .whereRaw(P2P_TEXT_SQL)
      .select(db.raw('COUNT(*)::int as count'), db.raw("COALESCE(SUM(amount), 0)::text as total"))
      .first(),
    load1099TrackingRows(y),
    accountingGlLive() ? getLedgerOnly1099Payments({ year: y }) : { total_cents: 0 },
  ]);
  const paid = rows.map((r) => ({ ...r, date: dateCellStr(r.expense_date), amount: businessAmount(r) })).filter((r) => r.amount !== 0);
  const list = build1099List(y, paid, trackingRows);
  return {
    ...list,
    inbox_pending: { count: Number(inbox?.count) || 0, total: round2(inbox?.total) },
    ledger_only: { total: round2(ledgerOnly.total_cents / 100) },
    notes: [
      'Venmo, Cash App and PayPal: a payment sent as a business (goods and services) payment is reported by the app on a 1099-K and needs no 1099-NEC.',
      'Rent paid to a non-corporate landlord (Schedule C line 20b) goes on 1099-MISC Box 1 (shown below). Non-card Zelle, check, ACH or P2P payments for advertising (line 8) and repairs (line 21) are also checked for 1099-NEC.',
      'Payments to S-corps and C-corps are generally exempt from 1099-NEC and 1099-MISC except legal services (line 17). Collect a signed Form W-9 to confirm entity type and TIN before filing.',
      ...(y >= 2027 ? ['The $2,000 threshold is indexed for inflation from 2027; check the IRS figure for this year.'] : []),
    ],
  };
}

module.exports = {
  salesTaxSheet,
  form1099List,
  upsert1099PayeeStatus,
  // pure, for tests
  periodFor,
  dr15DueDate,
  dr15Lines,
  paymentChannel,
  payeeOf,
  build1099List,
  necThreshold,
  necDueDate,
};
