/**
 * Intelligence Bar — a visit finished by complete_visit waits one minute before anything goes out
 * server/services/intelligence-bar/complete-visit-hold.js
 *
 * Owner "Yes, add 3 through 8" 2026-12-28, dark behind GATE_IB_UNDO_VISIT, and only while GATE_FAST_COMPLETE_UNDO_SEND is on. The
 * wait and the way back are the Fast Complete sheet's own (staged-service-completion.js): while the row is `pending` no text,
 * email, invoice or charge exists, so stopping it takes back nothing that went out. Once it has started it can't be stopped,
 * and nothing here gives money back or recalls a text.
 */
const db = require('../../models/db');
const Staged = require('../staged-service-completion');

const SAID = 'It goes out in one minute. Say undo to stop it.';
const CARD_LINE = 'Waits one minute first. Until then, open the visit to stop it';

function holding() {
  const gates = require('../../config/feature-gates');
  return gates.ibUndoVisitLive() && gates.fastCompleteUndoSendLive();
}

/** Stops `complete` for a minute: answers as a completion does ({ status, body }), with body.held while it waits. */
async function hold({ body, idempotencyKey, serviceId, actor }) {
  // A stopped finish never runs again under its own key, so the same words after an undo need a new one.
  const [{ count }] = await db(Staged.TABLE).where({ scheduled_service_id: serviceId, status: 'cancelled' }).count('id as count');
  const result = await Staged.stageServiceCompletion({
    scheduledServiceId: serviceId, actor, body, idempotencyKey: Number(count) ? `${idempotencyKey}:${count}` : idempotencyKey,
  });
  const staged = result.body?.staged;
  if (result.status >= 300 || !staged) return result;
  return staged.status === 'committed' ? { status: 200, body: staged.result } : { status: 200, body: { success: true, held: true, stagedId: staged.id } };
}

/** What finishes the visit: the one-minute wait, or the completion itself, as the approved card said. */
const completer = (held) => (held ? hold : require('../complete-scheduled-service').completeScheduledService);

module.exports = { SAID, CARD_LINE, holding, completer };
