/**
 * Automatic paychecks (owner 2027-01-01: "We don't want to do anything by hand. It needs to be autonomous."), dark behind
 * GATE_PAYROLL_AUTO_PAY: off (unset), `shadow` (everything except finalize and send; saves what it would have paid) or
 * `true`. Needs GATE_PAYROLL and both Mercury gates. Runs every 15 minutes in the payroll tick (scheduler.js).
 *
 * The day before pay goes out (Tuesday; earlier when a bank holiday is near pay day): approve last week's hours that have
 * no open question, draft the run, and ring the notice with each person, hours, take-home and Hold. On the send day
 * (Wednesday 8 AM ET to the cutoff, 3 PM the next business day): ask everything again. One problem holds the whole run
 * and rings. With none, finalize the exact numbers of the notice and send each paycheck once (payroll-direct-pay.js).
 *
 * The database keeps one payment per employee and pay week (migration 20270101080000). Nothing here sends twice.
 */
const db = require('../models/db');
const logger = require('./logger');
const approval = require('./timesheet-approval');
const payrollRuns = require('./payroll-runs');
const bells = require('./payroll-auto-pay-alerts');
const { PayrollError } = require('./payroll-w4');
const { recordAuditEvent } = require('./audit-log');
const { lockPayrollMutations } = require('./payroll-lock');
const { approveBy, dayLabel, insertQueued } = require('./payroll-mercury');
const { raiseKeyAlert } = require('./payroll-mercury-alerts');
const { createClient, createSendClient } = require('./mercury-client');
const { autoPayMode, bankPaid, limitsOf, recipientProblem, sendDirectPayment } = require('./payroll-direct-pay');
const { previousBusinessDayIrs, rollIrs } = require('./payroll-tax-calendar');
const { openAdminAlertMetadata } = require('./admin-alert-episodes');
const { AUTO_NOTE } = require('./timesheet-auto-approve');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { addStaffWorkDays, staffWeekStartForWorkDate, staffWorkDate, STAFF_WORK_DATE_SQL } = require('../utils/staff-time-work-date');

const START_HOUR = 8;
const CUTOFF = '15:00';
const LONG_SHIFT_MINUTES = 12 * 60;
const ODD_TIMES = 1.5;
const ODD_NEEDS = 4;
const WATCH_HOURS = { 3: 12, 4: 9 }; // Wednesday noon, Thursday 9 AM
const { money } = bells;
const lastWeek = (today) => addStaffWorkDays(staffWeekStartForWorkDate(today), -7);
const earlier = (a, b) => (a < b ? a : b);
// One thing that stops pay: its bell's words, and a key that names it.
const problem = (key, action, why, extra = {}) => ({ key, action, why, ...extra });

// ---- Days

/**
 * The days of one pay week. Pay leaves on the approve-by day (payroll-mercury.js: Wednesday), or earlier when a bank
 * holiday leaves fewer than two business days before pay day; the notice is the business day before, never before the
 * week has ended. Pay dated the 1st of a month leaves the business day before it and has no second day. Pure.
 */
function calendarFor(weekStart) {
  const payDate = payrollRuns.defaultPayDate(weekStart);
  const by = approveBy(payDate);
  const lands = previousBusinessDayIrs(addStaffWorkDays(payDate, 1));
  const firstOfMonth = by.rule === 'first_of_month';
  const sendOn = firstOfMonth ? by.date : earlier(by.date, previousBusinessDayIrs(previousBusinessDayIrs(lands)));
  const dayBefore = previousBusinessDayIrs(sendOn);
  const weekOver = addStaffWorkDays(weekStart, 7);
  const lastDay = firstOfMonth ? sendOn : rollIrs(addStaffWorkDays(sendOn, 1));
  return { payDate, sendOn, noticeOn: dayBefore < weekOver ? weekOver : dayBefore, cutoff: parseETDateTime(`${lastDay}T${CUTOFF}`) };
}

