/**
 * "A staff action answers a text" (owner
 * 2026-10-29, decision page "Stuck Alert Fixes" F1).
 *
 * A customer texts "please remove that spot" or "I will Zelle you $108"; the
 * office does the thing (books the visit, records the payment) and the system
 * texts the customer a confirmation or a receipt. Those texts are automatic
 * types, so the Messages reader never counted them as an answer and the text
 * stayed "needs reply". This module is the ONE definition of the actions that
 * count, shared by the admin-alert witness (admin-alert-contact-witnesses.js)
 * and the Messages reader (sms-pending-conversations.js).
 *
 * A staff action answers a text when it is for the text's customer (by
 * customer id only, never by phone), happened after the text and within
 * STAFF_ACTION_WINDOW_HOURS of it, and is one of:
 *   - a visit a person created in the admin (visitFacts below);
 *   - a payment a person recorded (paymentFacts below);
 *   - a visit a person moved to another day (moveFilter below).
 * Pure definitions and SQL fragments: nothing here reads the db.
 */

const { VISIT_NEVER_RAN_STATUSES } = require('./invoice-helpers');
const { CUSTOMER_STAGES, FORMER_CUSTOMER_STAGES } = require('./customer-stages');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { smsDeliveredSql } = require('./staff-contact');
const { phoneIdentitySql } = require('./sms-response-policy');

const STAFF_ACTION_WINDOW_HOURS = 24;
const ASSESSMENT_INTAKE_LOOKBACK_DAYS = 14;
const ASSESSMENT_SERVICE_TYPE = 'Waves Assessment';
const ASSESSMENT_INTAKE_SMS_TYPES = Object.freeze(['auto_reply', 'voicemail_quote_link', 'missed_call_text_back']);

// scheduled_services.source_action values that mean a PERSON booked the visit
// in the admin. Every other value is automatic or customer-driven and is NOT a
// staff action: voice_agent, ai_call_pipeline*, ai_call_outbound_review,
// package_followup_auto, the booking pages and estimate acceptance (no
// source_action or their own), auto-dispatch and series top-ups.
//   - admin_manual: the admin create-visit route (routes/admin-schedule.js) and
//     the Dispatch follow-up button (services/completion-followup-booking.js
//     default). The real case: the office booked a re-service for a customer
//     who had just texted.
//   - admin_ib: the Intelligence Bar close-out repair booking the follow-up
//     visit a person approved on a card (services/intelligence-bar/
//     closeout-repair-tools.js).
//   - admin_new_caller: the office booked a visit for a new caller while on the
//     call (services/booking/new-caller-visit.js); the customer is linked to
//     it later, so only a visit already linked to this customer counts.
const STAFF_VISIT_SOURCE_ACTIONS = Object.freeze(['admin_manual', 'admin_ib', 'admin_new_caller']);
// Self-booked free Waves Assessments via the lead consultation link
// (routes/inspection-public.js) also resolve a prior lead-intake text thread
// within 24 hours ONLY when the row is a server-verified Waves Assessment for a
// non-customer prospect with an open unconverted lead and recent lead-intake
// outbound SMS before the booking. Existing/former customers and unrelated
// portal bookings stay excluded so billing/service questions never disappear.
const SELF_BOOKED_ASSESSMENT_SOURCES = Object.freeze(['inspection_link']);
const NON_PROSPECT_STAGES = Object.freeze([...CUSTOMER_STAGES, ...FORMER_CUSTOMER_STAGES]);

// invoices.payment_recorded_by values written by a SYSTEM recorder, not a
// person. The Zelle notice reconciler (services/zelle-notice-reconciler.js
// RECORDED_BY, asserted equal in the tests) settles an invoice from a bank or
// email notice with nobody in the admin; a person's recording stores their name,
// email, technician id or the 'admin' fallback. A card or Auto Pay payment
// stores no payment_recorded_by at all.
const SYSTEM_PAYMENT_RECORDERS = Object.freeze(['zelle-notice-reconciler']);

