/**
 * What the owner sees and sets for automatic paychecks (Staff > Pay > Runs; GATE_PAYROLL_AUTO_PAY on or `shadow`): the
 * limits, Stop, Hold and Release of the week on its way, and the OK of where each person is paid. payroll-auto-pay.js does
 * the work and payroll-direct-pay.js reads every one of these again as it takes a payment. Nothing here sends money.
 */
const { createHmac, timingSafeEqual } = require('node:crypto');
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

const SCREEN_WAIT_MS = 2500; // docs/speed-rules.md: no outside call holds a screen longer
const dollars = Joi.number().positive().max(1000000).precision(2);
const SCHEMAS = {
  settings: Joi.object({ stopped: Joi.boolean().strict().required(), check: dollars.label('Most per paycheck'), week: dollars.label('Most per week') }).and('check', 'week'),
  release: Joi.object({ token: Joi.string().max(200).required() }),
  payee: Joi.object({ token: Joi.string().max(200).required() }),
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
const weekRow = (conn, weekStart) => conn('payroll_auto_pay_weeks').where({ week_start: weekStart });

// The problems Release settles: the owner looked at the numbers.
const RELEASES = /^(held$|changed$|odd-)/;

// A problem the owner just settled leaves the screen now; the job asks everything again on its next pass, within 15 minutes.
async function settle(trx, weekStart, pattern) {
  await trx.raw(`UPDATE payroll_auto_pay_weeks SET problems = (SELECT COALESCE(jsonb_agg(p), '[]') FROM jsonb_array_elements(problems) p WHERE p->>'key' !~ ?)
    WHERE week_start = ?`, [pattern, weekStart]);
}

// ---- The screen

// Where each paycheck of the run stands: `none` ($0), `paper` (a written check is on record), `out`, `unsure` (taken, and
// Mercury has not said yes), `hand` or `left`.
async function checksOf(conn, weekStart, run) {
  const rows = await conn('payroll_payments').where({ week_start: weekStart }).select('technician_id', 'path', 'state', 'claimed_at');
  const inBank = new Set((await bankPaid(conn, run.checks.map((check) => check.id))).map((row) => row.id));
  return snapshot(run).map(({ sends, ...check }, i) => {
    const mine = rows.filter((row) => row.technician_id === check.technicianId);
    const standing = [
      ['none', check.netCents <= 0],
      ['paper', Boolean(run.checks[i].checkNumber) || mine.some((row) => row.state === 'paper')],
      ['out', inBank.has(run.checks[i].id) || mine.some((row) => ['approved', 'sent'].includes(row.state))],
      ['unsure', mine.some((row) => row.path === 'direct' && row.claimed_at)],
      ['hand', !sends || mine.some((row) => row.path !== 'direct')],
    ].find(([, yes]) => yes);
    return { ...check, status: standing ? standing[0] : 'left' };
  });
}

const NO_RUN = { id: null, payDate: null, checks: [], token: null };
async function weekView(conn, week, now, live) {
  if (!week) return null;
  const weekStart = dateOnlyString(week.week_start);
  // Release is offered only when it is all that is missing: any other problem would still stop the pay.
  const waits = Boolean(week.held_at || week.problems.length) && week.problems.every(({ key }) => RELEASES.test(key));
  // The saved run: working a draft out again takes many look-ups, so only Release does it (and the job, on every pass).
  const saved = live === undefined ? await payrollRuns.liveRunOf(weekStart, conn) : live;
  const run = saved ? payrollRuns.savedRun(saved) : NO_RUN;
  const checks = await checksOf(conn, weekStart, run);
  const left = checks.some((check) => check.status === 'left');
  return {
    weekStart, runId: run.id, mode: week.mode, payDate: run.payDate, sendOn: calendarFor(weekStart).sendOn,
    noticed: Boolean(week.noticed_at), held: Boolean(week.held_at), checks,
    canHold: left && !week.held_at, canRelease: left && waits && now < new Date(week.send_until), token: waits ? run.token : null,
  };
}

// W-2 people paid by bank whose payee has no OK, and anyone the last pass stopped at, also after they left: their last pay waits too.
async function payeesToCheck(conn, problems) {
  const flagged = problems.filter(({ key }) => key.startsWith('payee-')).map(({ key }) => key.slice(6));
  const rows = await conn('technicians as t').leftJoin('payroll_recipient_oks as o', 'o.technician_id', 't.id')
    .where({ 't.employment_type': 'w2', 't.pay_method': 'bank_transfer' }).whereNotNull('t.mercury_recipient_id')
    .where((q) => q.whereIn('t.id', flagged).orWhereRaw("(t.employment_status = 'active' AND o.recipient_id IS DISTINCT FROM t.mercury_recipient_id)"))
    .orderBy('t.name').select('t.id', 't.name');
  return rows.map(({ id, name }) => ({ technicianId: id, name }));
}

// What stops pay, in words. A hold, a stop and missing limits show in their own way.
function problemsOf(row, found) {
  const serverLimits = limitsOf({ max_check_cents: 1e12, max_week_cents: 1e12 });
  return [
    ...(serverLimits ? [] : [{ key: 'server', why: 'The safety limits on the server are missing. Ask Claude to set them.' }]),
    ...(row.max_check_cents && row.max_week_cents ? [] : [{ key: 'limits', why: 'Set the limits in Settings. Nothing goes out without them.' }]),
    ...found.filter(({ key }) => !['held', 'stopped', 'no-limit'].includes(key))
      .map((one) => (one.key.startsWith('blocked-') ? { ...one, why: 'The pay run cannot work out this paycheck.' } : one)),
  ];
}

// `live`: last week's run when it was read already, null for none.
async function overview({ conn = db, now = new Date(), live } = {}) {
  const row = await settingsRow(conn).first();
  const week = await weekRow(conn, lastWeek(etDateString(now))).first();
  const found = week ? week.problems : [];
  const limit = (cents) => (cents == null ? null : Number(cents) / 100);
  return {
    mode: autoPayMode(), stopped: Boolean(row.stopped_at),
    limits: { check: limit(row.max_check_cents), week: limit(row.max_week_cents) },
    problems: problemsOf(row, found), week: await weekView(conn, week, now, live), payees: await payeesToCheck(conn, found),
  };
}

/** Staff > Pay > Runs: the list and the card above it. Last week's run is read once for both. */
async function runsScreen({ conn = db, now = new Date() } = {}) {
  const runs = await payrollRuns.readRuns(conn);
  const live = await payrollRuns.liveRunOf(lastWeek(etDateString(now)), conn, runs);
  const [list, autoPay] = await Promise.all([payrollRuns.listRuns(conn, runs, live), overview({ conn, now, live })]);
  return { runs: list, autoPay };
}

// ---- What the owner sets

/** The switch and the limits, saved together: pay never starts again under the limits that were being replaced. */
async function saveSettings(input, actorId, { conn = db, now = new Date() } = {}) {
  const { stopped, ...wanted } = read('settings', input);
  for (const key of Object.keys(wanted)) {
    const ceiling = Number(process.env[ENV_CEILINGS[key]]);
    if (ceiling > 0 && wanted[key] > ceiling) throw new PayrollError(400, `The server allows ${money(ceiling * 100)} at most for one ${key === 'check' ? 'paycheck' : 'week'}.`);
  }
  const limits = wanted.check ? { max_check_cents: Math.round(wanted.check * 100), max_week_cents: Math.round(wanted.week * 100) } : {};
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await settingsRow(trx).update({ ...limits, stopped_at: stopped ? trx.raw('COALESCE(stopped_at, now())') : null, updated_by: actorId, updated_at: trx.fn.now() });
    if (wanted.check) await settle(trx, lastWeek(etDateString(now)), '^(no-limit|over-)');
    if (!stopped) await settle(trx, lastWeek(etDateString(now)), '^stopped$');
    await audit(trx, actorId, 'auto_pay_settings_saved', { stopped, ...limits });
  });
}