// ---- Hours

// What a person must look at before these hours are paid: { day, what }, or null. Overtime and a missing signature do not
// stop pay. A punch the office changed, added or opened again is approved by the office, never here. Pure.
function openQuestionOf(entries, reportedDays = []) {
  const shifts = entries.filter((entry) => entry.entry_type === 'shift');
  const time = (value) => new Date(value).getTime();
  const overlaps = (one) => one.entry_type === 'shift'
    && shifts.some((other) => other !== one && time(other.clock_in) < time(one.clock_out) && time(one.clock_in) < time(other.clock_out));
  const questions = [
    ['a missing clock-out', (e) => !e.clock_out || e.status === 'active'],
    ['a disputed punch', (e) => e.approval_status === 'disputed'],
    ['hours the office opened again', (e) => String(e.approval_notes || '').startsWith('[unlock]')],
    ['a punch changed by hand', (e) => e.entry_type !== 'job' && Boolean(e.edited_by || e.source === 'admin_added')],
    ['an automatic clock-out to check', (e) => Boolean(e.auto_closed_at && !e.auto_close_reviewed_at)],
    ['a shift over 12 hours', (e) => e.entry_type === 'shift' && Number(e.duration_minutes) > LONG_SHIFT_MINUTES],
    ['two shifts at the same time', overlaps],
  ];
  for (const [what, test] of questions) {
    const entry = entries.find(test);
    if (entry) return { day: staffWorkDate(entry.clock_in), what };
  }
  return reportedDays.length ? { day: reportedDays[0], what: 'a clock question still open' } : null;
}

// The days of this week with an open "missed time" report or a clock-in that the truck's GPS does not agree with.
async function reportedDaysOf(conn, technicianId, weekStart) {
  const end = addStaffWorkDays(weekStart, 6);
  const open = [];
  for (const kind of ['missed-time', 'truck-start']) open.push(...await openAdminAlertMetadata(conn, `${kind}:${technicianId}:`, { undone: true }));
  return open.map((report) => report.workDate || weekStart).filter((day) => day >= weekStart && day <= end).sort();
}

// Approves each employee's week that has no open question; the rest come back as problems that name the day.
async function settleHours({ conn, weekStart }) {
  const w2 = new Set((await conn('technicians').where({ employment_type: 'w2' }).select('id')).map((row) => row.id));
  const waiting = (await approval.getPendingWeeks(weekStart, { strict: true })).filter((week) => week.status !== 'approved' && w2.has(week.technician_id));
  const problems = [];
  for (const { technician_id: technicianId, tech_name: name } of waiting) {
    const { entries, reviewToken } = await approval.getWeekDetail(technicianId, weekStart);
    const question = openQuestionOf(entries, await reportedDaysOf(conn, technicianId, weekStart));
    const error = question ? null : await approval.approveWeek({ technicianId, weekStart, adminId: null, notes: AUTO_NOTE, reviewToken }).then(() => null, (err) => err);
    if (!question && !error) continue;
    const why = question ? `${dayLabel(question.day)} has ${question.what}, so no pay goes out until the week is approved.`
      : 'The timesheet could not be approved by itself, so no pay goes out until you approve it.';
    problems.push({ key: `hours-${technicianId}`, name, action: [(n) => `check ${n}'s hours`], why });
  }
  return problems;
}

// ---- The run

const sameChecks = (view, saved) => JSON.stringify(view.checks.map((c) => [c.technicianId, c.netCents]).sort())
  === JSON.stringify((saved || []).map((c) => [c.technicianId, c.netCents]).sort());
const sendsOf = (check) => check.payMethod === 'bank_transfer' && check.netCents > 0;
const snapshot = (view) => view.checks.map((check) => ({
  technicianId: check.technicianId, name: check.name, netCents: check.netCents, sends: sendsOf(check),
  hours: (Number(check.regularHours) + Number(check.overtimeHours) + Number(check.ptoHours || 0) + Number(check.holidayHours || 0)).toFixed(2),
}));

