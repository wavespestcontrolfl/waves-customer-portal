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

// What was asked on this call: visit id -> { stamp, turn, at }, `turn` counting what the caller has said and `at` the new time it was
// asked about (null: any, the caller is picking another).
const askedOn = (ctx) => { ctx.linkedAsks = ctx.linkedAsks || new Map(); return ctx.linkedAsks; };

function ask(svc, offer, ctx, at) {
  const earlier = askedOn(ctx).get(svc.id);
  // Asked already in this turn: the caller has not spoken since.
  if (earlier?.stamp !== offer.stamp || earlier.at !== at) askedOn(ctx).set(svc.id, { stamp: offer.stamp, turn: ctx.callerTurns, at });
  return `Nothing has moved yet. On ${dateOnlyString(svc.scheduled_date)} this visit goes with another job: ${services(offer.jobs)}. Name every job and ask the caller whether to move ${countWord(offer.jobs)} or only the ${svc.service_type}. Do not choose for them. Then call reschedule_visit again with the same slot_ref and visit_ref, and linked "both" or "one".`;
}

// The caller's answer, used up by reading it.
function answered(svc, offer, args, ctx, at) {
  const asked = askedOn(ctx).get(svc.id);
  if (asked?.stamp !== offer.stamp || asked.turn === ctx.callerTurns || ![null, at].includes(asked.at) || !['both', 'one'].includes(args.linked)) return null;
  askedOn(ctx).delete(svc.id);
  return args.linked;
}

// The caller was asked about more than one job, and now they cannot move together: the one moves only on a new answer.
function askAlone(svc, args, ctx) {
  const asked = askedOn(ctx).get(svc.id);
  if (!asked && args.linked !== 'both') return null;
  if (asked?.stamp === null && asked.turn !== ctx.callerTurns && args.linked === 'one') {
    askedOn(ctx).delete(svc.id);
    return null;
  }
  if (asked?.stamp !== null) askedOn(ctx).set(svc.id, { stamp: null, turn: ctx.callerTurns, at: null });
  return `Nothing has moved. The other job can no longer move with the ${svc.service_type}. Tell the caller, and ask whether to move only the ${svc.service_type}. If yes, call reschedule_visit again with linked "one"; otherwise offer log_callback.`;
}

async function moveAll({ svc, offer, date, start, ctx }) {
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
    // That answer is used up: another time needs the caller to speak again.
    askedOn(ctx).set(svc.id, { stamp: offer.stamp, turn: ctx.callerTurns, at: null });
    if (err.code === 'LINKED_NO_FIT') return `That time does not fit ${countWord(offer.jobs)} jobs, so nothing moved. Tell the caller, then offer another time from find_slots, or ask if only the ${svc.service_type} should move.`;
    if (err.code !== 'SCOPE_CHANGED') throw err;
    askedOn(ctx).delete(svc.id);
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
  const alone = offer?.together ? null : askAlone(svc, args, ctx);
  if (alone) return alone;
  if (!offer) return moveOne('');
  const stays = ` Also tell the caller: ${services(offer.jobs.filter((job) => !job.opened))} on ${dateOnlyString(svc.scheduled_date)} did not move.`;
  if (!offer.together) return moveOne(`${stays} To move that too, offer log_callback or transfer_to_office.`);
  const at = `${date} ${start}`;
  const answer = answered(svc, offer, args, ctx, at);
  if (!answer) return ask(svc, offer, ctx, at);
  if (answer === 'one') return moveOne(stays);
  if (ctx.sandbox === true) {
    ctx.markRescheduled?.(svc.id, { confirmed: true, sandbox: true });
    return `Sandbox test: would move ${named(offer.jobs)} together to ${date}. Nothing written on sandbox.`;
  }
  if (!(await isLive())) return 'Rescheduling cannot be finalized without a live call record; save details with log_callback instead.';
  return moveAll({ svc, offer, date, start, ctx });
}

module.exports = { moveWithLinked };
