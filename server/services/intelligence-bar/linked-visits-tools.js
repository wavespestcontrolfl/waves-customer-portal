/**
 * Intelligence Bar: move or cancel a visit together with the jobs linked to it (owner 2026-12-30: linked jobs are one visit).
 * server/services/intelligence-bar/linked-visits-tools.js
 *
 * The one-job tools (reschedule_appointment, cancel_appointment, quick_move) ask first: linkedQuestion() refuses with
 * `linked_choice_needed` until the person said which, and then names the job that stays for their card. "Both" is
 * change_linked_visits, a card whose tap is the screens' own "Move both" (linked-visits-move.js) or "Cancel both"
 * (linked-visits-cancel.js), all jobs or none. This file writes nothing itself.
 *
 *  - These visits only: the later visits of a plan stay.
 *  - A move texts nobody unless they asked for a text, as the bar's other moves. A cancel texts unless they said not to.
 *  - A cancel is for plain visits (appointment-cancel-impact.js cardCancelRefusals): one job with a bill, a card, a fee, a
 *    credit or a follow-up visit sends them all to the Schedule, whose window handles those.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { linkedVisitsTogetherLive, ibCancelAppointmentLive } = require('../../config/feature-gates');
const { validScheduleDate } = require('../../utils/datetime-et');

const LINKED_VISITS_TOOLS = [{
  name: 'change_linked_visits',
  description: `Move or cancel a visit TOGETHER with the jobs linked to it that day (same home and technician, like lawn and pest in one stop), all or none. Use when the operator said both or all of them. If they did not say, ask; never pick for them. For one job alone use reschedule_appointment or cancel_appointment with only_this_one.
The first call is a preview and changes nothing. A move puts the named visit at the new time and the others keep their distance to it. Only these visits change, never the rest of a plan.
Use for: "move both to Friday at 9", "cancel the lawn and the pest", "push the whole stop to Monday".`,
  input_schema: {
    type: 'object',
    properties: {
      appointment_id: { type: 'string', format: 'uuid', description: 'scheduled_services.id of one of the linked visits. A move lands THIS one at new_time' },
      action: { type: 'string', enum: ['move', 'cancel'] },
      new_date: { type: 'string', format: 'date', description: 'Move only. YYYY-MM-DD; leave out to keep the day' },
      new_time: { type: 'string', description: 'Move only. A start on the hour, like "9:00 AM"; leave out to keep the time' },
      text_customer: { type: 'boolean', description: 'Move: true only when they asked to text the customer. Cancel: false only when they said not to text' },
      reason: { type: 'string', maxLength: 300, description: 'Cancel only. Why, if they said' },
    },
    required: ['appointment_id', 'action'],
    additionalProperties: false,
  },
}];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const OUTDATED = refusal('These jobs changed after the card was shown. Nothing was changed. Ask again for a new card.', 'preview_changed', { preview_changed: true });
const UNKNOWN = refusal('It is not clear if this saved. Check the visits before you try again.', 'execution_interrupted', { outcome_unknown: true });
const NOT_LINKED = refusal('No other open job goes with this visit now. Change it alone.', 'not_linked');
// `staff`: a technician asking about their own visits (tech-visit-actions.js); the office otherwise.
const staffOf = (actionContext) => actionContext?.staff || ({ techRole: 'admin', technicianId: actionContext?.technicianId || null, body: {} });
const clock = (time) => require('./tools').clockLabel(time);
const ids = (jobs) => jobs.map((job) => job.id);
const howMany = (jobs) => (jobs.length === 2 ? 'both' : `all ${jobs.length}`);

const offerFor = (action, staff, id) => (action === 'cancel'
  ? require('../linked-visits-cancel').cancelOffer(staff, id) : require('../linked-visits-move').moveOffer(staff, id));

const ASK_OFFICE = (all) => `Ask which with offer_choices, these answers word for word. ${all} = change_linked_visits; only one = the same call with only_this_one true.`;

/**
 * For a tool that changes one job. { ask } = the question to put first; { stays } = the linked jobs its card says stay; {} = the
 * visit goes alone.
 */
async function linkedQuestion(action, id, { onlyThisOne, actionContext, ask = ASK_OFFICE }) {
  if (!linkedVisitsTogetherLive()) return {};
  try {
    return await answerFor(action, id, onlyThisOne === true, staffOf(actionContext), ask);
  } catch (err) {
    logger.error(`[intelligence-bar:linked-visits] links of ${id} could not be read: ${err.message}`);
    return { ask: refusal('It could not be checked if another job goes with this visit. Nothing was changed. Try again.', 'linked_check_failed') };
  }
}