const KIND_VISIT = 'visit';
const KIND_PAYMENT = 'payment';
const KIND_MOVE = 'move';

// reschedule_log rows that mean a PERSON moved the visit in the admin, one visit or its series (owner 2027-01-01, "close
// texts that need no answer"). Auto-dispatch, day re-plans, rain-outs, no-shows and the customer's own moves are written
// with another initiated_by or reason_code. A change of time on the same day is route tidying, so it answers nothing.
const STAFF_MOVE_INITIATORS = Object.freeze(['admin', 'admin_ib']);
const STAFF_MOVE_REASONS = Object.freeze(['admin', 'admin_edit', 'admin_series']);

// What the admin alert and the digest say, in plain words.
const STAFF_ACTION_REASONS = Object.freeze({
  [KIND_VISIT]: 'A visit was booked',
  [KIND_PAYMENT]: 'A payment was recorded',
  [KIND_MOVE]: 'The visit was moved',
});

const literal = (list) => list.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(', ');

// Shared SQL predicate for a server-verified lead-intake Waves Assessment self-booking.
// Used identically by visitFilter (Knex) and staffActionExistsSql (raw SQL).
// Requires delivered/provider-accepted outbound intake SMS (never failed/pending sends);
// when conversation bounds (afterSql / peerSql / endpointSql) are passed, ties that intake
// SMS strictly to the same phone conversation before the inbound text.
function assessmentIntakeBookingSql(alias, { afterSql = null, peerSql = null, endpointSql = null } = {}) {
  const convClauses = [];
  if (afterSql) convClauses.push(`AND intake_sms.created_at <= ${afterSql}`);
  if (peerSql) convClauses.push(`AND ${phoneIdentitySql('intake_sms.to_phone')} = ${peerSql}`);
  if (endpointSql) convClauses.push(`AND ${phoneIdentitySql('intake_sms.from_phone')} = ${endpointSql}`);
  const convSql = convClauses.length ? `\n        ${convClauses.join('\n        ')}` : '';
  const ownerClause = `(intake_sms.customer_id = ${alias}.customer_id OR intake_sms.customer_id IS NULL)`;
  return `(${alias}.source IN (${literal(SELF_BOOKED_ASSESSMENT_SOURCES)})
    AND ${alias}.service_type = '${ASSESSMENT_SERVICE_TYPE}'
    AND EXISTS (
      SELECT 1 FROM customers intake_cust
      WHERE intake_cust.id = ${alias}.customer_id
        AND intake_cust.deleted_at IS NULL
        AND COALESCE(intake_cust.pipeline_stage, '') NOT IN (${literal(NON_PROSPECT_STAGES)})
    )
    AND EXISTS (
      SELECT 1 FROM leads intake_lead
      WHERE intake_lead.customer_id = ${alias}.customer_id
        AND intake_lead.deleted_at IS NULL
        AND intake_lead.converted_at IS NULL
        AND intake_lead.status IN (${literal(OPEN_LEAD_STATUSES)})
    )
    AND EXISTS (
      SELECT 1 FROM sms_log intake_sms
      WHERE ${ownerClause}
        AND intake_sms.direction = 'outbound'
        AND intake_sms.message_type IN (${literal(ASSESSMENT_INTAKE_SMS_TYPES)})
        AND ${smsDeliveredSql('intake_sms')}
        AND intake_sms.created_at <= ${alias}.created_at
        AND intake_sms.created_at >= ${alias}.created_at - INTERVAL '${ASSESSMENT_INTAKE_LOOKBACK_DAYS} days'${convSql}
    ))`;
}

