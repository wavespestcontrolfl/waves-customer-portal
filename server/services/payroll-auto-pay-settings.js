/**
 * What the owner sees and sets for automatic paychecks (Staff > Pay > Runs; GATE_PAYROLL_AUTO_PAY on or `shadow`): the
 * limits, Stop, Hold and Release of the week on its way, and the OK of where each person is paid. payroll-auto-pay.js does
 * the work and payroll-direct-pay.js reads every one of these again as it takes a payment. Nothing here sends money.
 */
const Joi = require('joi');
const db = require('../models/db');
const payrollRuns = require('./payroll-runs');
const { PayrollError } = require('./payroll-w4');
const { recordAuditEvent } = require('./audit-log');
const { lockPayrollMutations } = require('./payroll-lock');
const { createClient } = require('./mercury-client');
const { ENV_CEILINGS, autoPayMode, bankPaid, limitsOf } = require('./payroll-direct-pay');
const { calendarFor, holdWeek, lastWeek, snapshot } = require('./payroll-auto-pay');
const { money } = require('./payroll-auto-pay-alerts');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const dollars = Joi.number().positive().max(1000000).precision(2).required();
const SCHEMAS = {
  limits: Joi.object({ check: dollars.label('Most for one paycheck'), week: dollars.label('Most for one week') }),
  stop: Joi.object({ stopped: Joi.boolean().strict().required() }),
  release: Joi.object({ token: Joi.string().max(200).required() }),
  payee: Joi.object({ recipientId: Joi.string().max(64).required(), mercuryName: Joi.string().allow('').max(200).required() }),
};
function read(schema, input) {
  const { value, error } = SCHEMAS[schema].validate(input || {}, { errors: { wrap: { label: false } } });
  if (error) throw new PayrollError(400, error.details[0].message);
  return value;
}
const audit = (trx, actorId, action, metadata) => recordAuditEvent({
  trx, critical: true, actor_type: 'admin', actor_id: actorId, action: `payroll.${action}`, resource_type: 'payroll_auto_pay', resource_id: null, metadata,
});
const settingsRow = (conn) => conn('payroll_auto_pay_settings').where({ id: 1 });
const openRunOf = (conn, weekStart) => conn('payroll_runs').where({ week_start: weekStart }).whereNot({ status: 'voided' }).first('id');
const weekRow = (conn, weekStart) => conn('payroll_auto_pay_weeks').where({ week_start: weekStart });

// The problems Release settles: the owner looked at the numbers.
const RELEASES = /^(held$|changed$|odd-)/;

// A problem the owner just settled leaves the screen now; the job asks everything again on its next pass, within 15 minutes.
async function settle(trx, weekStart, pattern) {
  await trx.raw(`UPDATE payroll_auto_pay_weeks SET problems = (SELECT COALESCE(jsonb_agg(p), '[]') FROM jsonb_array_elements(problems) p WHERE p->>'key' !~ ?)
    WHERE week_start = ?`, [pattern, weekStart]);
}

// ---- The screen

async function weekView(conn, week, now) {
  if (!week) return null;
  const weekStart = dateOnlyString(week.week_start);
  const open = await openRunOf(conn, weekStart);
  const run = open && await payrollRuns.getRun(open.id, conn);
  const out = new Set((await conn('payroll_payments').where({ week_start: weekStart }).whereRaw("(path <> 'direct' OR claimed_at IS NOT NULL)").select('technician_id')).map((row) => row.technician_id));
  const inBank = new Set((await bankPaid(conn, run ? run.checks.map((check) => check.id) : [])).map((row) => row.id));
  const checks = run ? snapshot(run).map((check, i) => ({ ...check, out: out.has(check.technicianId) || inBank.has(run.checks[i].id) })) : [];
  const left = checks.some((check) => check.sends && !check.out);
  // Release is offered only when it is all that is missing: any other problem would still stop the pay.
  const waits = (week.held_at || week.problems.length) && week.problems.every(({ key }) => RELEASES.test(key));
  return {
    weekStart, mode: week.mode, payDate: run ? run.payDate : null, sendOn: calendarFor(weekStart).sendOn,
    noticed: Boolean(week.noticed_at), held: Boolean(week.held_at), checks,
    canHold: left && !week.held_at, canRelease: Boolean(left && waits && !run.stale) && now < new Date(week.send_until), token: run ? run.token : null,
  };
}

// W-2 people paid by bank whose payee has no OK, or whose OK the last pass found out of date.
async function payeesToCheck(conn, problems) {
  const flagged = problems.filter(({ key }) => key.startsWith('payee-')).map(({ key }) => key.slice(6));
  const rows = await conn('technicians as t').leftJoin('payroll_recipient_oks as o', 'o.technician_id', 't.id')
    .where({ 't.employment_type': 'w2', 't.pay_method': 'bank_transfer', 't.employment_status': 'active' }).whereNotNull('t.mercury_recipient_id')
    .where((q) => q.whereRaw('o.recipient_id IS DISTINCT FROM t.mercury_recipient_id').orWhereIn('t.id', flagged))
    .orderBy('t.name').select('t.id', 't.name');
  return rows.map(({ id, name }) => ({ technicianId: id, name }));
}

// What stops pay, in words. A hold, a stop and missing limits show in their own way.
function problemsOf(row, found) {
  const serverLimits = limitsOf({ max_check_cents: 1e12, max_week_cents: 1e12 });
  return [
    ...(serverLimits ? [] : [{ key: 'server', why: 'The server\'s own pay limits are not set, so nothing goes out.' }]),
    ...(row.max_check_cents && row.max_week_cents ? [] : [{ key: 'limits', why: 'Set the limits. Nothing goes out without them.' }]),
    ...found.filter(({ key }) => !['held', 'stopped', 'no-limit'].includes(key)),
  ];
}

