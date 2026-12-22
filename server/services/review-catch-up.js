/**
 * The owner's catch-up list (owner 2026-12-21, "ok go, build"): active customers served in the last 180 days with no
 * review on record who were never asked for one. It only lists. A text goes one tap at a time through
 * services/staff-review-text.js, which checks everything again.
 *
 * Google does not say who posted, so some of these people may have reviewed already; the page says so.
 */
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { toE164 } = require('../utils/phone');
const { dateOnly } = require('./visit-groups');
const { ASK_TOUCH_SQL } = require('./review-outreach-templates');

const SERVED_WITHIN_DAYS = 180;
const LIST_LIMIT = 300; // names shown, counted after everyone already asked is out
const HISTORY_CHUNK = 10;

// Newest visit that was really done, first. Off the list: any delivered ask, a review link they opened (a scanned code
// counts), an ask waiting to go out, a review plan running, texts turned off.
function candidates() {
  const customerRows = (table) => db(table).select(db.raw('1')).whereRaw(`${table}.customer_id = customers.id`);
  return db('customers')
    .join('scheduled_services as visit', 'visit.customer_id', 'customers.id')
    .where({ 'customers.active': true, 'visit.status': 'completed' })
    .where('visit.scheduled_date', '>=', etDateString(addETDays(new Date(), -SERVED_WITHIN_DAYS)))
    .where('visit.scheduled_date', '<=', etDateString(new Date()))
    .whereRaw(`NOT EXISTS (SELECT 1 FROM service_records sr WHERE sr.scheduled_service_id = visit.id
      AND (sr.structured_notes->>'visitOutcome' IN ('incomplete', 'customer_declined') OR sr.structured_notes->>'internalOnlyCompletion' = 'true'))`)
    .whereNull('customers.deleted_at')
    .whereRaw('customers.has_left_google_review IS NOT TRUE')
    .whereNotExists(customerRows('google_reviews'))
    .whereNotExists(customerRows('review_requests').whereRaw('(review_requests.sms_sent_at IS NOT NULL OR review_requests.sent_at IS NOT NULL OR review_requests.redirected_at IS NOT NULL'
      + " OR review_requests.status = 'sending' OR (review_requests.status = 'pending' AND review_requests.scheduled_for IS NOT NULL))")
      .whereRaw(ASK_TOUCH_SQL))
    .whereNotExists(customerRows('review_sequences').where((plan) => plan.whereIn('review_sequences.status', ['active', 'deferred', 'redeeming'])
      .orWhere({ 'review_sequences.status': 'stopped', 'review_sequences.stop_reason': require('./visit-completion-summary').PARKED_REVIEW_REASON })))
    .whereNotExists(customerRows('notification_prefs')
      .whereRaw("(notification_prefs.review_request IS FALSE OR notification_prefs.sms_enabled IS FALSE OR notification_prefs.review_request_channel = 'email')"))
    .distinctOn('customers.id')
    .orderBy(['customers.id', { column: 'visit.scheduled_date', order: 'desc' }, // same order as staff-review-text.js
      { column: 'visit.completed_at', order: 'desc', nulls: 'last' }, { column: 'visit.id', order: 'desc' }])
    .select('customers.*', 'visit.id as visit_id', 'visit.service_type', 'visit.scheduled_date');
}

// The number the text would really go to, by the sender's own rule, without the ones that said STOP.
async function reachable(rows) {
  const { resolveServiceContactSmsRecipient } = require('./recipient-optin');
  const phones = await Promise.all(rows.map(async (row) => toE164((await resolveServiceContactSmsRecipient(row)).phone)));
  const stopped = new Set(await db('messaging_suppression').whereIn('phone', phones.filter(Boolean)).where({ active: true }).pluck('phone'));
  return rows.filter((_row, index) => phones[index] && !stopped.has(phones[index]));
}

// An ask can also be a text someone typed by hand, which leaves no review_requests row. Stops one past the list's length.
async function neverAsked(rows) {
  const { lastManualAskAt } = require('./review-ask-history');
  const kept = [];
  for (let i = 0; i < rows.length && kept.length <= LIST_LIMIT; i += HISTORY_CHUNK) {
    const chunk = await reachable(rows.slice(i, i + HISTORY_CHUNK));
    const asked = await Promise.all(chunk.map((row) => lastManualAskAt(row.id, { since: new Date(0) })));
    kept.push(...chunk.filter((_row, index) => !asked[index]));
  }
  return kept;
}

async function reviewCatchUpList() {
  const never = await neverAsked(await db.from(candidates().as('list')).orderBy('scheduled_date', 'desc').orderBy('id'));
  return {
    days: SERVED_WITHIN_DAYS,
    more: never.length > LIST_LIMIT,
    customers: never.slice(0, LIST_LIMIT).map((row) => ({
      customerId: row.id,
      visitId: row.visit_id, // the text is about this visit and names its technician
      name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      city: row.city || null,
      service: row.service_type || null,
      visitedOn: dateOnly(row.scheduled_date),
    })),
  };
}

module.exports = { reviewCatchUpList };