// Visit and payment rows, as the knex queries of the alert witness read them.
// `visitFilter(query)` / `paymentFilter(query)` narrow a scheduled_services
// (alias ss) / invoices (alias inv) query to the rows that are a staff action;
// the caller adds the customer, the time window and the select.
function visitFilter(query) {
  return query
    .whereNull('ss.recurring_parent_id')
    .where((w) => w
      .whereIn('ss.source_action', STAFF_VISIT_SOURCE_ACTIONS)
      .orWhereRaw(assessmentIntakeBookingSql('ss')))
    .where((w) => w.whereNull('ss.status').orWhereNotIn('ss.status', VISIT_NEVER_RAN_STATUSES));
}

function paymentFilter(query) {
  return query
    .whereRaw("NULLIF(BTRIM(inv.payment_recorded_by), '') IS NOT NULL")
    .whereNotIn('inv.payment_recorded_by', SYSTEM_PAYMENT_RECORDERS)
    .whereNotNull('inv.payment_recorded_at');
}

// The same for a moved visit: reschedule_log (alias rl) joined to its visit (alias ss).
const staffMoveSql = (rl, ss) => `${rl}.initiated_by IN (${literal(STAFF_MOVE_INITIATORS)}) AND ${rl}.reason_code IN (${literal(STAFF_MOVE_REASONS)})
      AND ${rl}.new_date <> ${rl}.original_date AND (${ss}.status IS NULL OR ${ss}.status NOT IN (${literal(VISIT_NEVER_RAN_STATUSES)}))`;
const moveFilter = (query) => query.join('scheduled_services as ss', 'ss.id', 'rl.scheduled_service_id').whereRaw(staffMoveSql('rl', 'ss'));

// SQL for the Messages reader: is there a staff action for `customerSql` in the
// 24 hours after `afterSql` (an inbound text's created_at)? No "?" and no
// ":word" in the text, so db.raw reads no binding in it.
function staffActionExistsSql(customerSql, afterSql, conversation = {}) {
  const within = (column) => `${column} > ${afterSql} AND ${column} <= ${afterSql} + INTERVAL '${STAFF_ACTION_WINDOW_HOURS} hours'`;
  const assessmentPred = assessmentIntakeBookingSql('staff_visit', {
    afterSql,
    peerSql: conversation.peerSql || null,
    endpointSql: conversation.endpointSql || null,
  });
  return `(EXISTS (
      SELECT 1 FROM scheduled_services staff_visit
      WHERE staff_visit.customer_id = ${customerSql}
        AND ${within('staff_visit.created_at')}
        AND staff_visit.recurring_parent_id IS NULL
        AND (staff_visit.source_action IN (${literal(STAFF_VISIT_SOURCE_ACTIONS)}) OR ${assessmentPred})
        AND (staff_visit.status IS NULL OR staff_visit.status NOT IN (${literal(VISIT_NEVER_RAN_STATUSES)}))
    ) OR EXISTS (
      SELECT 1 FROM invoices staff_payment
      WHERE staff_payment.customer_id = ${customerSql}
        AND ${within('staff_payment.payment_recorded_at')}
        AND NULLIF(BTRIM(staff_payment.payment_recorded_by), '') IS NOT NULL
        AND staff_payment.payment_recorded_by NOT IN (${literal(SYSTEM_PAYMENT_RECORDERS)})
    ))`;
}