// The screen's Hold is for the week it shows; the notice's Hold button calls holdWeek itself.
async function holdShown(weekStart, actorId, { conn = db, now = new Date() } = {}) {
  if (weekStart !== lastWeek(etDateString(now))) throw new PayrollError(404, 'No pay is on its way for that week.');
  return holdWeek(weekStart, actorId, conn);
}

// Lets the numbers on the owner's screen go: ends a Hold, and OKs pay that changed after the notice or is far above usual.
// Every other rule still stops it. The token is those numbers, so a change since the screen loaded is refused.
const CHANGED = 'The numbers just changed. Look at the new ones first.';
async function releaseWeek(weekStart, input, actorId, { conn = db, now = new Date() } = {}) {
  const { token } = read('release', input);
  const old = await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    const week = weekStart === lastWeek(etDateString(now)) && await weekRow(trx, weekStart).forUpdate().first();
    const live = week && await payrollRuns.liveRunOf(weekStart, trx);
    if (!live) throw new PayrollError(404, 'No pay is on its way for that week.');
    if (now >= new Date(week.send_until)) throw new PayrollError(409, 'It is too late for the portal to send this pay. Pay it by hand.');
    const run = await payrollRuns.getRun(live.run.id, trx, live);
    if (run.stale) return run.id;
    if (payrollRuns.savedRun(live).token !== token) throw new PayrollError(409, CHANGED);
    await trx('payroll_auto_pay_weeks').where({ week_start: weekStart }).update({
      run_id: run.id, token: run.token, checks: JSON.stringify(snapshot(run)), noticed_at: now, held_at: null, held_by: null, released_at: now, released_by: actorId, updated_at: now,
    });
    await settle(trx, weekStart, RELEASES.source);
    await audit(trx, actorId, 'auto_pay_released', { week_start: weekStart, run_id: run.id });
    return null;
  });
  if (!old) return;
  // Hours or pay moved since the draft was saved: bring it up to date, so the numbers looked at next are the ones of now.
  await payrollRuns.recomputeRun(old, actorId, conn);
  throw new PayrollError(409, CHANGED);
}