async function answerFor(action, id, onlyThisOne, staff, ask) {
  const jobs = await require('../linked-visits-cancel').openLinkedJobs(db, id);
  const others = jobs.filter((job) => String(job.id) !== String(id)).map((job) => ({ appointment_id: job.id, service: job.service_type, start: clock(job.window_start) }));
  if (!others.length) return {};
  const named = others.map((job) => `${job.service}${job.start ? ` at ${job.start}` : ''}`).join(' and ');
  // A follow-up visit booked off this one is canceled with it, so the card could not say that it stays.
  const goes = action === 'cancel' && await require('../call-booking-catalog').applyCallFollowUpCancelFilter(db('scheduled_services'), id).whereIn('id', ids(jobs)).first('id');
  if (goes) return { ask: refusal(`This visit is linked with ${named}, and canceling it cancels a follow-up visit too. Nothing was changed. Cancel it on the Schedule.`, 'cancel_on_schedule') };
  if (onlyThisOne) return { stays: others };
  const all = howMany(jobs);
  // Each answer names the customer: a tap is a new request, which finds them by it.
  const whose = `for ${await customerOf(id)}`;
  const { service_type: own } = jobs.find((job) => String(job.id) === String(id));
  // One of them can be on hold or without a time: then only the one job can move.
  const choice = await offerFor(action, staff, id) ? { say: ask(all), answers: [`${all === 'both' ? 'Both' : 'All'} visits ${whose}`, `Only this visit ${whose}`] }
    : { say: `They can't ${action} together now. Ask if they want to ${action} only this one; then the same call with only_this_one true.` };
  return { ask: refusal(`This visit (${own}) is linked with ${named}. Nothing was changed. ${choice.say}`, 'linked_choice_needed', { linked_jobs: others, answers: choice.answers }) };
}

/** The card's line about the jobs a one-job change leaves. */
const staysLines = (stays, action) => (stays || []).map((job) => `The linked ${job.service} at ${job.start} ${action === 'cancel' ? 'is not canceled' : 'stays where it is'}`);

const staysCardLines = (card) => (card?.linked_stays || []).map((text) => ({ kind: 'operational', text }));

const ONE_JOB = { reschedule_appointment: 'move', cancel_appointment: 'cancel' };
/**
 * The question for a one-job tool's call, before there is a card: { ask }, or { linked } = { card, pin }: what its card adds,
 * and the jobs linked with it now (none is also an answer), which linksChanged() compares at the tap.
 */
async function questionFor({ name, input }, actionContext) {
  const action = Object.hasOwn(ONE_JOB, name) && ONE_JOB[name];
  if (!action || !input?.appointment_id || !linkedVisitsTogetherLive()) return { linked: { pin: [], card: {} } };
  // The database reads other spellings of an id; the links are looked up by this one.
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.appointment_id)) return { ask: refusal('Look the visit up again and use its id as given. Nothing was changed.', 'invalid_visit_id') };
  const { ask, stays } = await linkedQuestion(action, input.appointment_id, { onlyThisOne: input.only_this_one, actionContext });
  return { ask, linked: { pin: (stays || []).map((job) => Object.values(job).join(' ')), card: stays ? { linked_stays: staysLines(stays, action) } : {} } };
}

/** At the tap of a one-job card: a refusal when other jobs are linked with the visit now than when the card was made. */
async function linksChanged(name, params) {
  if (!Object.hasOwn(ONE_JOB, name)) return null;
  const { ask, linked } = await questionFor({ name, input: { ...params, only_this_one: true } }, {});
  return ask || JSON.stringify(linked.pin) !== JSON.stringify(params._linked_jobs || []) ? OUTDATED : null;
}

const versionOf = (facts) => crypto.createHash('sha256').update(JSON.stringify(facts)).digest('hex');
async function customerOf(id) {
  const row = await db('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id').where('s.id', id).first('c.first_name', 'c.last_name');
  return [row?.first_name, row?.last_name].filter(Boolean).join(' ') || null;
}

// Who a text about each job goes to, so a phone number changed after the card refuses the tap.
async function recipientsOf(jobs, notice = []) {
  const found = [];
  for (const id of ids(jobs)) found.push(await require('../appointment-reminders').cancellationRecipientKey(id, ...notice));
  return found;
}

