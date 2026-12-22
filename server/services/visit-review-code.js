/**
 * The review code a finished visit shows by itself (owner 2026-12-21, "ok go, build"). It answers { url }, or
 * { url: null } for a visit that gets no code, and never says why: a customer may be looking at the screen.
 *
 * No code when the Wrap-up's review ask was off or held back, before the results visit of a lawn or tree plan, when the customer wrote in with a problem lately, and
 * whenever the ordinary review link is refused (already reviewed, review texts off, an ask about to go out). The link
 * is the one Quick Links shows as a code: making it sends nothing and does not count as asking.
 */
const db = require('../models/db');
const { staffPastVisitFilter } = require('./technician-visit-scope');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_CODE = { url: null };

// The same three facts the automatic ask reads from the visit's record (visit-completion-packets.js).
function askWasOn(notes) {
  return notes?.requestReview === true
    && (!notes.reviewSuppression || notes.reviewSuppression === 'invoice_created')
    && (!notes.visitOutcome || notes.visitOutcome === 'completed');
}

async function visitReviewCode(req, visitId) {
  if (!UUID_RE.test(String(visitId || ''))) return NO_CODE;
  const visit = await staffPastVisitFilter(req, db('scheduled_services')) // a technician: only his own
    .where({ 'scheduled_services.id': visitId, 'scheduled_services.status': 'completed' })
    .first('scheduled_services.customer_id');
  const customer = visit && await db('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first();
  if (!customer) return NO_CODE;
  const record = await db('service_records').where({ scheduled_service_id: visitId }).orderBy('created_at', 'desc')
    .first('structured_notes');
  if (!askWasOn(record?.structured_notes)) return NO_CODE;
  if (await require('./review-request').resultsVisitSkipFor({ customerId: customer.id, scheduledServiceId: visitId })) return NO_CODE;
  if (await require('./review-ask-drafter').__private.checkRecentFriction(customer)) return NO_CODE;
  const { url } = await require('./composer-customer-links').buildReviewRequestLink(customer.id);
  return { url: url || null };
}

module.exports = { visitReviewCode };
