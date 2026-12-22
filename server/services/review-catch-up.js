/**
 * The owner's catch-up list (owner 2026-12-21, "ok go, build"): active customers served in the last 180 days with no
 * review on record who were never asked for one. It only lists. A text goes one tap at a time through
 * services/staff-review-text.js, which checks everything again.
 *
 * Google does not say who posted, so some of these people may have reviewed already; the page says so.
 */
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnly } = require('./visit-groups');
const { ASK_TOUCH_SQL } = require('./review-outreach-templates');

const SERVED_WITHIN_DAYS = 180;
const LIST_LIMIT = 300;
const HISTORY_CHUNK = 10;

// Newest visit first. A customer with any delivered ask, a review plan running or texts turned off is not on the list.
function candidates() {
  const customerRows = (table) => db(table).select(db.raw('1')).whereRaw(`${table}.customer_id = customers.id`);
  return db('customers')
    .join('scheduled_services as visit', 'visit.customer_id', 'customers.id')
    .where({ 'customers.active': true, 'visit.status': 'completed' })
    .where('visit.scheduled_date', '>=', etDateString(addETDays(new Date(), -SERVED_WITHIN_DAYS)))
    .where('visit.scheduled_date', '<=', etDateString(new Date()))
    .whereNull('customers.deleted_at')
    .whereRaw('customers.has_left_google_review IS NOT TRUE')
    .whereRaw("COALESCE(customers.phone, '') <> ''")
    .whereNotExists(customerRows('google_reviews'))
    .whereNotExists(customerRows('review_requests').whereRaw('(review_requests.sms_sent_at IS NOT NULL OR review_requests.sent_at IS NOT NULL)')
      .whereRaw(ASK_TOUCH_SQL))
    .whereNotExists(customerRows('review_sequences').whereIn('review_sequences.status', ['active', 'deferred', 'redeeming']))
    .whereNotExists(customerRows('notification_prefs')
      .whereRaw("(notification_prefs.review_request IS FALSE OR notification_prefs.sms_enabled IS FALSE OR notification_prefs.review_request_channel = 'email')"))
    .distinctOn('customers.id')
    .orderBy(['customers.id', { column: 'visit.scheduled_date', order: 'desc' }])
    .select('customers.id', 'customers.first_name', 'customers.last_name', 'customers.city', 'visit.service_type', 'visit.scheduled_date');
}

// An ask can also be a text someone typed by hand, which leaves no review_requests row.
async function neverAsked(rows) {
  const { lastManualAskAt } = require('./review-ask-history');
  const kept = [];
  for (let i = 0; i < rows.length; i += HISTORY_CHUNK) {
    const chunk = rows.slice(i, i + HISTORY_CHUNK);
    const asked = await Promise.all(chunk.map((row) => lastManualAskAt(row.id, { since: new Date(0) })));
    kept.push(...chunk.filter((_row, index) => !asked[index]));
  }
  return kept;
}

async function reviewCatchUpList() {
  const newest = await db.from(candidates().as('list')).orderBy('scheduled_date', 'desc').orderBy('id').limit(LIST_LIMIT);
  return {
    days: SERVED_WITHIN_DAYS,
    more: newest.length === LIST_LIMIT, // older ones exist that were not looked at
    customers: (await neverAsked(newest)).map((row) => ({
      customerId: row.id,
      name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
      city: row.city || null,
      service: row.service_type || null,
      visitedOn: dateOnly(row.scheduled_date),
    })),
  };
}

module.exports = { reviewCatchUpList };
