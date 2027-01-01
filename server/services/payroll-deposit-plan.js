/**
 * IRS deposits scheduled ahead (owner 2027-01-01, "Keep in the portal"; under GATE_PAYROLL_TAX_CALENDAR). Once a quarter
 * the owner schedules the monthly federal payroll tax deposits on EFTPS and saves them here. The portal says how much to
 * schedule, and after that only speaks up when a month's tax passes what was scheduled.
 *
 * A scheduled payment is a tax_filing_calendar row marked paid, with the amount, the EFTPS number and the day the money
 * leaves (paid_date, in the future until then). So the calendar sync (payroll-tax-calendar.js withBalances) already works
 * out a shortfall and the tax bells already ring for it: there is no second ledger. Nothing here moves money.
 *
 * The amount is set high on purpose. Too little costs 2% to 10% of the shortfall (IRS failure to deposit penalty); too
 * much goes on Form 941 line 15 and comes back or carries to the next quarter (Instructions for Form 941).
 */
const db = require('../models/db');
const { PayrollError } = require('./payroll-w4');
const { computePaycheck } = require('./payroll-calc');
const calendar = require('./payroll-tax-calendar');
const { recordAuditEvent } = require('./audit-log');
const { etDateString } = require('../utils/datetime-et');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');

const KEY = 'payroll:941_deposit:';
const DONE = ['filed', 'paid'];
// What the IRS owes back from the quarter before (Form 941 line 15, applied to the next return): paid, but never by the bank.
const CREDIT = 'payroll_941_credit';
const CUSHION_PERCENT = 20;
const ROUND_UP_TO_CENTS = 1000;
const FULL_WEEK_MINUTES = 2400;
const RECENT_PAYDAYS = 4;
const FRIDAY = 5;
// A month's tax at this size is due the next day (Pub 15), not on the monthly date.
const NEXT_DAY_RULE_CENTS = 10000000;
// What the IRS has an employer use for someone with no Form W-4, and the most that is usually withheld.
const PLAIN_W4 = { formYear: 2026, filingStatus: 'single' };

const day = (column) => db.raw(`to_char(${column}, 'YYYY-MM-DD') as ${column.split('.').pop()}`);
const baseKey = (month) => `${KEY}${month}`;
const monthOfKey = (key) => String(key).slice(KEY.length, KEY.length + 7);
const isDone = (row) => DONE.includes(row.status);
const paidCents = (row) => Math.round(Number(row.amount_paid ?? row.amount_due ?? 0) * 100);
const centsOf = (rows) => rows.reduce((sum, row) => sum + paidCents(row), 0);
const partsOf = (month) => ({ year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) });

function nextMonth(month) {
  const at = partsOf(month);
  return at.month === 12 ? `${at.year + 1}-01` : `${at.year}-${String(at.month + 1).padStart(2, '0')}`;
}
const startsQuarter = (month) => partsOf(month).month % 3 === 1;