// Set-based CTE body for Messages' staff_action_inbound (avoids nested correlated
// EXISTS inside OR that pushes Postgres cost past jit_above_cost = 100000).
function staffActionInboundSql(sourceCte = 'enriched_inbound') {
  const visitBase = `staff_visit.customer_id = li.customer_id AND staff_visit.created_at > li.created_at
      AND staff_visit.created_at <= li.created_at + INTERVAL '${STAFF_ACTION_WINDOW_HOURS} hours' AND staff_visit.recurring_parent_id IS NULL
      AND (staff_visit.status IS NULL OR staff_visit.status NOT IN (${literal(VISIT_NEVER_RAN_STATUSES)}))`;
  return `SELECT li.id AS inbound_id FROM ${sourceCte} li
      JOIN scheduled_services staff_visit ON ${visitBase} AND staff_visit.source_action IN (${literal(STAFF_VISIT_SOURCE_ACTIONS)}) WHERE li.customer_id IS NOT NULL
      UNION
      SELECT li.id AS inbound_id FROM ${sourceCte} li
      JOIN scheduled_services staff_visit ON ${visitBase} AND staff_visit.source IN (${literal(SELF_BOOKED_ASSESSMENT_SOURCES)}) AND staff_visit.service_type = '${ASSESSMENT_SERVICE_TYPE}'
      JOIN customers intake_cust ON intake_cust.id = staff_visit.customer_id AND intake_cust.deleted_at IS NULL AND COALESCE(intake_cust.pipeline_stage, '') NOT IN (${literal(NON_PROSPECT_STAGES)})
      JOIN leads intake_lead ON intake_lead.customer_id = staff_visit.customer_id AND intake_lead.deleted_at IS NULL AND intake_lead.converted_at IS NULL AND intake_lead.status IN (${literal(OPEN_LEAD_STATUSES)})
      JOIN sms_log intake_sms ON (intake_sms.customer_id = staff_visit.customer_id OR intake_sms.customer_id IS NULL)
        AND intake_sms.direction = 'outbound' AND intake_sms.message_type IN (${literal(ASSESSMENT_INTAKE_SMS_TYPES)}) AND ${smsDeliveredSql('intake_sms')}
        AND intake_sms.created_at <= staff_visit.created_at AND intake_sms.created_at >= staff_visit.created_at - INTERVAL '${ASSESSMENT_INTAKE_LOOKBACK_DAYS} days'
        AND intake_sms.created_at <= li.created_at AND ${phoneIdentitySql('intake_sms.to_phone')} = li.peer AND ${phoneIdentitySql('intake_sms.from_phone')} = li.endpoint
      WHERE li.customer_id IS NOT NULL
      UNION
      SELECT li.id AS inbound_id FROM ${sourceCte} li
      JOIN invoices staff_payment ON staff_payment.customer_id = li.customer_id AND staff_payment.payment_recorded_at > li.created_at
        AND staff_payment.payment_recorded_at <= li.created_at + INTERVAL '${STAFF_ACTION_WINDOW_HOURS} hours'
        AND NULLIF(BTRIM(staff_payment.payment_recorded_by), '') IS NOT NULL AND staff_payment.payment_recorded_by NOT IN (${literal(SYSTEM_PAYMENT_RECORDERS)})
      WHERE li.customer_id IS NOT NULL
      UNION
      SELECT li.id AS inbound_id FROM ${sourceCte} li
      JOIN reschedule_log staff_move ON staff_move.customer_id = li.customer_id AND staff_move.created_at > li.created_at
        AND staff_move.created_at <= li.created_at + INTERVAL '${STAFF_ACTION_WINDOW_HOURS} hours'
      JOIN scheduled_services moved_visit ON moved_visit.id = staff_move.scheduled_service_id AND ${staffMoveSql('staff_move', 'moved_visit')}
      WHERE li.customer_id IS NOT NULL`;
}

module.exports = {
  STAFF_ACTION_WINDOW_HOURS,
  ASSESSMENT_INTAKE_LOOKBACK_DAYS,
  ASSESSMENT_INTAKE_SMS_TYPES,
  STAFF_VISIT_SOURCE_ACTIONS,
  SELF_BOOKED_ASSESSMENT_SOURCES,
  SYSTEM_PAYMENT_RECORDERS,
  KIND_VISIT,
  KIND_PAYMENT,
  KIND_MOVE,
  STAFF_ACTION_REASONS,
  assessmentIntakeBookingSql,
  visitFilter,
  paymentFilter,
  moveFilter,
  staffActionExistsSql,
  staffActionInboundSql,
};
