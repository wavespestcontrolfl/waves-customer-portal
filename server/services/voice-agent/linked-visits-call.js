'use strict';

/**
 * The phone agent and a visit that is one visit with other jobs that day (owner 2026-12-30: name both and ask "Both" or "Only this
 * one". "Never assume."). GATE_LINKED_VISITS_TOGETHER. The rules and the move are the reschedule page's (linked-visits-customer.js).
 *
 * The tool asks first, always: an answer counts once, when the caller has spoken since the question, and only for that same list and
 * new time. Until something moves only the jobs' names are said: a customer may have been told the day alone. The caller is the
 * verified account holder, so jobs whose texts go to other people are named too, and those people get their own text.
 */
const { linkedVisitsTogetherLive } = require('../../config/feature-gates');
const { dateOnlyString } = require('../../utils/date-only');

const arrival = (start) => {
  const { arrivalWindowRange, formatSmsTimeRange } = require('../../utils/sms-time-format');
  return formatSmsTimeRange(arrivalWindowRange(start));
};
const named = (jobs) => jobs.map((job) => `${job.service} (arrival ${arrival(job.start)})`).join(' and ');
const services = (jobs) => jobs.map((job) => job.service).join(' and ');
const countWord = (jobs) => (jobs.length > 2 ? `all ${jobs.length}` : 'both');

// What was asked on this call: visit id -> { stamp, turn, at }. `stamp` null: about this visit alone; 'used': no longer waiting for an
// answer. `turn` is how often the caller had spoken when the question was said aloud, null until then. `at`: the new time it was about.
const askedOn = (ctx) => { ctx.linkedAsks = ctx.linkedAsks || new Map(); return ctx.linkedAsks; };

// One question waits at a time, so one answer never moves two visits.
function noteAsked(svc, ctx, stamp, at) {
  for (const other of askedOn(ctx).values()) other.stamp = 'used';
  askedOn(ctx).set(svc.id, { stamp, turn: null, at });
}

// The agent has just spoken: a question that was waiting to be said is out.
function questionSaid(asks, callerTurns) {
  for (const asked of asks.values()) asked.turn ??= callerTurns;
}

// The caller spoke over the agent: a question not heard to its end is asked again. One already answered stays answered.
function questionCut(asks, callerTurns) {
  for (const asked of asks.values()) if ((asked.turn ?? callerTurns) >= callerTurns) asked.stamp = 'used';
}

// Did the caller answer `linked` since this very question was said? Reading the answer uses it up; after "one" nothing is left to ask.
function answered(svc, ctx, linked, stamp, at) {
  const asked = askedOn(ctx).get(svc.id);
  if (!asked || asked.stamp !== stamp || asked.at !== at || asked.turn === null || asked.turn >= ctx.callerTurns) return false;
  asked.stamp = 'used';
  if (linked === 'one') askedOn(ctx).delete(svc.id);
  return true;
}

function ask(svc, offer, ctx, at) {
  noteAsked(svc, ctx, offer.stamp, at);
  return `Nothing has moved yet. On ${dateOnlyString(svc.scheduled_date)} this visit goes with another job: ${services(offer.jobs)}. Name every job and ask the caller whether to move ${countWord(offer.jobs)} or only the ${svc.service_type}. Do not choose for them. Then call reschedule_visit again with the same slot_ref and visit_ref, and linked "both" or "one".`;
}

// Another job goes with this visit but cannot move with it, or no longer can since the caller was asked: the one moves only on an answer.
function askAlone(svc, offer, args, ctx, at) {
  // `linked` for a visit nobody was asked about: the answer was meant for another one.
  if (!offer && !askedOn(ctx).has(svc.id) && !args.linked) return null;
  if (args.linked === 'one' && answered(svc, ctx, 'one', null, at)) return null;
  noteAsked(svc, ctx, null, at);
  const why = offer ? `${services(offer.jobs.filter((job) => !job.opened))} cannot move with the ${svc.service_type}.` : `No other job can move with the ${svc.service_type} now.`;
  return `Nothing has moved. ${why} Tell the caller, and ask whether to move only the ${svc.service_type}. If yes, call reschedule_visit again with the same slot_ref and visit_ref, and linked "one"; otherwise offer log_callback.`;
}

// What the caller chose, 'both' or 'one', or null while the question is open. After a time that did not fit, only "one" was asked.
function choiceOf(svc, offer, args, ctx, at) {
  if (args.linked === 'one' && answered(svc, ctx, 'one', null, at)) return 'one';
  return ['both', 'one'].includes(args.linked) && answered(svc, ctx, args.linked, offer.stamp, at) ? args.linked : null;
}

async function moveAll({ svc, offer, date, start, at, ctx }) {
  const guard = async (trx) => {
    if (ctx.sessionKey && ctx.callSid && await require('./relay-context').claimOwnedElsewhere(trx, ctx.callSid, ctx.sessionKey)) {
      throw Object.assign(new Error('Session superseded'), { statusCode: 409, code: 'SCOPE_CHANGED' });
    }
  };
  try {
    const { VERIFIED_CALLER, customerMoveTogether } = require('../linked-visits-customer');
    const done = await customerMoveTogether(svc, { stamp: offer.stamp, date, start, key: VERIFIED_CALLER, guard });
    for (const id of done.ids) ctx.markRescheduled?.(id, { confirmed: true });
    return `Visits rescheduled to ${date}: ${named(done.jobs)}. Tell the caller each arrival window clearly.${done.texted ? ' A text with the new time was sent.' : ''}`;
  } catch (err) {
    if (err.code === 'LINKED_NO_FIT') {
      noteAsked(svc, ctx, null, at);
      return `That time does not fit ${countWord(offer.jobs)} jobs, so nothing moved. Tell the caller, then offer another time from find_slots, or ask if only the ${svc.service_type} should move.`;
    }
    if (err.code !== 'SCOPE_CHANGED') throw err;
    return 'These jobs just changed, so nothing moved. Call reschedule_visit again to see them, or offer log_callback.';
  }
}

/**
 * What the tool answers. A visit that goes alone, and "one", are moved by `moveOne(note)`, the tool's own single move. `isLive()`: a
 * real call, as the single move checks it.
 */
async function moveWithLinked({ svc, args, date, start, ctx, isLive, moveOne }) {
  const { VERIFIED_CALLER, customerOffer } = require('../linked-visits-customer');
  const offer = linkedVisitsTogetherLive() ? await customerOffer(svc, VERIFIED_CALLER) : null;
  const at = `${date} ${start}`;
  const alone = offer?.together ? null : askAlone(svc, offer, args, ctx, at);
  if (alone) return alone;
  if (!offer) return moveOne('');
  const stays = ` Also tell the caller: ${services(offer.jobs.filter((job) => !job.opened))} on ${dateOnlyString(svc.scheduled_date)} did not move.`;
  if (!offer.together) return moveOne(`${stays} To move that too, offer log_callback or transfer_to_office.`);
  const choice = choiceOf(svc, offer, args, ctx, at);
  if (!choice) return ask(svc, offer, ctx, at);
  if (choice === 'one') return moveOne(stays);
  if (ctx.sandbox === true) {
    ctx.markRescheduled?.(svc.id, { confirmed: true, sandbox: true });
    return `Sandbox test: would move ${named(offer.jobs)} together to ${date}. Nothing written on sandbox.`;
  }
  if (!(await isLive())) return 'Rescheduling cannot be finalized without a live call record; save details with log_callback instead.';
  return moveAll({ svc, offer, date, start, at, ctx });
}

module.exports = { moveWithLinked, questionSaid, questionCut };