// A hit is another visit, or the mover's own warning that the day's route does not fit this job.
const hitLine = (hit) => (String(hit.conflict_id).startsWith('infeasible:') ? hit.warning || 'the day has no room for it on the route'
  : require('./quick-move-tools').conflictLine({ windowStart: hit.conflict_start, windowEnd: hit.conflict_end, serviceType: hit.service_type }));

/** Each other visit a landing job would overlap, as the mover itself looks for them. The move still saves, as on the board. */
async function overlapsOf(plans, date) {
  // The home is looked up once for all of them.
  if (require('../scheduling/arrival-route').arrivalWindowRoutingEnabled()) await require('../scheduling/day-stops').preloadServiceLocations(db, plans.map(({ job }) => job.id));
  const [lines, expected] = [[], {}];
  for (const { job, window, techId, options } of plans) {
    const hits = await require('../rebooker').previewMoveConflicts(job.id, date, window, { ...options, technicianId: techId, excludeServiceIds: plans.map((one) => one.job.id) });
    for (const hit of hits) lines.push(`${job.service_type}: ${hitLine(hit)}`);
    expected[job.id] = { expectConflictSnapshot: hits };
  }
  return { lines, expected };
}

/** Where the operator wants the named visit: { date, start } or { wrong }. */
function targetOf(input, offer) {
  if (!input.new_date && !input.new_time) return { wrong: refusal('Ask what day and time they should move to.', 'time_required') };
  const date = validScheduleDate(input.new_date || offer.day);
  if (!date) return { wrong: refusal('Pick a current or future date.', 'invalid_date') };
  const said = require('./tools').parseTimeWindowStart(input.new_time);
  if (said.error) return { wrong: refusal(said.error, said.code || 'invalid_time') };
  const now = offer.jobs.find((job) => String(job.id) === String(input.appointment_id)).start;
  if (date === offer.day && (said.start || now) === now) return { wrong: refusal('They are already at that time.', 'same_slot') };
  return { date, start: said.start || now };
}

async function planMove(input, staff, offer) {
  const { date, start, wrong } = targetOf(input, offer);
  if (wrong) return { card: wrong };
  const move = { stamp: offer.stamp, newDate: date, newWindow: { start }, notifyCustomer: input.text_customer === true, body: {} };
  const plans = await require('../linked-visits-move').planTogether(staff, input.appointment_id, move);
  const jobs = offer.jobs.map((job) => ({ id: job.id, service: job.service, start: job.start, new_start: plans.find((plan) => String(plan.job.id) === String(job.id)).window.start }));
  const { lines, expected } = await overlapsOf(plans, date);
  const to = move.notifyCustomer && await recipientsOf(jobs, require('../linked-visits-move').MOVED_TEXT);
  return {
    card: { jobs, new_day: date, plan: offer.jobs.some((job) => job.plan), overlaps: lines, texts: move.notifyCustomer },
    pins: { expected, to },
    run: () => require('../linked-visits-move').moveTogether(staff, input.appointment_id, { ...move, overlaps: expected }),
  };
}

const NOT_PLAIN = 'has a bill, a card, a prepayment, a credit, a late fee, a follow-up visit or a plan that may add a make-up visit';

async function planCancel(input, staff, offer) {
  if (!ibCancelAppointmentLive()) return { card: refusal('Cancelling from the bar is switched off. Nothing was changed.', 'cancel_gate_off') };
  const { computeCancelAppointmentImpact } = require('../appointment-cancel-impact');
  const texts = input.text_customer !== false;
  const jobs = offer.jobs.map((job) => ({ id: job.id, service: job.service, start: job.start, place: job.place || null }));
  // The bar's own rule for a visit it may cancel without listing anything more (cardCancelRefusals).
  const piCache = new Map();
  let tellsTech = false;
  const notPlain = async (more) => {
    for (const job of jobs) {
      const impact = await computeCancelAppointmentImpact(job.id, { piCache, ...more });
      if (impact.card_cancel_refusals.length) return job;
      tellsTech = tellsTech || impact.technician_notice === 'may_notify';
    }
    return null;
  };
  const held = await notPlain();
  if (held) return { card: refusal(`${held.service} ${NOT_PLAIN}, so they can't be canceled together here. Nothing was changed. Cancel them on the Schedule: open the visit, Cancel, then the button for ${howMany(jobs)}.`, 'cancel_on_schedule') };
  return {
    card: { jobs, texts, tells_technician: tellsTech, cancel_reason: input.reason || null },
    pins: texts && await recipientsOf(jobs),
    run: async () => {
      const { notice } = await require('../linked-visits-cancel').cancelTogether(staff, input.appointment_id, {
        stamp: offer.stamp, notifyCustomer: texts, waiveFeeFor: [], notes: `Cancelled via Intelligence Bar${input.reason ? `: ${input.reason}` : ''}`,
        // With the jobs locked Stripe is not asked: a bill made since is a change, also when it can't be read.
        stillTrue: (trx) => notPlain({ conn: trx, piCacheOnly: true }).then((job) => !job, () => false),
      });
      return { warnings: [], ...notice };
    },
  };
}

