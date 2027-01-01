/**
 * The one place that sends a paycheck with no approval in Mercury (owner 2027-01-01), for payroll-auto-pay.js behind
 * GATE_PAYROLL_AUTO_PAY=true. It takes a payment row's id and nothing else: amount, payee and account come from the row.
 *
 * Order: read the payee's bank details again and compare them with the owner's OK; claim the row in one transaction
 * under the payroll lock, where every rule is asked again (gate, Stop, Hold, limits, the saved paycheck); commit; then
 * one POST. A row is claimed once, ever. A lost answer is `unknown`: payroll-mercury-poller.js looks for it at Mercury,
 * and nothing sends it again. Errors say why in plain words, with no ids and no bank details.
 */
const db = require('../models/db');
const { lockPayrollMutations } = require('./payroll-lock');
const { dispatch } = require('./payroll-mercury');

const ENV_CEILINGS = { check: 'PAYROLL_AUTO_PAY_MAX_CHECK_DOLLARS', week: 'PAYROLL_AUTO_PAY_MAX_WEEK_DOLLARS' };

// Required at call time, like every gate read here: a flip needs no restart.
const autoPayMode = () => require('../config/feature-gates').payrollAutoPayMode();

// The most one paycheck and one week may pay, in cents: the lower of the owner's saved limit and the server ceiling.
// Null while any of the four is missing, and then nothing is sent.
function limitsOf(settings, env = process.env) {
  const caps = { check: Number(settings?.max_check_cents), week: Number(settings?.max_week_cents) };
  const out = {};
  for (const key of ['check', 'week']) {
    const ceiling = Math.round(Number(env[ENV_CEILINGS[key]]) * 100);
    if (!(caps[key] > 0) || !(ceiling > 0)) return null;
    out[key] = Math.min(caps[key], ceiling);
  }
  return out;
}

// Whether Mercury still pays this person where the owner said OK. Returns a reason when not.
async function recipientProblem(readClient, { recipientId, ok }) {
  if (!ok || ok.recipient_id !== recipientId) return 'recipient_not_ok';
  const now = await readClient.recipientFingerprint(recipientId, ok.fingerprint);
  return now.fingerprint === ok.fingerprint && now.status === 'active' ? null : 'recipient_changed';
}

// Every rule, asked inside the claiming transaction. Returns a reason, or null when the row may go. Pure.
function refusalOf({ row, settings, week, now, sentCents, accountId }) {
  const limits = limitsOf(settings);
  const amount = Number(row.amount_cents);
  const rules = [
    ['gate_off', autoPayMode() !== 'live'],
    ['stopped', Boolean(settings?.stopped_at)],
    ['held', !week || week.mode !== 'live' || Boolean(week.held_at)],
    ['too_late', !week?.send_until || now >= new Date(week.send_until)],
    ['account_changed', row.account_id !== accountId],
    ['recipient_changed', row.recipient_id !== row.current_recipient_id],
    ['numbers_changed', row.check_status !== 'finalized' || Number(row.net_cents) !== amount || row.run_id !== week?.run_id],
    ['no_limit', !limits],
    ['over_check', limits && amount > limits.check],
    ['over_week', limits && sentCents + amount > limits.week],
  ];
  return (rules.find(([, broken]) => broken) || [null])[0];
}

const rowQuery = (conn, id) => conn('payroll_payments as p').join('payroll_checks as c', 'c.id', 'p.check_id')
  .join('technicians as t', 't.id', 'p.technician_id')
  .where({ 'p.id': id, 'p.path': 'direct', 'p.state': 'queued' }).whereNull('p.claimed_at')
  .select('p.*', 'c.status as check_status', 'c.net_cents', 'c.run_id', 't.mercury_recipient_id as current_recipient_id',
    conn.raw("to_char(c.pay_date, 'YYYY-MM-DD') as pay_date"));

// The paychecks among these that a bank line in Bank Import already paid.
const bankPaid = (conn, checkIds) => conn('bank_transactions').whereIn('matched_payroll_check_id', checkIds).select('matched_payroll_check_id as id');

// Takes the row for this one send, or says why not.
async function claim(trx, id, { clock, accountId }) {
  await lockPayrollMutations(trx);
  const now = clock(); // after the wait for the lock
  const row = await rowQuery(trx, id).forUpdate('p', 'c').first();
  if (!row) return { reason: 'already_taken' };
  // Asked after the paycheck is locked: Bank Import locks it too when it links a payment made outside the portal.
  if (await bankPaid(trx, [row.check_id]).first()) return { reason: 'already_paid' };
  const settings = await trx('payroll_auto_pay_settings').where({ id: 1 }).forUpdate().first();
  const week = await trx('payroll_auto_pay_weeks').where({ week_start: row.week_start }).forUpdate().first();
  const sent = await trx('payroll_payments').where({ week_start: row.week_start, path: 'direct' }).whereNotNull('claimed_at')
    .sum('amount_cents as cents').first();
  const reason = refusalOf({ row, settings, week, now, sentCents: Number(sent.cents || 0), accountId });
  if (reason) return { reason };
  await trx('payroll_payments').where({ id }).update({ claimed_at: now, updated_at: trx.fn.now() });
  return { row };
}

/** Sends one queued direct payment. Returns { state } after the POST, or { reason } when nothing was sent. */
async function sendDirectPayment(paymentId, { sendClient, readClient, conn = db, clock = () => new Date() }) {
  const row = await rowQuery(conn, paymentId).first();
  if (!row) return { reason: 'already_taken' };
  const ok = await conn('payroll_recipient_oks').where({ technician_id: row.technician_id }).first();
  let reason;
  try {
    reason = await recipientProblem(readClient, { recipientId: row.recipient_id, ok });
  } catch {
    reason = 'recipient_unread';
  }
  if (reason) return { reason };
  const claimed = await conn.transaction((trx) => claim(trx, paymentId, { clock, accountId: sendClient.accountId }));
  if (claimed.reason) return claimed;
  // Committed. From here the row can only end as sent, failed or unknown.
  return dispatch(claimed.row, sendClient, conn);
}

module.exports = { ENV_CEILINGS, autoPayMode, limitsOf, recipientProblem, bankPaid, sendDirectPayment };