async function overview({ conn = db, now = new Date() } = {}) {
  const row = await settingsRow(conn).first();
  const week = await weekRow(conn, lastWeek(etDateString(now))).first();
  const found = week ? week.problems : [];
  const limit = (cents) => (cents == null ? null : Number(cents) / 100);
  return {
    mode: autoPayMode(), stopped: Boolean(row.stopped_at),
    limits: { check: limit(row.max_check_cents), week: limit(row.max_week_cents) },
    problems: problemsOf(row, found), week: await weekView(conn, week, now), payees: await payeesToCheck(conn, found),
  };
}

// ---- What the owner sets

async function setLimits(input, actorId, { conn = db, now = new Date() } = {}) {
  const wanted = read('limits', input);
  for (const key of ['check', 'week']) {
    const ceiling = Number(process.env[ENV_CEILINGS[key]]);
    if (ceiling > 0 && wanted[key] > ceiling) throw new PayrollError(400, `The server allows ${money(ceiling * 100)} at most for one ${key === 'check' ? 'paycheck' : 'week'}.`);
  }
  const cents = { max_check_cents: Math.round(wanted.check * 100), max_week_cents: Math.round(wanted.week * 100) };
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await settingsRow(trx).update({ ...cents, updated_by: actorId, updated_at: trx.fn.now() });
    await settle(trx, lastWeek(etDateString(now)), '^(no-limit|over-)');
    await audit(trx, actorId, 'auto_pay_limits_set', cents);
  });
}

async function setStopped(input, actorId, { conn = db, now = new Date() } = {}) {
  const { stopped } = read('stop', input);
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await settingsRow(trx).update({ stopped_at: stopped ? trx.fn.now() : null, updated_by: actorId, updated_at: trx.fn.now() });
    if (!stopped) await settle(trx, lastWeek(etDateString(now)), '^stopped$');
    await audit(trx, actorId, stopped ? 'auto_pay_stopped' : 'auto_pay_started', {});
  });
}

// The screen's Hold is for the week it shows; the notice's Hold button calls holdWeek itself.
async function holdShown(weekStart, actorId, { conn = db, now = new Date() } = {}) {
  if (weekStart !== lastWeek(etDateString(now))) throw new PayrollError(404, 'No pay is on its way for that week.');
  return holdWeek(weekStart, actorId, conn);
}

// Lets the numbers on the owner's screen go: ends a Hold, and OKs pay that changed after the notice or is far above usual.
// Every other rule still stops it. The token is those numbers, so a change since the screen loaded is refused.
async function releaseWeek(weekStart, input, actorId, { conn = db, now = new Date() } = {}) {
  const { token } = read('release', input);
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    const week = weekStart === lastWeek(etDateString(now)) && await weekRow(trx, weekStart).forUpdate().first();
    const open = week && await openRunOf(trx, weekStart);
    if (!open) throw new PayrollError(404, 'No pay is on its way for that week.');
    if (now >= new Date(week.send_until)) throw new PayrollError(409, 'It is too late for the portal to send this pay. Pay it by hand.');
    const run = await payrollRuns.getRun(open.id, trx);
    if (run.stale || run.token !== token) throw new PayrollError(409, 'The numbers just changed. Look at the new ones first.');
    await trx('payroll_auto_pay_weeks').where({ week_start: weekStart }).update({
      run_id: run.id, token, checks: JSON.stringify(snapshot(run)), noticed_at: now, held_at: null, held_by: null, released_at: now, released_by: actorId, updated_at: now,
    });
    await settle(trx, weekStart, RELEASES.source);
    await audit(trx, actorId, 'auto_pay_released', { week_start: weekStart, run_id: run.id });
  });
}

// ---- Where pay goes

async function payeeOf(technicianId, client, conn) {
  const tech = await conn('technicians').where({ id: technicianId, employment_type: 'w2' }).first('mercury_recipient_id');
  if (!tech?.mercury_recipient_id) throw new PayrollError(409, 'Add this person\'s Mercury recipient first.');
  const found = await client.recipientFingerprint(tech.mercury_recipient_id)
    .catch((err) => { throw new PayrollError(502, err.code === 'no_bank_details' ? 'Mercury has no bank account for this person yet.' : 'Mercury did not answer. Try again.'); });
  if (found.status !== 'active') throw new PayrollError(409, 'Mercury shows this recipient as deleted.');
  return { recipientId: tech.mercury_recipient_id, mercuryName: found.name, fingerprint: found.fingerprint };
}

/** The name Mercury has for where this person is paid. Never the hash, and never a number. */
async function getPayee(technicianId, { client = createClient(), conn = db } = {}) {
  const { recipientId, mercuryName } = await payeeOf(technicianId, client, conn);
  return { recipientId, mercuryName };
}

async function okPayee(technicianId, input, actorId, { client = createClient(), conn = db, now = new Date() } = {}) {
  const shown = read('payee', input);
  const { recipientId, mercuryName, fingerprint } = await payeeOf(technicianId, client, conn);
  if (recipientId !== shown.recipientId || mercuryName !== shown.mercuryName) throw new PayrollError(409, 'This changed in Mercury just now. Look again.');
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await trx('payroll_recipient_oks').insert({ technician_id: technicianId, recipient_id: recipientId, fingerprint, ok_by: actorId, ok_at: now }).onConflict('technician_id').merge();
    await settle(trx, lastWeek(etDateString(now)), `^payee-${technicianId}$`);
    await audit(trx, actorId, 'auto_pay_payee_ok', { technician_id: technicianId, recipient_id: recipientId });
  });
}

module.exports = { overview, setLimits, setStopped, holdShown, releaseWeek, getPayee, okPayee };