// Last month (its deposit can still be due), then this month to the end of the quarter.
function monthsShown(today) {
  const { year, month } = partsOf(today);
  const last = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, '0')}`;
  const months = [last];
  for (let m = month; m <= Math.ceil(month / 3) * 3; m += 1) months.push(`${year}-${String(m).padStart(2, '0')}`);
  return months;
}

const blankRow = (month) => calendar.depositRow({ ...partsOf(month), tax: 0, checks: [] });

// The day to pick on EFTPS: the due date, or the next business day once that has come.
const payDayFor = (dueDate, today) => (dueDate > today ? dueDate : calendar.rollIrs(addStaffWorkDays(today, 1)));

const taxOf = (check) => check.federalIncomeTaxCents + check.additionalMedicareCents + check.socialSecurityEmployeeCents
  + check.medicareEmployeeCents + check.socialSecurityEmployerCents + check.medicareEmployerCents;

// One 40 hour week's deposit for each person on payroll.
const fullWeeks = (people, payDate) => people.map((person) => ({
  hired: person.hire_date,
  cents: taxOf(computePaycheck({
    payDate, hourlyRate: person.pay_rate, regularMinutes: FULL_WEEK_MINUTES, overtimeMinutes: 0, ytdGrossWages: 0, w4: PLAIN_W4,
  })),
}));

// Paydays (Fridays) of the month with no final pay run yet. A Friday pays the week that ended five days before it.
function paydaysLeft(month, { today, lastPaid }) {
  const out = [];
  for (let d = `${month}-01`; d.startsWith(month); d = addStaffWorkDays(d, 1)) {
    if (new Date(`${d}T00:00:00Z`).getUTCDay() === FRIDAY && d >= today && d > lastPaid) out.push(d);
  }
  return out;
}

function expectedCents(month, { today, lastPaid, recent, weeks }) {
  return paydaysLeft(month, { today, lastPaid }).reduce((sum, friday) => {
    const full = weeks.filter((w) => !w.hired || w.hired <= addStaffWorkDays(friday, -5)).reduce((total, w) => total + w.cents, 0);
    return sum + (full > 0 ? Math.max(full, recent) : 0);
  }, 0);
}

const withCushion = (cents) => Math.ceil((cents * (100 + CUSHION_PERCENT)) / 100 / ROUND_UP_TO_CENTS) * ROUND_UP_TO_CENTS;

// What is still to schedule: the gap once something is scheduled, the exact tax once the month is paid out, else the
// tax so far plus the paydays to come, set high. A credit from the quarter before comes off. Under zero: credit left over.
function toSchedule({ taxCents, scheduledCents, creditCents, expected }) {
  const needed = scheduledCents > 0 || expected === 0 ? taxCents : withCushion(taxCents + expected);
  return Math.max(0, needed - scheduledCents) - creditCents;
}

const depositRows = (conn, months) => conn('tax_filing_calendar').where('source_key', 'like', `${KEY}%`)
  .whereRaw(`substr(source_key, ${KEY.length + 1}, 7) = ANY(?)`, [months]).orderBy('source_key')
  .select('id', 'source_key', 'filing_type', 'title', 'status', 'amount_due', 'amount_paid', 'confirmation_number', day('due_date'), day('paid_date'));

// The federal deposit tax of each payday from a month on.
async function paydayTaxes(conn, from) {
  const taxSql = ['federal_income_tax_cents', 'social_security_cents', 'medicare_cents', 'additional_medicare_cents',
    'employer_social_security_cents', 'employer_medicare_cents'].join(' + ');
  const rows = await conn('payroll_checks').where({ status: 'finalized' }).where('pay_date', '>=', `${from}-01`)
    .groupBy('pay_date').orderBy('pay_date').select(day('pay_date'), conn.raw(`sum(${taxSql})::bigint as tax`));
  return rows.map((p) => ({ date: p.pay_date, cents: Number(p.tax) }));
}
const monthTax = (paydays, month) => paydays.filter((p) => p.date.startsWith(month)).reduce((sum, p) => sum + p.cents, 0);

async function readInputs(conn, months) {
  const [rows, paydays, people] = await Promise.all([
    depositRows(conn, months),
    paydayTaxes(conn, months[0]),
    conn('technicians').where({ employment_type: 'w2', employment_status: 'active' }).where('pay_rate', '>', 0)
      .select('pay_rate', day('hire_date')),
  ]);
  return { rows, paydays, people };
}

async function depositPlan({ conn = db, today = etDateString() } = {}) {
  const months = monthsShown(today);
  const { rows, paydays, people } = await readInputs(conn, months);
  const facts = {
    today,
    lastPaid: paydays.length ? paydays[paydays.length - 1].date : '',
    recent: Math.max(0, ...paydays.slice(-RECENT_PAYDAYS).map((p) => p.cents)),
    weeks: fullWeeks(people, today),
  };
  let left = 0; // credit an earlier month of the quarter does not need
  return months.map((month) => {
    const mine = rows.filter((row) => monthOfKey(row.source_key) === month);
    const paid = mine.filter(isDone);
    const waiting = paid.filter((row) => row.paid_date > today);
    const saved = centsOf(paid.filter((row) => row.filing_type === CREDIT));
    const scheduledCents = centsOf(paid) - saved;
    const creditCents = saved + (startsQuarter(month) ? 0 : left);
    const taxCents = monthTax(paydays, month);
    const gap = toSchedule({ taxCents, scheduledCents, creditCents, expected: expectedCents(month, facts) });
    left = Math.max(0, -gap);
    const blank = blankRow(month);
    return {
      month,
      label: blank.period_label,
      payOn: payDayFor(blank.due_date, today),
      toScheduleCents: Math.max(0, gap),
      short: scheduledCents > 0 && taxCents > scheduledCents + creditCents,
      payments: waiting.map((row) => ({ id: row.id, cents: paidCents(row), payOn: row.paid_date })),
      // the calendar rows this month stands for, so the page lists each once
      filingIds: [...waiting, ...mine.filter((row) => !isDone(row))].map((row) => row.id),
    };
  }).filter((m) => m.toScheduleCents > 0 || m.payments.length > 0);
}

function checkedDeposits(input, months) {
  const list = Array.isArray(input) ? input : [];
  const clean = list.map((item) => ({
    month: item?.month, cents: item?.cents, number: typeof item?.confirmationNumber === 'string' ? item.confirmationNumber.trim() : '',
  }));
  if (!clean.length || clean.some((d) => !months.includes(d.month))) throw new PayrollError(400, 'Choose a month that is shown on the page.');
  if (clean.some((d) => !Number.isSafeInteger(d.cents) || d.cents <= 0 || d.cents >= NEXT_DAY_RULE_CENTS)) {
    throw new PayrollError(400, 'Enter each amount as it is on EFTPS, under $100,000.');
  }
  if (clean.some((d) => !d.number || d.number.length > 100)) throw new PayrollError(400, 'Enter the EFTPS number of each payment.');
  if (new Set(clean.map((d) => d.number)).size !== clean.length) throw new PayrollError(400, 'Two payments have the same EFTPS number.');
  return clean;
}

// The same lock as the calendar sync, so neither writes a month the other is reading.
const lock = (trx) => trx.raw("SELECT pg_advisory_xact_lock(hashtext('payroll-tax-calendar'))");

const audit = (trx, actorId, action, id, metadata) => recordAuditEvent({
  trx, critical: true, actor_type: actorId ? 'admin' : 'system', actor_id: actorId, action, resource_type: 'tax_filing', resource_id: id, metadata,
});

async function saveDeposit(trx, { month, cents, number, ...fixed }, { rows, today, actorId }) {
  const mine = rows.filter((row) => monthOfKey(row.source_key) === month);
  const open = mine.find((row) => !isDone(row));
  const blank = blankRow(month);
  const paid = {
    status: 'paid', amount_paid: (cents / 100).toFixed(2), paid_date: payDayFor(blank.due_date, today), confirmation_number: number, ...fixed,
  };
  let id = open?.id;
  if (open) {
    await trx('tax_filing_calendar').where({ id }).update({ ...paid, updated_at: trx.fn.now() });
  } else {
    const { amount_due: _due, ...row } = blank;
    const key = mine.length ? `${baseKey(month)}:balance:${mine.length}` : baseKey(month);
    [{ id }] = await trx('tax_filing_calendar').insert({ ...row, ...paid, source_key: key }).returning('id');
  }
  await audit(trx, actorId, 'payroll.deposit_scheduled', id, { month, cents });
  return id;
}

// An accepted Form 941 whose overpayment goes to the next return: it pays the next quarter's first tax. `quarter`: '2027-Q1'.
async function saveCredit(trx, { quarter, cents, today }) {
  const name = `${quarter.slice(5)} ${quarter.slice(0, 4)}`;
  await lock(trx);
  await addCredit(trx, {
    month: nextMonth(`${quarter.slice(0, 4)}-${String(Number(quarter.slice(6)) * 3).padStart(2, '0')}`), cents, today,
    fields: { number: `Form 941 ${name}`, title: `Federal payroll tax credit from ${name}` },
  });
  await carryCredit(trx, { today });
}

const addCredit = async (trx, { month, cents, today, fields }) => saveDeposit(trx, {
  month, cents, filing_type: CREDIT, paid_date: today, ...fields,
  notes: 'The IRS applies what was paid too much to this quarter (Form 941 line 15).',
}, { rows: await depositRows(trx, [month]), today, actorId: null });

// Credit that a month did not need moves to the next month, once the month is over and up to the end of its quarter (what
// is left then is on that quarter's own return). Returns whether any moved.
async function carryCredit(trx, { today }) {
  await lock(trx);
  const [last] = monthsShown(today);
  const first = `${last.slice(0, 5)}${String(Math.ceil(partsOf(last).month / 3) * 3 - 2).padStart(2, '0')}`;
  const over = [first, nextMonth(first)].filter((month) => month <= last);
  const paydays = await paydayTaxes(trx, first);
  let moved = false;
  for (const month of over) {
    const paid = (await depositRows(trx, [month])).filter(isDone);
    const credit = paid.find((row) => row.filing_type === CREDIT);
    const cents = credit ? Math.min(paidCents(credit), centsOf(paid) - monthTax(paydays, month)) : 0;
    if (cents <= 0) continue;
    if (cents === paidCents(credit)) await dropDeposit(trx, credit);
    else await trx('tax_filing_calendar').where({ id: credit.id }).update({ amount_paid: ((paidCents(credit) - cents) / 100).toFixed(2), updated_at: trx.fn.now() });
    await audit(trx, null, 'payroll.credit_moved', credit.id, { month, cents });
    await addCredit(trx, { month: nextMonth(month), cents, today, fields: { number: credit.confirmation_number, title: credit.title } });
    moved = true;
  }
  return moved;
}

async function scheduleDeposits(input, actorId, { conn = db, today = etDateString() } = {}) {
  const months = monthsShown(today);
  const deposits = checkedDeposits(input, months);
  const ids = await conn.transaction(async (trx) => {
    await lock(trx);
    const used = await trx('tax_filing_calendar').where('source_key', 'like', `${KEY}%`)
      .whereIn('confirmation_number', deposits.map((d) => d.number)).first('id');
    if (used) throw new PayrollError(409, 'A payment with this EFTPS number is already saved.');
    const saved = [];
    for (const deposit of deposits) {
      saved.push(await saveDeposit(trx, deposit, { rows: await depositRows(trx, [deposit.month]), today, actorId }));
    }
    return saved;
  });
  await calendar.syncPayrollFilingsSafe({ conn, today });
  for (const id of ids) await require('./tax-deadline-reminders').closeBellsForFiling(id, { conn });
  return depositPlan({ conn, today });
}

// Takes one payment off its month. The month's other payments keep unbroken numbers (the base key, then balance:1, 2...):
// the sync names the next shortfall by how many there are.
async function dropDeposit(trx, row) {
  const month = monthOfKey(row.source_key);
  await trx('tax_filing_calendar').whereIn('id', (await depositRows(trx, [month])).filter((r) => r.id === row.id || !isDone(r)).map((r) => r.id)).del();
  const last = (await depositRows(trx, [month])).pop();
  if (last && last.source_key > row.source_key) {
    const named = last.filing_type !== CREDIT && row.source_key === baseKey(month);
    await trx('tax_filing_calendar').where({ id: last.id }).update({
      source_key: row.source_key, title: named ? blankRow(month).title : last.title, updated_at: trx.fn.now(),
    });
  }
}

// Takes back a payment that has not left the bank.
async function removeDeposit(id, actorId, { conn = db, today = etDateString() } = {}) {
  await conn.transaction(async (trx) => {
    await lock(trx);
    const row = await trx('tax_filing_calendar').whereRaw('id::text = ?', [String(id)]).where('source_key', 'like', `${KEY}%`).first('id', 'source_key', 'title', 'status', day('paid_date'));
    if (!row) throw new PayrollError(404, 'That payment is not on the page any more.');
    if (row.status !== 'paid' || !(row.paid_date > today)) throw new PayrollError(409, 'That payment is not waiting any more, so it stays on record.');
    await dropDeposit(trx, row);
    await audit(trx, actorId, 'payroll.deposit_removed', id, { month: monthOfKey(row.source_key) });
  });
  await calendar.syncPayrollFilingsSafe({ conn, today });
  return depositPlan({ conn, today });
}

module.exports = { depositPlan, scheduleDeposits, removeDeposit, saveCredit, carryCredit };