// Last week's run, drafted or brought up to date: { view, problems }. No view: nobody has pay, or the week is not ours.
async function readyRun({ conn, weekStart }) {
  const runs = await conn('payroll_runs').where({ week_start: weekStart }).select('id', 'status', 'finalized_at');
  const open = runs.find((run) => run.status !== 'voided');
  if (runs.some((run) => run.status === 'voided' && (run.finalized_at || !open))) {
    return { problems: [problem('voided', 'pay a voided pay run by hand', 'A pay run for last week was voided, so the portal does not pay that week by itself.')] };
  }
  try {
    let view = open ? await payrollRuns.getRun(open.id, conn) : await payrollRuns.draftRun({ weekStart }, null, conn);
    if (view.stale) view = await payrollRuns.recomputeRun(view.id, null, conn);
    return { view, problems: [] };
  } catch (err) {
    if (err instanceof PayrollError && err.status === 409 && !open) return { problems: [] };
    throw err;
  }
}

function runProblems(view, { calendar, hoursWaiting }) {
  const stuck = [...view.blocked, ...view.waiting].filter((row) => !hoursWaiting.has(`hours-${row.technicianId}`)).map((row) => ({
    key: `blocked-${row.technicianId}`, name: row.name, action: [(n) => `fix ${n}'s paycheck`], why: 'The pay run cannot work out this paycheck; the Pay screen says why.',
  }));
  if (view.payDate !== calendar.payDate) stuck.push({ key: 'pay-date', action: 'pay this run by hand', why: 'Its pay date was changed, so the portal does not send it by itself.' });
  return stuck;
}

// ---- What stops a send

function settingProblems({ settings, week, limits, checks }) {
  const total = checks.reduce((sum, check) => sum + check.netCents, 0);
  const found = [];
  if (settings.stopped_at) found.push(problem('stopped', 'pay last week by hand', 'Automatic pay is stopped, so no pay goes out by itself.'));
  if (week.held_at) found.push(problem('held', 'pay last week by hand', 'You put this pay on hold.', { quiet: true }));
  if (!limits) return [...found, problem('no-limit', 'set the automatic pay limits', 'A pay limit is missing, so no pay goes out by itself.')];
  for (const check of checks.filter((one) => one.netCents > limits.check)) {
    found.push(problem(`over-${check.technicianId}`, [(n) => `check ${n}'s pay`], `${money(check.netCents)} is over the ${money(limits.check)} limit for one paycheck.`, { name: check.name }));
  }
  if (total > limits.week) found.push(problem('over-week', 'check this week\'s pay', `${money(total)} is over the ${money(limits.week)} limit for one week.`));
  return found;
}

const PAYEE_WHY = {
  recipient_not_ok: 'You have not approved this bank account, or it changed in the portal since.',
  recipient_changed: 'The bank details in Mercury changed since you approved them.',
  recipient_unread: 'Mercury did not show where this pay goes, so it waits.',
};

async function oddPay(conn, check) {
  const last = (await conn('payroll_checks').where({ technician_id: check.technicianId, status: 'finalized' }).whereNot({ week_start: check.weekStart })
    .orderBy('pay_date', 'desc').limit(ODD_NEEDS).select('net_cents')).map((row) => Number(row.net_cents)).sort((a, b) => a - b);
  return last.length === ODD_NEEDS && check.netCents > ODD_TIMES * ((last[1] + last[2]) / 2);
}

