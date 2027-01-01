'use strict';

/**
 * The phone agent and a visit that is one visit with other jobs that day (owner 2026-12-30: name both and ask "Both" or "Only this
 * one". "Never assume."). GATE_LINKED_VISITS_TOGETHER. The rules and the move are the reschedule page's (linked-visits-customer.js).
 *
 * The tool asks first, always: an answer counts only when the caller has spoken since the jobs were named, and only for that same
 * list. The caller is the verified account holder, so jobs whose texts go to other people are named too, and those people get
 * their own text.
 */
const { linkedVisitsTogetherLive } = require('../../config/feature-gates');
const { dateOnlyString } = require('../../utils/date-only');

const arrival = (start) => {
  const { arrivalWindowRange, formatSmsTimeRange } = require('../../utils/sms-time-format');
  return formatSmsTimeRange(arrivalWindowRange(start));
};
const named = (jobs) => jobs.map((job) => `${job.service} (arrival ${arrival(job.start)})`).join(' and ');
const countWord = (jobs) => (jobs.length > 2 ? `all ${jobs.length}` : 'both');

// What was asked on this call: visit id -> { stamp, turn }, `turn` counting what the caller has said.
const askedOn = (ctx) => { ctx.linkedAsks = ctx.linkedAsks || new Map(); return ctx.linkedAsks; };

function ask(svc, offer, ctx) {
  const earlier = askedOn(ctx).get(svc.id);
  // Asked already in this turn: the caller has not spoken since.
  if (earlier?.stamp !== offer.stamp) askedOn(ctx).set(svc.id, { stamp: offer.stamp, turn: ctx.callerTurns });
  return `Nothing has moved yet. On ${dateOnlyString(svc.scheduled_date)} this visit goes with another job: ${named(offer.jobs)}. Name every job and ask the caller whether to move ${countWord(offer.jobs)} or only the ${svc.service_type}. Do not choose for them. Then call reschedule_visit again with the same slot_ref and visit_ref, and linked "both" or "one".`;
}

function answered(svc, offer, args, ctx) {
  const asked = askedOn(ctx).get(svc.id);
  return asked?.stamp === offer.stamp && asked.turn !== ctx.callerTurns && ['both', 'one'].includes(args.linked) ? args.linked : null;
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
    askedOn(ctx).set(svc.id, { stamp: offer.stamp, turn: ctx.callerTurns });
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
  // "Both" never becomes one: the other job changed since the caller was asked.
  if (args.linked === 'both' && !offer?.together) return `Nothing has moved. The other job can no longer move with the ${svc.service_type}. Tell the caller, and ask whether to move only the ${svc.service_type}. If yes, call reschedule_visit again with linked "one"; otherwise offer log_callback.`;
  if (!offer) return moveOne('');
  const stays = ` Also tell the caller: ${named(offer.jobs.filter((job) => !job.opened))} on ${dateOnlyString(svc.scheduled_date)} did not move.`;
  if (!offer.together) return moveOne(`${stays} To move that too, offer log_callback or transfer_to_office.`);
  const answer = answered(svc, offer, args, ctx);
  if (!answer) return ask(svc, offer, ctx);
  if (answer === 'one') return moveOne(stays);
  if (ctx.sandbox === true) {
    ctx.markRescheduled?.(svc.id, { confirmed: true, sandbox: true });
    return `Sandbox test: would move ${named(offer.jobs)} together to ${date}. Nothing written on sandbox.`;
  }
  if (!(await isLive())) return 'Rescheduling cannot be finalized without a live call record; save details with log_callback instead.';
  return moveAll({ svc, offer, date, start, ctx });
}

module.exports = { moveWithLinked };
