/**
 * The portal files the payroll tax returns itself (owner 2027-01-01: "I want it fully autonomous", "Keep in the portal"),
 * dark behind GATE_PAYROLL_EFILE: off (unset), `test` (the e-file service's test site; the tax calendar is never touched) or
 * `true`. Form 941 so far. Runs once a day in the tax deadline job (scheduler.js), after the calendar sync.
 *
 * When the quarter is over, its deposits are all paid (and seen in the bank, with the bank match on) and the numbers add up,
 * the notice rings with the totals and Hold. The next business day the same numbers are filed; numbers that changed ring a
 * new notice. Then the service is asked each day until the IRS accepts or rejects.
 *
 * Never twice: the record id is saved before anything is sent, and a return with no clear answer is asked about, not sent
 * again. The calendar row is `prepared` from the send on, so its deadline bells ring until the IRS accepts, and a pay check
 * changed meanwhile raises the calendar's own review row.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const calendar = require('./payroll-tax-calendar');
const { createEfileClient } = require('./tax-efile-client');
const { readFormFigures } = require('./payroll-form-figures');
const { saveCredit, carryCredit } = require('./payroll-deposit-plan');
const { recordAuditEvent } = require('./audit-log');
const { fitAction } = require('./admin-alert-names');
const { payrollBankMatchLive, payrollEfileMode } = require('../config/feature-gates');
const { dayLabel } = require('./payroll-mercury');
const { etDateString } = require('../utils/datetime-et');
const { addStaffWorkDays } = require('../utils/staff-time-work-date');

const FORM = '941';
const KEY = 'tax-efile:';
const LINK = '/admin/tax?tab=filings';
const DOLLAR = 100; // no payment is due and no credit is carried under $1 (Instructions for Form 941, lines 14 and 15)
const ANSWER_DAYS = 3;
const DONE = ['filed', 'paid'];
const SENT = ['sending', 'transmitted', 'accepted'];
const STOPPED = ['held', 'rejected']; // only its own button moves it on
const money = (cents) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const periodName = (period) => `${period.slice(5)} ${period.slice(0, 4)}`;
const calendarKey = (filing) => `payroll:${filing.form}:${filing.period}`;
const isBusinessDay = (day) => calendar.rollIrs(day) === day;

// The last quarter that is over.
function lastQuarter(today) {
  const year = Number(today.slice(0, 4));
  const quarter = Math.ceil(Number(today.slice(5, 7)) / 3) - 1;
  return quarter ? { year, quarter } : { year: year - 1, quarter: 4 };
}
const monthsOf = ({ year, quarter }) => [1, 2, 3].map((n) => `${year}-${String((quarter - 1) * 3 + n).padStart(2, '0')}`);

// ---- The return

const SCHEDULES = { none: 'MINTAXLIABILITY', monthly: 'MONTHLY' };

// Form 941 as the service takes it, from the lines of the Forms page (payroll-form-figures.js). Pure; cents in, dollars out.
// `late`: the next quarter is over too, so its own return may be in already; an overpayment then comes back as a check.
function form941Return({ year, quarter, f941 }, { late }) {
  const line = (n) => f941.rows.find((row) => row.line === n) || {};
  const value = (n) => (line(n).value || 0) / 100;
  const tax = (n) => line(n).value2 / 100;
  const over = line('15').value >= DOLLAR;
  const recovery = late ? 'REFUND' : 'APPLYTORETURN';
  const monthly = f941.schedule === 'monthly';
  return {
    header: { TaxYr: String(year), Qtr: `Q${quarter}` },
    data: {
      Form941: {
        EmployeeCnt: line('1').value, WagesAmt: value('2'), FedIncomeTaxWHAmt: value('3'), WagesNotSubjToSSMedcrTaxInd: false,
        SocialSecurityTaxCashWagesAmt_Col1: value('5a'), SocialSecurityTaxAmt_Col2: tax('5a'),
        TaxableSocSecTipsAmt_Col1: 0, TaxOnSocialSecurityTipsAmt_Col2: 0,
        TaxableMedicareWagesTipsAmt_Col1: value('5c'), TaxOnMedicareWagesTipsAmt_Col2: tax('5c'),
        TxblWageTipsSubjAddnlMedcrAmt_Col1: value('5d'), TaxOnWageTipsSubjAddnlMedcrAmt_Col2: tax('5d'),
        TotSSMdcrTaxAmt: value('5e'), TaxOnUnreportedTips3121qAmt: 0, TotalTaxBeforeAdjustmentAmt: value('6'),
        CurrentQtrFractionsCentsAmt: value('7'), CurrentQuarterSickPaymentAmt: 0, CurrQtrTipGrpTermLifeInsAdjAmt: 0,
        TotalTaxAfterAdjustmentAmt: value('10'), PayrollTaxCreditAmt: 0, IsPayrollTaxCredit: false,
        TotTaxAfterAdjustmentAndNonRfdCr: value('12'), TotTaxDepositAmt: value('13'), BalanceDueAmt: value('14'),
        OverpaidAmt: value('15'), OverPaymentRecoveryType: over ? recovery : null,
      },
      IRSPaymentType: 'EFTPS',
      DepositScheduleType: {
        DepositorType: SCHEDULES[f941.schedule],
        MonthlyDepositor: monthly ? {
          TaxLiabilityMonth1: value('16 month 1'), TaxLiabilityMonth2: value('16 month 2'), TaxLiabilityMonth3: value('16 month 3'),
        } : null,
        SemiWeeklyDepositor: null,
        TotalQuarterTaxLiabilityAmt: value('12'),
      },
    },
  };
}

// Why this return needs a person, or null. Pure.
function problemOf({ quarter, f941, draftRuns }) {
  const value = (n) => f941.rows.find((row) => row.line === n).value;
  if (draftRuns) return `Q${quarter} still has a pay run that is not final.`;
  if (!SCHEDULES[f941.schedule]) return 'It may need Schedule B, which the portal does not fill in.';
  if (value('14') >= DOLLAR) return `${money(value('14'))} of its tax is not deposited; pay it on EFTPS and save it on the Filings page.`;
  return null;
}

// Every deposit of the quarter is paid, two business days ago or more, and seen in the bank when the bank match is on.
// Until then nothing is filed and nothing rings: each of those has its own bell.
async function depositsSettled(conn, when, today) {
  const left = calendar.previousBusinessDayIrs(calendar.previousBusinessDayIrs(today));
  const open = await conn('tax_filing_calendar as f').leftJoin('bank_transactions as bt', 'bt.matched_tax_filing_id', 'f.id')
    .where('f.source_key', 'like', 'payroll:941_deposit:%').whereRaw('substr(f.source_key, 21, 7) = ANY(?)', [monthsOf(when)])
    .where((q) => {
      q.whereNotIn('f.status', [...DONE, 'skipped']).orWhere('f.paid_date', '>', left);
      if (payrollBankMatchLive()) q.orWhere((unseen) => unseen.whereNull('bt.id').where({ 'f.filing_type': 'payroll_941_deposit', 'f.status': 'paid' }).where('f.amount_paid', '>', 0));
    }).first('f.id');
  return !open;
}

// ---- Bells (category tax, owner only)

async function ring(filing, event, { action, why, buttons, conn }) {
  // A bell that takes the notice's place takes its Hold along, so a new notice comes before anything is filed.
  if (!event.startsWith('notice:')) {
    await (conn || db)('payroll_efilings').where({ form: filing.form, period: filing.period, mode: filing.mode, status: 'notice' }).update({ noticed_on: null });
  }
  const spec = {
    area: 'Billing', action: fitAction('Billing', '', [].concat(action).map((words) => () => words)), why, severity: 'needs-you', link: LINK,
    subject: { type: 'check', id: `${KEY}${filing.form}:${filing.period}` }, doneWhen: 'filing_marked_done', who: 'person', ...(buttons ? { buttons } : {}),
  };
  const key = `${KEY}${filing.form}:${filing.period}:${filing.mode}:${event}`;
  const result = await require('./admin-alert-compose').raiseAdminAlert('tax', spec, {
    ...(conn ? { trx: conn } : {}), dedupeKey: key, dedupeOpenOnly: true, bellDefault: true,
    metadata: { event: 'tax_efile', reminder: 'tax_deadline', ownerOnly: true },
  });
  await quiet(filing, { keep: key, conn });
  return result;
}

// Closes this return's other bells.
async function quiet(filing, { keep = null, conn = db } = {}) {
  const episodes = require('./admin-alert-episodes');
  const over = (await episodes.openAdminAlertKeys(conn, `${KEY}${filing.form}:${filing.period}:${filing.mode}:`)).filter((key) => key !== keep);
  if (over.length) await episodes.closeAdminAlertKeys(conn, over, 'tax_efile', { resolution: 'This return moved on' });
}

const button = (filing, id, label) => ({ kind: 'payroll_efile', items: [{ id, label, args: { filingId: filing.id } }] });
const name = (filing) => `Form ${filing.form} for ${periodName(filing.period)}`;

const PROBLEM_WHY = {
  auth: 'The e-file service did not take the portal\'s keys.',
  credit: 'The e-file account is out of credit; add some there and the portal tries again tomorrow.',
  not_configured: 'The e-file settings are missing or do not match the gate.',
  unknown: 'The e-file service gave no clear answer; the portal asks again tomorrow and never files twice.',
};

// ---- Steps

const patch = (conn, filing, change, from) => conn('payroll_efilings').where({ id: filing.id }).whereIn('status', [].concat(from))
  .update({ ...change, updated_at: conn.fn.now() });

const audit = (trx, filing, action, actorId = null) => recordAuditEvent({
  trx, critical: true, actor_type: actorId ? 'admin' : 'system', actor_id: actorId, action, resource_type: 'payroll_efiling', resource_id: filing.id,
  metadata: { form: filing.form, period: filing.period, mode: filing.mode },
});

// The notice and its numbers are saved and rung together, or neither: nothing is filed without one.
async function notice({ conn, today, filing, digest, summary }) {
  await conn.transaction(async (trx) => {
    const [row] = await trx('payroll_efilings').insert({ ...filing, digest, summary: JSON.stringify(summary), noticed_on: today })
      .onConflict(['form', 'period', 'mode']).merge({
        digest, summary: JSON.stringify(summary), noticed_on: today, submission_id: null, record_id: null, transmitted_on: null, error_codes: null, updated_at: trx.fn.now(),
      }).where('payroll_efilings.status', 'notice').returning('*');
    if (!row) return;
    const sendDay = calendar.rollIrs(addStaffWorkDays(today, 1));
    const result = await ring(row, `notice:${digest.slice(0, 12)}`, {
      conn: trx, buttons: button(row, 'hold', 'Hold'),
      action: [`${name(row)} files ${dayLabel(sendDay)} unless held`, `check ${name(row)} before it is filed`],
      why: `Tax ${money(summary.tax)}, deposits ${money(summary.deposits)}${summary.credit ? `, ${money(summary.credit)} goes to the next quarter` : ''}${summary.refund ? `, ${money(summary.refund)} comes back from the IRS` : ''}${row.mode === 'test' ? '; a test, nothing goes to the IRS' : ''}.`,
    });
    if (!result?.id) throw new Error('The notice was not written.');
  });
}

// Takes the return to the service and on to the IRS. `filing` is `sending`: a run that stopped halfway comes back here.
async function send({ conn, today, filing, client, build }) {
  let held = filing.record_id ? { submissionId: filing.submission_id, recordId: filing.record_id } : null;
  if (!held) {
    held = await client.create(filing.form, build());
    await patch(conn, filing, { submission_id: held.submissionId, record_id: held.recordId }, 'sending');
  }
  const now = await client.status(filing.form, held);
  if (now.status.toUpperCase() === 'CREATED') {
    await client.validate(filing.form, held);
    await patch(conn, filing, { transmitted_on: today }, 'sending'); // the filing date, kept even when no answer comes back
    await client.transmit(filing.form, held);
  }
  await patch(conn, filing, { status: 'transmitted', error_codes: null }, 'sending');
  await audit(conn, filing, 'payroll.return_sent');
  await quiet(filing, { conn });
}

// From the send on, the calendar row is the return's: `from` -> `to`. Never in a test. False: a person marked it meanwhile.
async function markCalendar(trx, filing, from, change) {
  if (filing.mode === 'test') return true;
  return Boolean(await trx('tax_filing_calendar').where({ source_key: calendarKey(filing), status: from }).update({ ...change, updated_at: trx.fn.now() }));
}

const claim = (conn, filing) => conn.transaction(async (trx) => {
  if (!await patch(trx, filing, { status: 'sending' }, 'notice')) return false;
  if (await markCalendar(trx, filing, 'upcoming', { status: 'prepared' })) return true;
  await patch(trx, filing, { status: 'notice' }, 'sending'); // a person marked the row at this moment
  return false;
});

async function rejected({ conn, filing, codes }) {
  await conn.transaction(async (trx) => {
    if (!await patch(trx, filing, { status: 'rejected', error_codes: codes.join(', ') || null }, ['sending', 'transmitted'])) return;
    await markCalendar(trx, filing, 'prepared', { status: 'upcoming' });
  });
  await ring(filing, 'rejected', {
    conn, buttons: button(filing, 'again', 'Try again'), action: [`fix ${name(filing)}, it was not accepted`],
    why: `Nothing is filed yet; the e-file account says why${codes.length ? ` (${codes.slice(0, 2).join(', ')})` : ''}.`,
  });
}

async function accepted({ conn, today, filing }) {
  const credit = filing.summary.credit;
  await conn.transaction(async (trx) => {
    if (!await patch(trx, filing, { status: 'accepted', settled_at: trx.fn.now() }, 'transmitted')) return;
    await markCalendar(trx, filing, 'prepared', { status: 'filed', filed_date: filing.transmitted_on, confirmation_number: filing.submission_id });
    if (filing.mode === 'live' && credit) await saveCredit(trx, { quarter: filing.period, cents: credit, today });
    await audit(trx, filing, 'payroll.return_accepted');
  });
  await quiet(filing, { conn });
  if (filing.mode === 'test') return;
  const row = await conn('tax_filing_calendar').where({ source_key: calendarKey(filing) }).first('id');
  if (row) await require('./tax-deadline-reminders').closeBellsForFiling(row.id, { conn });
  await calendar.syncPayrollFilingsSafe({ conn, today });
}

async function follow({ conn, today, filing, client }) {
  const { status, codes } = await client.status(filing.form, { submissionId: filing.submission_id, recordId: filing.record_id });
  const word = status.toUpperCase();
  if (word === 'ACCEPTED') return accepted({ conn, today, filing });
  if (word === 'REJECTED') return rejected({ conn, filing, codes });
  if (addStaffWorkDays(filing.transmitted_on, ANSWER_DAYS) < today) {
    await ring(filing, 'waiting', { conn, action: [`check ${name(filing)} in the e-file account`], why: 'The IRS has not answered yet; the portal keeps asking.' });
  }
  return null;
}

// What is not the owner's numbers: a refusal settles the return, anything else is tried again tomorrow.
async function failed({ conn, filing, error }) {
  if (error.kind === 'rejected' && filing.status === 'sending') return rejected({ conn, filing, codes: error.codes });
  logger.error(`[payroll-efile] ${filing.form} ${filing.period}: ${error.name === 'EfileError' ? error.message : error.code || error.name}`);
  return ring(filing, 'problem', { conn, action: [`check why ${name(filing)} is not filed`], why: PROBLEM_WHY[error.kind] || PROBLEM_WHY.unknown });
}

const digestOf = (record) => crypto.createHash('sha256').update(JSON.stringify(record)).digest('hex');
const summaryOf = ({ f941 }, { late }) => {
  const value = (n) => f941.rows.find((row) => row.line === n).value;
  const over = value('15') >= DOLLAR ? value('15') : 0;
  return { tax: value('12'), deposits: value('13'), credit: late ? 0 : over, refund: late ? over : 0 };
};

// Every quarter that is over, the oldest first: one that was held or not accepted can still be open when the next one ends.
async function endedQuarters(conn, today) {
  const last = lastQuarter(today);
  const rows = await conn('tax_filing_calendar').whereRaw('source_key ~ ?', [`^payroll:${FORM}:[0-9]{4}-Q[1-4]$`]).orderBy('source_key').pluck('source_key');
  return rows.map((key) => ({ year: Number(key.slice(-7, -3)), quarter: Number(key.slice(-1)) }))
    .filter((when) => when.year < last.year || (when.year === last.year && when.quarter <= last.quarter));
}

// One quarter: its notice, or its send once the notice is a business day old and the numbers are the same.
async function advance({ conn, today, mode, client, when }) {
  const filing = filingOf(when, mode);
  const saved = await readFiling(conn, filing);
  if (SENT.includes(saved?.status)) return null;
  const row = await conn('tax_filing_calendar').where({ source_key: calendarKey(filing), status: 'upcoming' }).first('id');
  if (!row) return quiet(filing, { conn }); // a person filed it or set it aside
  if (STOPPED.includes(saved?.status)) return null;
  if (!await depositsSettled(conn, when, today)) return null;
  const [figures, draftRuns] = await Promise.all([
    readFormFigures({ ...when, conn }),
    conn('payroll_runs').where({ status: 'draft' }).whereRaw("to_char(pay_date, 'YYYY-MM') = ANY(?)", [monthsOf(when)]).first('id'),
  ]);
  const why = problemOf({ ...figures, draftRuns });
  if (why) return ring(filing, 'problem', { conn, action: [`check ${name(filing)}, it is not filed`], why });
  const late = filing.period !== filingOf(lastQuarter(today), mode).period;
  const record = form941Return(figures, { late });
  const digest = digestOf(record);
  if (!saved?.noticed_on || saved.digest !== digest) return notice({ conn, today, filing, digest, summary: summaryOf(figures, { late }) });
  if (saved.noticed_on >= today || !isBusinessDay(today) || !await claim(conn, saved)) return null;
  return step({ conn, filing: { ...saved, status: 'sending' } }, (claimed) => send({ conn, today, filing: claimed, client, build: () => record }));
}

const filingOf = ({ year, quarter }, mode) => ({ form: FORM, period: `${year}-Q${quarter}`, mode });
const readFiling = (conn, { form, period, mode }) => conn('payroll_efilings').where({ form, period, mode })
  .first('*', conn.raw("to_char(noticed_on, 'YYYY-MM-DD') as noticed_on"), conn.raw("to_char(transmitted_on, 'YYYY-MM-DD') as transmitted_on"));

const step = (ctx, run) => run(ctx.filing).catch((error) => failed({ ...ctx, error }));

// A return stopped halfway: with a record at the service it goes on from there; without one nothing was sent, so it is
// noticed again with the numbers of now.
async function resume({ conn, today, filing, client }) {
  if (filing.status === 'transmitted') return follow({ conn, today, filing, client });
  if (filing.record_id) return send({ conn, today, filing, client });
  return conn.transaction(async (trx) => {
    await patch(trx, filing, { status: 'notice', noticed_on: null }, 'sending');
    await markCalendar(trx, filing, 'prepared', { status: 'upcoming' });
  });
}

// Settings that are missing ring for each return still to file, never over the bell of one that waits for a person's button.
async function notConfigured({ conn, today, mode }) {
  for (const when of await endedQuarters(conn, today)) {
    const filing = filingOf(when, mode);
    const saved = await readFiling(conn, filing);
    const open = await conn('tax_filing_calendar').where({ source_key: calendarKey(filing) }).whereIn('status', ['upcoming', 'prepared']).first('id');
    if (!open || saved?.status === 'accepted' || STOPPED.includes(saved?.status)) continue;
    await failed({ conn, filing, error: { name: 'EfileError', kind: 'not_configured', message: 'not configured' } });
  }
}

async function runDaily({ conn = db, today = etDateString(), client = createEfileClient() } = {}) {
  const mode = payrollEfileMode();
  if (mode === 'off') return { skipped: 'gate_off' };
  if (!client.configured || client.test !== (mode === 'test')) {
    await notConfigured({ conn, today, mode });
    return { skipped: 'not_configured' };
  }
  const open = await conn('payroll_efilings').where({ mode }).whereIn('status', ['sending', 'transmitted']).orderBy('period').select('form', 'period', 'mode');
  for (const key of open) {
    const filing = await readFiling(conn, key);
    await step({ conn, filing }, () => resume({ conn, today, filing, client }));
  }
  const moved = mode === 'live' && await conn.transaction((trx) => carryCredit(trx, { today }));
  if (moved) await calendar.syncPayrollFilingsSafe({ conn, today });
  // A quarter waits while the one before it is at the IRS with a credit for it.
  const credit = await conn('payroll_efilings').where({ mode }).whereIn('status', ['sending', 'transmitted'])
    .whereRaw("(summary->>'credit')::bigint > 0").orderBy('period').first('period');
  const ready = (await endedQuarters(conn, today)).filter((when) => !credit || filingOf(when, mode).period <= credit.period);
  for (const when of ready) await advance({ conn, today, mode, client, when });
  return { mode };
}

// Hold on the notice; Try again on a return that was held or not accepted. Neither files anything by itself: Try again
// brings a new notice with the numbers of the next morning.
const buttonHandler = {
  live: () => payrollEfileMode() !== 'off',
  async run({ item, technicianId }) {
    const filing = await db('payroll_efilings').whereRaw('id::text = ?', [String(item.args?.filingId)]).first();
    if (!filing) return { ok: false, code: 'not_found', message: 'This return is not in the portal.' };
    const hold = item.id === 'hold';
    const change = hold ? { status: 'held' } : { status: 'notice', noticed_on: null, submission_id: null, record_id: null, transmitted_on: null, error_codes: null };
    const moved = await db.transaction(async (trx) => {
      if (!await patch(trx, filing, change, hold ? ['notice'] : ['held', 'rejected'])) return false;
      await audit(trx, filing, hold ? 'payroll.return_held' : 'payroll.return_retried', technicianId);
      return true;
    });
    if (!moved) return { ok: false, code: 'changed', message: hold ? 'It is too late to hold: this return is on its way.' : 'This return is already on its way.' };
    if (!hold) return { ok: true, message: 'A new notice comes tomorrow morning.', resolution: 'Trying again' };
    await ring(filing, 'held', {
      action: [`file ${name(filing)}, you are holding it`], why: 'The portal does not file it while it is held.', buttons: button(filing, 'again', 'Release'),
    });
    return { ok: true, message: 'Held. The portal does not file it.', resolution: 'Held' };
  },
};

module.exports = { runDaily, form941Return, problemOf, lastQuarter, buttonHandler };