async function checkProblems({ conn, readClient, released, weekStart }, check) {
  const tech = await conn('technicians').where({ id: check.technicianId }).first('mercury_recipient_id');
  const named = (key, verb, why) => problem(`${key}-${check.technicianId}`, [verb], why, { name: check.name });
  if (!tech.mercury_recipient_id) return [named('payee', (n) => `add ${n} in Mercury`, 'This paycheck has no Mercury recipient, so it cannot go out.')];
  const ok = await conn('payroll_recipient_oks').where({ technician_id: check.technicianId }).first();
  const payee = await recipientProblem(readClient, { recipientId: tech.mercury_recipient_id, ok }).catch(() => 'recipient_unread');
  const found = payee ? [named('payee', (n) => `check where ${n} is paid`, PAYEE_WHY[payee])] : [];
  if (!released && await oddPay(conn, { ...check, weekStart })) {
    found.push(named('odd', (n) => `check ${n}'s pay`, `${money(check.netCents)} is far above this person's last four paychecks.`));
  }
  return found;
}

async function balanceProblems({ sendClient, payDay }, cents) {
  if (!sendClient.configured) return [problem('key', 'add the Mercury key that sends pay', 'There is no key yet, so no pay goes out by itself.')];
  try {
    const { availableCents } = await sendClient.getBalance();
    return availableCents >= cents ? [] : [problem('balance', 'add money to Mercury checking', `Pay for ${payDay} needs ${money(cents)} and checking has ${money(availableCents)}.`)];
  } catch {
    return [problem('key', 'check the Mercury key that sends pay', 'Mercury did not answer that key, so no pay goes out.')];
  }
}

// What already happened with each paycheck of the run, and what is left to send.
async function progressOf({ conn, weekStart }, view) {
  const rows = await conn('payroll_payments').where({ week_start: weekStart }).select('technician_id', 'path', 'state', 'claimed_at');
  const inBank = new Set((await bankPaid(conn, view.checks.map((check) => check.id))).map((row) => row.id));
  const paid = new Set(view.checks.filter((check) => inBank.has(check.id)).map((check) => check.technicianId));
  const checks = snapshot(view).filter((check) => check.sends && !paid.has(check.technicianId));
  const of = (check, test) => rows.some((row) => row.technician_id === check.technicianId && test(row));
  const left = checks.filter((check) => !of(check, (row) => row.claimed_at));
  // Taken, and not known to be out: failed, came back, or no answer yet. A paper check settles it.
  const stuck = checks.filter((check) => of(check, (row) => row.path === 'direct' && row.claimed_at && !['approved', 'sent'].includes(row.state))
    && !of(check, (row) => row.state === 'paper'));
  return { checks, left, stuck, byHand: left.filter((check) => of(check, (row) => row.path !== 'direct')) };
}

async function sendProblems(ctx, view) {
  const { conn, week } = ctx;
  const { checks, left, stuck, byHand } = await progressOf(ctx, view);
  if (!left.length) return { left, problems: [] };
  const settings = await conn('payroll_auto_pay_settings').where({ id: 1 }).first();
  const problems = [
    ...settingProblems({ settings, week, limits: limitsOf(settings), checks }),
    ...byHand.map((check) => problem(`by-hand-${check.technicianId}`, [(n) => `finish ${n}'s pay by hand`], 'This week already has a payment for this person, so the portal sends none.', { name: check.name })),
    ...stuck.map((check) => problem(`payment-${check.technicianId}`, [(n) => `settle ${n}'s payment`], 'Mercury did not confirm this payment, so the rest of the pay waits.', { name: check.name })),
    ...await balanceProblems(ctx, left.reduce((sum, check) => sum + check.netCents, 0)),
  ];
  for (const check of left) problems.push(...await checkProblems(ctx, check));
  if (week.noticed_at && !(view.status === 'draft' ? view.token === week.token : sameChecks(view, week.checks))) {
    problems.push(problem('changed', 'check the new pay numbers', 'Hours or pay changed after the notice, so nothing goes out until you look.'));
  }
  return { left, problems };
}

// ---- Notice and send

