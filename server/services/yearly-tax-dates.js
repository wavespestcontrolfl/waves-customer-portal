/**
 * The tax due dates that come round every year: quarterly Florida sales tax (DR-15; the state moved Waves
 * from monthly to quarterly on 2026-10-25), quarterly federal estimated tax (1040-ES) and the federal return. They were added once, for 2026, so the calendar would
 * have run out in January 2027. Payroll dates (payroll-tax-calendar.js) and the Sunbiz report add their own.
 *
 * Adds dates only. It files nothing, pays nothing and never changes a row that is already there. A date
 * already past is not added, so a gap never turns into a row that looks like a missed filing.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { rollIrs } = require('./payroll-tax-calendar');
const { periodFor, dr15DueDate } = require('./tax-worksheets');

const TABLE = 'tax_filing_calendar';

function salesTaxRow(year, quarter) {
  const period = periodFor('quarter', year, quarter);
  return {
    filing_type: 'dr15_sales_tax',
    title: `FL Sales Tax Return (DR-15) — ${period.label}`,
    period_label: period.label,
    due_date: dr15DueDate(period.end),
  };
}

function estimatedTaxRow(year, quarter) {
  const due = [`${year}-04-15`, `${year}-06-15`, `${year}-09-15`, `${year + 1}-01-15`][quarter - 1];
  const label = `Q${quarter} ${year}`;
  return {
    filing_type: '1040es_quarterly',
    title: `Federal Estimated Tax (1040-ES) — ${label}`,
    period_label: label,
    due_date: rollIrs(due),
  };
}

/** Every yearly row for `year`; its federal return is for the tax year before. Pure. */
function yearlyTaxDates(year) {
  const label = `Tax Year ${year - 1}`;
  return [
    ...[1, 2, 3, 4].map((quarter) => salesTaxRow(year, quarter)),
    ...[1, 2, 3, 4].map((quarter) => estimatedTaxRow(year, quarter)),
    {
      filing_type: 'annual_return',
      title: `Federal Tax Return (Schedule C) — ${label}`,
      period_label: label,
      due_date: rollIrs(`${year}-04-15`),
      extended_due_date: rollIrs(`${year}-10-15`),
    },
  ];
}

const keyOf = (row) => `${row.filing_type}|${row.period_label}`;

/** Adds the missing dates for this year, and from December for the next one. Returns how many were added. */
async function addYearlyTaxDates({ conn = db, today = etDateString() } = {}) {
  const [year, month] = today.split('-').map(Number);
  const wanted = [year, ...(month === 12 ? [year + 1] : [])]
    .flatMap(yearlyTaxDates)
    .filter((row) => row.due_date >= today);
  const existing = await conn(TABLE)
    .whereIn('period_label', wanted.map((row) => row.period_label))
    .select('filing_type', 'period_label');
  const have = new Set(existing.map(keyOf));
  const missing = wanted.filter((row) => !have.has(keyOf(row)));
  if (missing.length) await conn(TABLE).insert(missing.map((row) => ({ ...row, status: 'upcoming' })));
  return missing.length;
}

module.exports = { yearlyTaxDates, addYearlyTaxDates };
