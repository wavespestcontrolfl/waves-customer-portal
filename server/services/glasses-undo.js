'use strict';

/**
 * "Undo" said into the glasses (owner "Yes, add 3 through 8" 2026-12-28, GATE_IB_UNDO_VISIT). It stops the last visit he finished
 * by voice while that still waits its one minute (intelligence-bar/complete-visit-hold.js), and nothing else. No model hears it
 * and no card is made: a minute is too short for both, and stopping sends nothing. Once the finish has started he is told that
 * it can't be taken back; it never says "stopped" unless the row was stopped before anything went out.
 */
const db = require('../models/db');
const logger = require('./logger');
const Staged = require('./staged-service-completion');
const { KEY } = require('./intelligence-bar/complete-visit-hold');
const { ibUndoVisitLive } = require('../config/feature-gates');

const LOOKS_BACK = '15 minutes';
// The whole sentence, so "undo the move for Ada" stays a command for the bar.
const UNDO = /^(?:(?:hey )?waves )?(?:please )?(?:undo(?: (?:it|that|this|the (?:last )?(?:visit|one)|(?:that|this|the last) visit))?|take (?:it|that) back|(?:don'?t|do not) send (?:it|that))(?: please)?$/;

const SAY = {
  stopped: (name) => `Stopped. Nothing was sent or billed. ${name ? `The visit for ${name}` : 'The visit'} is open again.`,
  already: 'That one is stopped already.',
  tooLate: "Too late. That visit is finished, and a text or a bill that went out can't be taken back. Look at your phone.",
  failed: 'That visit did not finish. Look at your phone.',
  none: 'I can only take back a visit you finished by voice in the last minute. For anything else, say what to change.',
  broken: 'I could not check that. Look at your phone.',
};

const heard = (words) => words.toLowerCase().replace(/’/g, "'").replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
const asked = (words) => ibUndoVisitLive() && UNDO.test(heard(words));

const lastFinish = (technicianId) => db(`${Staged.TABLE} as s`).join('scheduled_services as v', 'v.id', 's.scheduled_service_id').leftJoin('customers as c', 'c.id', 'v.customer_id')
  .where('s.created_by_technician_id', technicianId).where('s.idempotency_key', 'like', `${KEY}%`).whereRaw(`s.created_at > now() - interval '${LOOKS_BACK}'`)
  .orderBy('s.created_at', 'desc').first('s.id', 's.status', 's.scheduled_service_id', 'c.first_name', 'c.last_name');

const ENDED = { cancelled: SAY.already, committing: SAY.tooLate, committed: SAY.tooLate, failed: SAY.failed };

async function stopLast(technicianId) {
  const last = await lastFinish(technicianId);
  if (!last) return SAY.none;
  if (last.status !== 'pending') return ENDED[last.status] || SAY.broken;
  const { body } = await Staged.cancelStagedCompletion({ scheduledServiceId: last.scheduled_service_id, stageId: last.id, pendingOnly: true });
  // It started, or ended, between the read and the stop.
  if (body.cancelled !== true) return ENDED[body.staged?.status] || SAY.broken;
  return SAY.stopped([last.first_name, last.last_name].filter(Boolean).join(' '));
}

/** What he hears: { outcome, say, ends, action }. */
async function answer(holder) {
  const say = await stopLast(holder.tech.id).catch((err) => {
    logger.error(`[glasses-undo] failed (${err.code || err.name || 'error'})`);
    return SAY.broken;
  });
  return { outcome: say === SAY.broken ? 'failed' : 'answered', say, ends: / phone\.$/.test(say) ? 'phone' : null, action: 'undo_visit' };
}

module.exports = { SAY, asked, answer };