async function openWeek({ conn, weekStart, mode, calendar }) {
  const row = () => conn('payroll_auto_pay_weeks').where({ week_start: weekStart });
  await conn('payroll_auto_pay_weeks').insert({ week_start: weekStart, mode, send_until: calendar.cutoff }).onConflict('week_start').ignore();
  // A notice given while testing never lets real money out: the other mode starts with a notice of its own.
  await row().whereNot({ mode }).update({ mode, noticed_at: null, token: null, checks: null, released_at: null, updated_at: conn.fn.now() });
  return row().first();
}

async function giveNotice({ conn, weekStart, mode, calendar, now }, view) {
  const checks = snapshot(view);
  const saved = { run_id: view.id, noticed_at: now, token: view.token, checks: JSON.stringify(checks), released_at: null, released_by: null, updated_at: now };
  await conn.transaction(async (trx) => {
    await trx('payroll_auto_pay_weeks').where({ week_start: weekStart }).update(saved);
    const sendDay = dayLabel(etDateString(now) < calendar.sendOn ? calendar.sendOn : rollIrs(addStaffWorkDays(etDateString(now), 1)));
    await bells.raiseNotice(trx, { weekStart, token: view.token, mode, sendDay, weekDay: dayLabel(weekStart), checks });
  });
  return { ...saved, checks };
}

async function queueRows({ conn, weekStart, sendClient }, view, left) {
  return conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    const queued = await trx('payroll_payments').where({ week_start: weekStart, path: 'direct' }).select('id', 'technician_id');
    const ids = [];
    for (const { technicianId } of left) {
      const check = view.checks.find((one) => one.technicianId === technicianId);
      const tech = await trx('technicians').where({ id: technicianId }).first('mercury_recipient_id');
      const row = queued.find((one) => one.technician_id === technicianId)
        || await insertQueued(trx, { check: { id: check.id, net_cents: check.netCents }, recipientId: tech.mercury_recipient_id, accountId: sendClient.accountId, actorId: null, path: 'direct' });
      ids.push(row.id);
    }
    return ids;
  });
}

// Makes the notice's numbers final and sends what is left. Returns the problems that stopped it.
async function sendWeek(ctx, view, left) {
  let final = view;
  if (view.status === 'draft') {
    try {
      final = await payrollRuns.finalizeRun(view.id, { token: ctx.week.token }, null, ctx.conn);
    } catch (err) {
      if (!(err instanceof PayrollError)) throw err;
      return [problem('changed', 'check last week\'s pay run', 'The pay run could not be made final with the numbers of the notice, so nothing went out.')];
    }
  }
  for (const id of await queueRows(ctx, final, left)) {
    const result = await sendDirectPayment(id, ctx);
    if (result.state === 'approved' || ['already_taken', 'already_paid'].includes(result.reason)) continue;
    // Refused before it was sent, or sent with no clear yes: the rest waits. Why is asked again from the saved rows.
    logger.warn(`[payroll-auto-pay] stopped at a payment: ${result.reason || result.state}`);
    const now = await sendProblems({ ...ctx, week: await ctx.conn('payroll_auto_pay_weeks').where({ week_start: ctx.weekStart }).first() }, final);
    if (now.left.length) return now.problems.length ? now.problems : [problem('refused', 'check automatic pay', 'The last check before sending stopped this pay.')];
  }
  await bells.closeNotice(ctx.weekStart, ctx.conn);
  return [];
}

// A notice is due when none was given, or when the numbers moved while there is still a day before the send. Pure.
const noticeDue = ({ week, today, calendar }, view) => !week.noticed_at
  || (today < calendar.sendOn && view.status === 'draft' && view.token !== week.token);

// Pay may leave on the send day once the notice is a day old, or the owner released these numbers. Pure.
const mayGo = ({ week, today, calendar, released }) => Boolean(week.noticed_at) && today >= calendar.sendOn
  && (released || etDateString(new Date(week.noticed_at)) < today);

