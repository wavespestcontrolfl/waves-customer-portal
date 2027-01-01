// Calls with an open check the office answers on the call itself (owner 2027-01-01, Triage retiring).
// Left out: the cards the owner decides in Agents, Waiting, and a promise card whose promise is open in Promises.
const db = require('../models/db');
const { staleAiRowSql } = require('./call-commitments');

const OPEN = ['open', 'in_progress'];
const IN_WAITING = ['call_prepay_choice', 'call_phone_yes', 'do_not_contact_requested', 'cancellation_request', 'prior_complaint_unresolved'];
// Each card and the open promise of ours that says the same thing.
const VISIT = ['schedule_visit', 'send_appointment_confirmation'];
const IN_PROMISES = { quote_promised: ['send_estimate'], not_confirmed: VISIT, time_ambiguous: VISIT };

const openChecks = (card) => card.from('triage_items as t')
    .whereIn('t.status', OPEN).whereNotIn('t.reason_code', IN_WAITING)
    .whereRaw("t.payload->'cancel_proposal' IS NULL AND t.payload->'reschedule_proposal' IS NULL")
    .whereNotExists((p) => p.select(db.raw('1')).from('call_commitments as cc')
      .whereRaw('cc.call_log_id = t.call_log_id').where({ 'cc.status': 'open', 'cc.party': 'waves' })
      .whereRaw(`NOT ${staleAiRowSql('cc')}`) // Promises leaves these out too
      .where((same) => Object.entries(IN_PROMISES).forEach(([reason, kinds]) => same
        .orWhere((one) => one.where('t.reason_code', reason).whereIn('cc.kind', kinds)))));

// GET /ai/admin/calls?checks=1 (call_log as cl): the Check filter's own list.
function whereCallChecks(qb, query) {
  if (query?.checks === '1') qb.whereExists((card) => openChecks(card).select(db.raw('1')).whereRaw('t.call_log_id = cl.id'));
}

/** What each listed call still needs, for its row: one read for the whole list. */
async function withChecks(calls, query, conn = db) {
  if (query?.checks !== '1' || !calls.length) return calls;
  const cards = await openChecks(conn.queryBuilder()).whereIn('t.call_log_id', calls.map((call) => call.id))
    .orderByRaw("(t.severity = 'blocking') DESC, t.created_at").select('t.call_log_id', 't.reason_code');
  return calls.map((call) => ({ ...call, checks: [...new Set(cards.filter((card) => card.call_log_id === call.id).map((card) => card.reason_code))] }));
}

module.exports = { whereCallChecks, withChecks };
