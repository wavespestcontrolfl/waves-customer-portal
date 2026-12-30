'use strict';

/**
 * The call move agent inside the call pipeline (GATE_CALL_MOVE_AGENT).
 *
 *   shadow: both readers read, the answers are saved, and the fixed wording
 *           rules go on deciding alone.
 *   live:   the agent decides. A move goes through call-reschedule-apply.js and
 *           its safety checks; anything unsure stays with a person.
 *
 * The office gets a bell for every move, with the old and new time and the
 * words from the call, and for a call a person must settle that has no open
 * card. The customer gets no message.
 */

const { callMoveAgentMode } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');
const { runCallMoveAgent } = require('./call-move-agent');
const logger = require('./logger');

const HANDLED = new Set(['already_applied', 'handled_after_call', 'superseded_by_newer_pass', 'already_at_requested_time']);

function movedFromThisCall(conn, callId) {
  return conn('activity_log').whereIn('action', ['call_reschedule_applied', 'call_makeup_move_applied'])
    .whereRaw("metadata->>'call_log_id' = ?", [String(callId)]).first('id');
}

/**
 * Read the call before anything moves. Returns { agentMove } for the mover to
 * act on, or {} when the fixed rules decide: agent off or in shadow, call not
 * worth reading, no answer from the first reader, or one that says no visit is
 * to change (one reader alone must not drop a move those rules would make).
 * Never throws.
 */
async function readForMove({ conn, callId, procGeneration = null, run = runCallMoveAgent }) {
  const mode = callMoveAgentMode();
  if (mode === 'off') return {};
  try {
    if (await movedFromThisCall(conn, callId)) return {};
    const call = await conn('call_log').where({ id: callId })
      .modify((query) => { if (procGeneration != null) query.where('processing_generation', procGeneration); }).first();
    const decision = call ? await run({ conn, call, mode }) : null;
    if (mode !== 'live' || !decision || ['failed', 'none'].includes(decision.action)) return {};
    return { agentMove: decision };
  } catch (err) {
    logger.warn(`[call-move-agent] call not read: ${err.message}`);
    return {};
  }
}

function slotWords(date, start) {
  const day = new Date(`${dateOnlyString(date)}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const hour = Number(String(start || '').slice(0, 2));
  return /^\d{2}:/.test(String(start || '')) ? `${day} at ${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}` : day;
}

function movedAlert({ name, customerId, callId, agentMove, result, quotes }) {
  const { fitAction } = require('./admin-alert-names');
  return {
    area: 'Schedule',
    action: fitAction('Schedule', name, [(who) => `check ${who}'s moved visit`]),
    why: `A phone call moved it from ${slotWords(agentMove.from.date, agentMove.from.start)} to ${slotWords(result.newDate, result.newWindow.start)}.`,
    severity: 'needs-you', link: `/admin/customers?customerId=${customerId}`,
    subject: { type: 'visit', id: String(result.visitId) }, doneWhen: 'moved_visit_checked', who: 'person',
    detail: quotes, key: `call-move-applied:${callId}`,
  };
}

function personAlert({ name, customerId, callId, quotes }) {
  const { fitAction } = require('./admin-alert-names');
  return {
    area: 'Schedule',
    action: fitAction('Schedule', name, [(who) => `settle ${who}'s visit change`]),
    why: 'They talked about changing a visit on a call, and the calendar has not changed.',
    severity: 'needs-you', link: `/admin/customers?customerId=${customerId}`,
    subject: { type: 'call', id: String(callId) }, doneWhen: 'visit_change_settled', who: 'person',
    detail: quotes, key: `call-move-person:${callId}`,
  };
}

const said = (read) => [read?.staff_quote, read?.caller_quote, read?.day_quote].filter(Boolean).map((quote) => `“${quote}”`).join(' ');

/** Tell the office what the live agent did with the call. Never throws: a missed bell must not undo a move. */
async function tellOffice({ conn, callId, agentMove, result, raise = null }) {
  try {
    const moved = result.outcome === 'applied';
    if (!moved && (result.outcome === 'noop' || HANDLED.has(result.reason))) return null;
    if (!moved && await conn('triage_items').where({ call_log_id: callId }).whereIn('status', ['open', 'in_progress']).first('id')) return null;
    const row = await conn('call_log').leftJoin('customers', 'customers.id', 'call_log.customer_id').where('call_log.id', callId)
      .first('call_log.customer_id', 'customers.first_name', 'customers.last_name');
    const read = await conn('call_move_reads').where({ call_log_id: callId, mode: 'live' }).orderBy('created_at', 'desc').first('first_read');
    const facts = { name: [row.first_name, row.last_name].filter(Boolean).join(' ') || 'A customer', customerId: row.customer_id, callId, agentMove, result, quotes: said(read?.first_read?.answer) };
    const { detail, key, ...spec } = moved ? movedAlert(facts) : personAlert(facts);
    return await (raise || require('./admin-alert-compose').raiseAdminAlert)('schedule', spec, { dedupeKey: key, bell: true, detail });
  } catch (err) {
    logger.warn(`[call-move-agent] office not told: ${err.message}`);
    return null;
  }
}

/** The pipeline's one step for a visit change on a call: read, move or hold, tell the office. */
async function applyCallMove({ conn, call, procGeneration, appointmentCreated, run }) {
  const mover = require('./call-reschedule-apply');
  const { agentMove } = await readForMove({ conn, callId: call.id, procGeneration, run });
  if (!agentMove) return mover.applyCallReschedule({ conn, call, procGeneration, appointmentCreated });
  try {
    const result = await mover.applyCallReschedule({ conn, call, procGeneration, appointmentCreated, rules: mover.agentMoveRules(agentMove) });
    await tellOffice({ conn, callId: call.id, agentMove, result });
    return result;
  } catch (err) {
    // The schedule refused the agreed slot (taken, blocked): a person has to settle it.
    if (!(await movedFromThisCall(conn, call.id))) await tellOffice({ conn, callId: call.id, agentMove, result: { outcome: 'skipped', reason: 'schedule_refused' } });
    throw err;
  }
}

module.exports = { readForMove, tellOffice, applyCallMove };