async function passWeek(ctx) {
  const { conn, weekStart, calendar, now } = ctx;
  const hours = await settleHours(ctx);
  const run = await readyRun(ctx);
  const { view } = run;
  if (!view) return [...hours, ...run.problems];
  const unready = [...hours, ...runProblems(view, { calendar, hoursWaiting: new Set(hours.map((one) => one.key)) })];
  if (!unready.length && view.checks.length && noticeDue(ctx, view)) ctx.week = { ...ctx.week, ...await giveNotice(ctx, view) };
  ctx.released = Boolean(ctx.week.released_at);
  const sending = await sendProblems(ctx, view);
  const { left } = sending;
  const problems = [...unready, ...sending.problems];
  if (problems.length || !left.length || !mayGo(ctx)) return problems;
  if (ctx.mode === 'live') return sendWeek(ctx, view, left);
  await conn('payroll_auto_pay_weeks').where({ week_start: weekStart }).whereNull('shadow_result').update({ shadow_result: JSON.stringify({ at: now, checks: left }) });
  return [];
}

// Employees with hours or a paycheck for the week, and no payment on its way or made. A paper check counts once its number
// is in, and a payment made outside the portal once Bank Import has linked it.
async function unpaidNames(conn, weekStart) {
  const rows = await conn('technicians as t').where('t.employment_type', 'w2').whereRaw(`(EXISTS (SELECT 1 FROM time_entries e
      WHERE e.technician_id = t.id AND e.entry_type = 'shift' AND e.status <> 'voided' AND ${STAFF_WORK_DATE_SQL} BETWEEN ?::date AND ?::date)
    OR EXISTS (SELECT 1 FROM payroll_checks c WHERE c.technician_id = t.id AND c.week_start = ? AND c.status <> 'voided' AND c.net_cents > 0))
    AND NOT EXISTS (SELECT 1 FROM payroll_payments p WHERE p.technician_id = t.id AND p.week_start = ? AND p.state IN ('requested', 'approved', 'sent', 'paper'))
    AND NOT EXISTS (SELECT 1 FROM payroll_checks c LEFT JOIN bank_transactions b ON b.matched_payroll_check_id = c.id
      WHERE c.technician_id = t.id AND c.week_start = ? AND c.status = 'finalized' AND (c.check_number IS NOT NULL OR c.net_cents = 0 OR b.id IS NOT NULL))`,
  [weekStart, addStaffWorkDays(weekStart, 6), weekStart, weekStart, weekStart]).orderBy('t.name').select('t.name');
  return rows.map((row) => row.name);
}

const lateProblem = (names, payDay) => problem('late', [(n) => `pay ${n} by hand today`, () => 'pay last week by hand today'],
  `Pay for ${payDay} has not gone out, and it will miss that day unless you act.`, { name: names.join(', ') });

function contextAt(now, conn, clients) {
  const today = etDateString(now);
  const started = Date.now();
  const weekStart = lastWeek(today);
  const calendar = calendarFor(weekStart);
  // `clock` is the time it is now, not when the pass began: each payment asks it against the cutoff.
  const clock = () => new Date(now.getTime() + Date.now() - started);
  return { conn, now, clock, today, weekStart, calendar, mode: autoPayMode(), payDay: dayLabel(calendar.payDate), readClient: createClient(), sendClient: createSendClient(), ...clients };
}