/** { card }: the card, which changes nothing, or a refusal in words. { run }: what its tap does. */
async function preview(input, staff) {
  const offer = await offerFor(input.action, staff, input.appointment_id);
  if (!offer) return { card: NOT_LINKED };
  const { card, pins, run } = await (input.action === 'cancel' ? planCancel : planMove)(input, staff, offer);
  if (card.error) return { card };
  const facts = { action: input.action, customer_name: await customerOf(input.appointment_id), day: offer.day, ...card };
  return { run, card: { preview: true, linked_visits: true, ...facts, notifies_customer: card.texts, _version: versionOf([offer.stamp, facts, pins]), note: 'PREVIEW ONLY: nothing changed.' } };
}

// Only a plain refusal proves that nothing was saved.
const nothingSaved = (err) => err.code === 'jobs_changed' || (err.statusCode >= 400 && err.statusCode < 500);

// A text that did not go out may still be sent by the system, or may have arrived: never "send it by hand".
const textWarning = ({ notificationSent: sent, notificationPartial: partial, notificationError: why }) => ((sent === false || partial)
  && `The text ${partial ? 'reached some people, not all' : 'may not have gone out'} (${why || 'no reason given'}). Check the customer's messages before you text them.`);

async function commit(input, staff) {
  const ready = await preview(input, staff);
  if (ready.card.error) return { ...ready.card, preview_changed: true };
  if (ready.card._version !== input._verified_linked_version) return OUTDATED;
  try {
    const done = await ready.run();
    const warning = [...done.warnings, textWarning(done)].filter(Boolean).join(' ');
    return { success: true, action: input.action, appointment_ids: ids(ready.card.jobs), ...(warning ? { warning } : {}) };
  } catch (err) {
    if (nothingSaved(err)) return { ...OUTDATED, error: `${err.message} Ask again for a new card.` };
    logger.error(`[intelligence-bar:linked-visits] ${input.action} of ${input.appointment_id} did not finish: ${err.message}`);
    return UNKNOWN;
  }
}
async function executeLinkedVisitsTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'change_linked_visits') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false) return refusal('Only the office can do this here.', 'permission_denied');
  const staff = staffOf(actionContext);
  try {
    // Only /confirm-action sets confirmed.
    return input.confirmed === true ? await commit(input, staff) : (await preview(input, staff)).card;
  } catch (err) {
    if (nothingSaved(err)) return refusal(err.message, err.code || 'not_possible');
    logger.error(`[intelligence-bar:linked-visits] ${input.action} of ${input.appointment_id} could not be prepared: ${err.message}`);
    return { error: 'These jobs could not be checked. Nothing was changed. Try again.' };
  }
}

const textLine = ({ texts, action }) => (texts
  ? `One message tells the customer about every job${action === 'cancel' ? ' canceled' : ' moved'}. A job that tells someone else gets its own`
  : 'No text goes to the customer');

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
function cardLines(card) {
  const cancel = card.action === 'cancel';
  const line = (job) => (cancel
    ? `Cancels ${job.service} on ${card.day} at ${clock(job.start)}${job.place ? `, ${job.place}` : ''}`
    : `Moves ${job.service} from ${card.day} at ${clock(job.start)} to ${card.new_day} at ${clock(job.new_start)}`);
  const operational = [
    `For ${card.customer_name}: ${howMany(card.jobs)} or none`, ...card.jobs.map(line),
    ...(card.overlaps || []).map((text) => `⚠️ ${text}. The move still saves.`),
    card.tells_technician && 'The technician may be told too',
    card.cancel_reason && `Reason: ${card.cancel_reason}`, 'Only these visits change. Later visits of a plan stay',
  ];
  return [...operational.filter(Boolean).map((text) => ({ kind: 'operational', text })), { kind: 'comms', text: textLine(card) }];
}

module.exports = { textWarning, LINKED_VISITS_TOOLS, executeLinkedVisitsTool, linkedQuestion, questionFor, linksChanged, staysLines, staysCardLines, cardLines, howMany };