// ---- Where pay goes

async function payeeOf(technicianId, client, conn, salt) {
  const tech = await conn('technicians').where({ id: technicianId, employment_type: 'w2' }).first('mercury_recipient_id');
  const recipientId = tech?.mercury_recipient_id;
  if (!recipientId) throw new PayrollError(409, 'Add this person\'s Mercury recipient first.');
  const found = await client.recipientFingerprint(recipientId, salt)
    .catch((err) => { throw new PayrollError(502, err.code === 'no_bank_details' ? 'Mercury has no bank account for this person yet.' : 'Mercury did not answer. Try again.'); });
  if (found.status !== 'active') throw new PayrollError(409, 'Mercury shows this recipient as deleted.');
  // Names exactly these bank details without giving them, or their hash, away: signed with the server's own key.
  const seal = createHmac('sha256', process.env.JWT_SECRET).update(JSON.stringify(['auto-pay-payee', technicianId, recipientId, found.fingerprint])).digest('hex');
  return { recipientId, mercuryName: found.name, fingerprint: found.fingerprint, token: `${found.fingerprint.split(':')[0]}:${seal}` };
}
const screenClient = () => createClient({ timeoutMs: SCREEN_WAIT_MS });

/** The name Mercury has for where this person is paid, and a token of the bank details behind it. Never a number. */
async function getPayee(technicianId, { client = screenClient(), conn = db } = {}) {
  const { mercuryName, token } = await payeeOf(technicianId, client, conn);
  return { mercuryName, token };
}

/** The owner's OK of the bank details they checked: the token must still name what Mercury has now. */
async function okPayee(technicianId, input, actorId, { client = screenClient(), conn = db, now = new Date() } = {}) {
  const shown = Buffer.from(read('payee', input).token);
  const { recipientId, fingerprint, token } = await payeeOf(technicianId, client, conn, String(shown));
  if (shown.length !== token.length || !timingSafeEqual(shown, Buffer.from(token))) throw new PayrollError(409, 'This bank account changed in Mercury just now. Review it again.');
  await conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await trx('payroll_recipient_oks').insert({ technician_id: technicianId, recipient_id: recipientId, fingerprint, ok_by: actorId, ok_at: now }).onConflict('technician_id').merge();
    await settle(trx, lastWeek(etDateString(now)), `^payee-${technicianId}$`);
    await audit(trx, actorId, 'auto_pay_payee_ok', { technician_id: technicianId, recipient_id: recipientId });
  });
}

module.exports = { overview, runsScreen, saveSettings, holdShown, releaseWeek, getPayee, okPayee };