/** One pass of the job. Returns the problems it found, or null when it is off or not yet time. */
async function runTick({ now = new Date(), conn = db, ...clients } = {}) {
  const ctx = contextAt(now, conn, clients);
  const { weekStart, calendar, today } = ctx;
  if (ctx.mode === 'off' || today < calendar.noticeOn || today > calendar.payDate || etParts(now).hour < START_HOUR) return null;
  ctx.week = await openWeek(ctx);
  let problems;
  try {
    if (now >= calendar.cutoff) {
      const names = await unpaidNames(conn, weekStart);
      problems = names.length ? [lateProblem(names, ctx.payDay)] : [];
    } else problems = await passWeek(ctx);
  } catch (err) {
    logger.error(`[payroll-auto-pay] pass failed (${(err && (err.code || err.name)) || 'error'})`);
    problems = [problem('error', 'tell Claude automatic pay failed', 'The pay job hit an error, so check that last week is paid.')];
  }
  await conn('payroll_auto_pay_weeks').where({ week_start: weekStart }).update({ problems: JSON.stringify(problems.map(({ key, name, why }) => ({ key, name, why }))), updated_at: now });
  await bells.syncProblems({ weekStart, today, problems, before: ctx.week.problems, conn });
  return problems;
}

/**
 * The second pair of eyes, a job of its own (the hourly alerts tick, 41 minutes past). 9 AM every day: read Mercury with
 * the send key, which Mercury deletes after 45 idle days. Wednesday noon and Thursday 9 AM: is anyone with hours unpaid,
 * or did the notice never ring?
 */
async function runWatchdog({ now = new Date(), conn = db, ...clients } = {}) {
  const { mode, sendClient, today, weekStart, calendar, payDay } = contextAt(now, conn, clients);
  const { hour } = etParts(now);
  if (mode === 'off') return null;
  if (hour === 9) await sendClient.getBalance().catch((err) => (err.kind === 'auth' ? raiseKeyAlert({ kind: 'direct' }) : null));
  if (WATCH_HOURS[new Date(`${today}T12:00:00Z`).getUTCDay()] !== hour) return null;
  const names = await unpaidNames(conn, weekStart);
  const noticed = Boolean(await conn('payroll_auto_pay_weeks').where({ week_start: weekStart }).whereNotNull('noticed_at').first('week_start'));
  if (!names.length || (noticed && today < calendar.sendOn)) return [];
  const why = noticed ? `Nothing has gone out yet for pay day ${payDay}.` : `The notice for pay day ${payDay} never came, so nothing has gone out.`;
  await bells.raiseWatchdog({ weekStart, today, names, why });
  return names;
}

// ---- Hold

/** The owner's Hold: read inside the transaction that takes each payment, so it stops everything not yet taken. */
async function holdWeek(weekStart, actorId, conn = db) {
  return conn.transaction(async (trx) => {
    await lockPayrollMutations(trx);
    await trx('payroll_auto_pay_weeks').where({ week_start: weekStart }).whereNull('held_at').update({ held_at: trx.fn.now(), held_by: actorId, released_at: null, updated_at: trx.fn.now() });
    await recordAuditEvent({ trx, critical: true, actor_type: 'admin', actor_id: actorId, action: 'payroll.auto_pay_held', resource_type: 'payroll_auto_pay_weeks', resource_id: null, metadata: { week_start: weekStart } });
    const gone = await trx('payroll_payments').where({ week_start: weekStart, path: 'direct' }).whereNotNull('claimed_at').count('* as n').first();
    return { alreadyOut: Number(gone.n) };
  });
}

// The Hold button on the notice (admin-alert-buttons.js, kind payroll_auto_hold).
const buttonHandler = {
  live: () => autoPayMode() !== 'off',
  async run({ item, technicianId }) {
    const weekStart = dateOnlyString(item.args?.weekStart);
    if (!weekStart) return { ok: false, code: 'not_found', message: 'This notice does not name its week.' };
    const { alreadyOut } = await holdWeek(weekStart, technicianId);
    if (alreadyOut) return { ok: false, code: 'already_out', message: `${alreadyOut} of these payments already went out. Nothing more will go.` };
    return { ok: true, message: 'Held. Nothing goes out by itself this week.', resolution: 'Held' };
  },
};

module.exports = { calendarFor, lastWeek, snapshot, openQuestionOf, runTick, runWatchdog, holdWeek, unpaidNames, buttonHandler };
