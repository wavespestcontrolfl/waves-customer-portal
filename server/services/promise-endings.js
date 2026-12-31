/**
 * How a promise Waves made ends (owner 2026-12-30, Messages > Promises). It is done, with how it was done; not
 * needed, with a reason; or moved, to a new date the customer has been told. PATCH /commitments/:id reads its
 * request through readEnding, so every screen follows one rule. A customer's own promise keeps the plain actions.
 */
const { recordAuditEvent } = require('./audit-log');
const { parseETDateTime } = require('../utils/datetime-et');

const DONE_HOW = ['call', 'text', 'email', 'quote', 'visit'];
const NOT_NEEDED = ['customer_declined', 'settled', 'duplicate', 'wrong_number'];

const refuse = (message) => { throw Object.assign(new Error(message), { status: 400 }); };

function readMove({ due_at: dueAt, customer_told: told, description }, kind, now) {
  // The office may move a promise only the owner may reword (promise-owner-only.js).
  if (description != null) refuse('Moving a promise changes only its date');
  // Its own worker sends a promised reschedule link, and leaves alone one a person edited: moving it would stop the link.
  if (kind === 'send_reschedule_link') refuse('A reschedule link is sent by itself and cannot be moved');
  // A time with no offset is Eastern, as everywhere else on the ledger (parseDueAt).
  const at = typeof dueAt === 'string' ? parseETDateTime(dueAt) : null;
  if (!at || Number.isNaN(at.getTime()) || at <= now) refuse('Pick a new date that has not passed');
  if (told !== true) refuse('Tell the customer the new date first');
  return { action: 'edit', due_at: at.toISOString(), due_type: 'deadline', moved: true };
}

// -> what the ledger is asked to do: { action, due_at, due_type, ending, moved }
function readEnding(body, promise, now = new Date()) {
  const { action, due_at, ending } = body || {};
  if (promise.party !== 'waves') return { action, due_at };
  if (action === 'move') return readMove(body, promise.kind, now);
  if (action === 'dismiss' && !NOT_NEEDED.includes(ending)) refuse('Say why this promise is not needed');
  if (action === 'fulfill' && ending != null && !DONE_HOW.includes(ending)) refuse('Say how this promise was kept');
  return { action, due_at, ending: ['dismiss', 'fulfill'].includes(action) ? ending : null };
}

// A move and the record that the customer was told are one write. `update` is the ledger's own edit.
async function withMoveRecord(conn, { moved, due_at: dueAt }, { id, actorId }, update) {
  if (!moved) return update(conn);
  return conn.transaction(async (trx) => {
    const row = await update(trx);
    await recordAuditEvent({ actor_type: 'technician', actor_id: actorId, action: 'promise_moved', resource_type: 'call_commitment',
      resource_id: id, metadata: { due_at: dueAt, customer_told: true }, critical: true, trx });
    return row;
  });
}

module.exports = { DONE_HOW, NOT_NEEDED, readEnding, withMoveRecord };
