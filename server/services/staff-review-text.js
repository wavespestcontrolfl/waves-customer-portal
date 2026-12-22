/**
 * Text a review link from the app (owner 2026-12-21, "ok go, build"). GATE_STAFF_REVIEW_TEXT, off by default.
 *
 * - One known customer, the number on file only. The sender writes the middle sentence; the greeting, "Waves", the
 *   question and the link are fixed, and the Wrap-up wording checks apply.
 * - A technician: only his own visit of the last 60 days, named by visit id, and only while it is the customer's latest
 *   visit, because the review bonus goes to the technician on the text. One text per visit, on top of the usual
 *   30-day and 3-in-6-months limits.
 * - The office: anyone, any time (owner 2026-10-01). The visit's technician keeps the credit, never the sender.
 * - The automatic review text stands down by itself: it re-reads the delivered asks right before it sends.
 */
const crypto = require('node:crypto');
const db = require('../models/db');
const { isTechnicianRequest, staffPastVisitFilter } = require('./technician-visit-scope');
const { dateOnly } = require('./visit-groups');
const { formatETDate, formatETTime, parseETDateTime } = require('../utils/datetime-et');

const REVIEW_TEXT_WINDOW_DAYS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSING = 'Mind dropping a quick review?';
const DEFAULT_MIDDLE = 'Thanks for having us out.';

class ReviewTextRefusal extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
const notFound = () => new ReviewTextRefusal(404, 'Customer not found');
const cannotSend = (message) => new ReviewTextRefusal(409, message, { cannotSend: true });
const numberChanged = () => cannotSend('The number on file changed. Close this and open it again.');

const pastVisits = (req) => staffPastVisitFilter(req, db('scheduled_services'), { days: REVIEW_TEXT_WINDOW_DAYS });
// Two visits on one day: the one still open is newer than a finished one, then the one finished last.
const byNewest = (query) => query.orderBy('scheduled_services.scheduled_date', 'desc')
  .orderByRaw("(scheduled_services.status <> 'completed') DESC")
  .orderByRaw('scheduled_services.completed_at DESC NULLS LAST').orderBy('scheduled_services.id', 'desc');
const visitColumns = ['id', 'customer_id', 'technician_id', 'service_type', 'scheduled_date'].map((column) => `scheduled_services.${column}`);

async function resolveTarget(req, { visitId, customerId }) {
  const technician = isTechnicianRequest(req);
  // Out of scope answers like an unknown id. A technician's customer comes from his visit; a customer id he sends is not read.
  const key = technician || visitId ? visitId : customerId;
  if (!UUID_RE.test(String(key || ''))) throw notFound();
  const visit = technician || visitId
    ? await pastVisits(req).where('scheduled_services.id', visitId).first(visitColumns)
    : await byNewest(pastVisits(req).where('scheduled_services.customer_id', customerId)).first(visitColumns);
  const id = visit?.customer_id || (technician || visitId ? null : customerId);
  const customer = id ? await db('customers').where({ id }).whereNull('deleted_at').first() : null;
  if (!customer) throw notFound();
  return { visit: visit || null, customer };
}

async function visitContext(visit) {
  if (!visit) return { technicianId: null, techName: null, serviceRecordId: null };
  // A visit can hold several records: the one its finish saved, else the newest (the closeout-status.js rule).
  const records = await db('service_records').where({ scheduled_service_id: visit.id }).orderBy('created_at', 'desc')
    .select('id', 'technician_id');
  const finish = await require('./completion-attempts').completionStatusForService({ serviceId: visit.id });
  const record = records.find((row) => row.id === finish?.serviceRecordId) || records[0];
  const technicianId = record?.technician_id || visit.technician_id || null;
  const tech = technicianId ? await db('technicians').where({ id: technicianId }).first('name') : null;
  return { technicianId, techName: tech?.name || null, serviceRecordId: record?.id || null };
}

const lastAskAt = (customerId, since) => require('./review-ask-history').lastAskOfAnyKindAt(customerId, since);
const askedOn = (at) => `${formatETDate(at)} at ${formatETTime(at)}`;

// What stops a technician that does not stop the office.
async function technicianStop(req, { visit, customer }) {
  const newest = await byNewest(staffPastVisitFilter({ techRole: 'admin' }, db('scheduled_services'))
    .where('scheduled_services.customer_id', customer.id)).first('scheduled_services.id', 'scheduled_services.technician_id');
  if (newest?.id !== visit.id || newest.technician_id !== req.technicianId) {
    return newest?.technician_id === req.technicianId ? 'You have a newer visit with this customer. Send it from that one.'
      : 'Another technician has visited since. The office can send this one.';
  }
  const asked = await lastAskAt(customer.id, new Date(Math.min(parseETDateTime(`${dateOnly(visit.scheduled_date)}T00:00:00`), Date.now() - 30 * 86400000)));
  if (asked) return `Not sent. A review text already went out ${askedOn(asked)}.`;
  // The same look back the automatic asks take: a customer who wrote in to cancel or complain hears from the office.
  const friction = await require('./review-ask-drafter').__private.checkRecentFriction(customer);
  return friction ? 'Not sent. The office is handling a message from this customer first.' : null;
}

async function stopReason(req, target, contact) {
  const { customer } = target;
  if (customer.has_left_google_review) return 'Not sent. This customer already left a review.';
  if (!contact.phone) return 'Not sent. There is no mobile number on file.';
  const consent = await require('./review-request').reviewSmsAllowedNow(customer.id);
  if (!consent.allowed) {
    return consent.reason === 'prefs_unavailable'
      ? 'The texting choices for this customer did not load. Try again in a moment.'
      : 'Not sent. This customer has turned off review texts.';
  }
  if (isTechnicianRequest(req)) {
    const stop = await technicianStop(req, target);
    if (stop) return stop;
  }
  return require('./messaging/send-window').isWithinSendWindowET()
    ? null : 'Texts go out from 8 AM to 8 PM. Show the code instead.';
}

async function loadDraft(req, ids) {
  const target = await resolveTarget(req, ids);
  const context = await visitContext(target.visit);
  const contact = await require('./recipient-optin').resolveServiceContactSmsRecipient(target.customer);
  const firstName = String(contact.name || target.customer.first_name || '').trim().split(/\s+/)[0] || '';
  return { ...target, ...context, contact, firstName, stop: await stopReason(req, target, contact) };
}

const lastFour = (phone) => String(phone || '').replace(/\D/g, '').slice(-4);
// Stands for the full number the sender was shown. The screen gets four digits; Send must bring this key back.
const numberKey = ({ customer, contact }) => (process.env.JWT_SECRET && contact.phone
  ? crypto.createHmac('sha256', process.env.JWT_SECRET).update(`staff-review-text:${customer.id}:${contact.phone}`).digest('base64url') : null);
// The street name alone. Any other number or a lone letter left in it may be a unit: then no street is shown.
const streetName = (line) => require('../utils/address-normalizer').splitStreetLineUnit(line || '').street
  .match(/^\d+[a-z]?(?:-\d+)?(?: \d\/\d)? ((?:\d+(?:st|nd|rd|th) )?[a-z][a-z .'-]*)(?<! [a-df-mo-rt-vx-z])$/i)?.[1] || null;
const shortName = (row) => `${row.first_name || ''} ${String(row.last_name || '').trim().slice(0, 1)}`.trim()
  + (String(row.last_name || '').trim() ? '.' : '');

/** Names that match, with the visit the text would be about. No phone, email, notes or house number. */
async function searchCustomers(req, { q }) {
  const words = String(q || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (words.length < 2) return { customers: [] };
  const rows = await db('customers').whereNull('deleted_at')
    .whereRaw("concat_ws(' ', first_name, last_name) ILIKE ?", [`%${words.replace(/[\\%_]/g, '\\$&')}%`])
    .modify((query) => {
      if (isTechnicianRequest(req)) query.whereIn('id', pastVisits(req).whereNotNull('scheduled_services.customer_id').select('scheduled_services.customer_id'));
    })
    .orderBy('first_name').orderBy('last_name').orderBy('id').limit(20)
    .select('id', 'first_name', 'last_name', 'address_line1', 'city', 'has_left_google_review');
  const visits = rows.length
    ? await byNewest(pastVisits(req).whereIn('scheduled_services.customer_id', rows.map((row) => row.id))).select(visitColumns) : [];
  const newest = new Map();
  for (const visit of visits) if (!newest.has(visit.customer_id)) newest.set(visit.customer_id, visit);
  return {
    customers: rows.map((row) => {
      const visit = newest.get(row.id) || null;
      return {
        ...(isTechnicianRequest(req) ? {} : { customerId: row.id }),
        visitId: visit?.id || null,
        name: shortName(row),
        street: streetName(row.address_line1),
        city: row.city || null,
        visitedOn: visit ? dateOnly(visit.scheduled_date) : null,
        alreadyReviewed: row.has_left_google_review === true,
      };
    }).sort((a, b) => String(b.visitedOn || '').localeCompare(String(a.visitedOn || ''))),
  };
}

/** What the compose screen shows before anything is sent. */
async function prepare(req, ids) {
  const draft = await loadDraft(req, ids);
  const seen = await lastAskAt(draft.customer.id);
  return {
    name: shortName(draft.customer),
    lastFour: lastFour(draft.contact.phone) || null,
    numberKey: numberKey(draft),
    greeting: require('./post-visit-followup').buildGreeting(draft),
    middle: DEFAULT_MIDDLE,
    closing: CLOSING,
    aiAvailable: require('../config/feature-gates').visitFollowupAiRewriteLive(),
    lastAskedAt: seen ? seen.toISOString() : null,
    lastAsked: seen ? askedOn(seen) : null,
    cannotSend: draft.stop,
  };
}

const OUTCOME_MESSAGES = {
  already_reviewed: 'Not sent. This customer already left a review.',
  no_contact: 'Not sent. There is no mobile number on file.',
  at_cap: 'Not sent. This customer already got 3 review texts in the last 6 months.',
  already_queued: 'Not sent. A review text is already waiting and goes out by itself.',
  in_flight: 'A review text to this customer is being sent right now.',
  concurrent: 'A review text to this customer is being sent right now.',
};

async function refuseOutcome(result, customerId) {
  if (result.uncertain || result.code === 'SMS_DELIVERY_UNCERTAIN' || result.reason === 'provider_uncertain') {
    throw cannotSend('The phone company did not confirm this text. It may have gone out, so do not send it again.');
  }
  if (result.reason === 'approved_phone_drift') throw numberChanged();
  if (result.outcome === 'newer_ask') {
    throw cannotSend(`A review text went out ${askedOn(await lastAskAt(customerId))}. Close this and open it again to send another.`);
  }
  if (result.outcome === 'cooldown') throw cannotSend(`Not sent. A review text already went out ${askedOn(await lastAskAt(customerId))}.`);
  if (OUTCOME_MESSAGES[result.outcome]) throw cannotSend(OUTCOME_MESSAGES[result.outcome]);
  throw new ReviewTextRefusal(result.outcome === 'blocked' ? 409 : 502, 'The text was not sent. Show the code instead.');
}

// A staff text goes now or not at all: this send's own row, if left waiting, is closed, so nothing goes later by itself,
// on a changed number or after the switch is turned off. Never another person's row: theirs may be going out right now.
const closeWaiting = async (requestId) => requestId && db('review_requests')
  .where({ id: requestId, status: 'pending' }).whereNull('sms_sent_at')
  .update({ status: 'suppressed', scheduled_for: null });

async function recordSend(req, draft, requestId) {
  await require('./audit-log').recordAuditEvent({
    actor_type: isTechnicianRequest(req) ? 'technician' : 'admin', actor_id: req.technicianId || null,
    action: 'staff_review_text.sent', resource_type: 'customer', resource_id: draft.customer.id,
    metadata: { review_request_id: requestId, visit_id: draft.visit?.id || null, credited_technician_id: draft.technicianId },
  }).catch(() => {});
}

// The whole text around a sentence that passes the wording rules (no phone numbers, codes, links or prices).
function checkedText(middle, draft) {
  const check = require('./post-visit-followup').composerCopyViolations(middle,
    { kind: 'review_ask', firstName: draft.firstName, techName: draft.techName || '', closing: CLOSING });
  if (!check.ok) throw new ReviewTextRefusal(422, check.errors[0]);
  return check.renderedTemplate;
}

async function send(req, body) {
  const draft = await loadDraft(req, body);
  if (draft.stop) throw cannotSend(draft.stop);
  if (!body.numberKey || body.numberKey !== numberKey(draft)) throw numberChanged();
  const text = checkedText(body.middle, draft);
  const office = !isTechnicianRequest(req);
  const result = await require('./review-request').sendGatedAsk({
    customerId: draft.customer.id,
    body: text,
    serviceType: draft.visit?.service_type || null,
    serviceDate: draft.visit ? dateOnly(draft.visit.scheduled_date) : null,
    techName: draft.techName,
    technicianId: draft.technicianId,
    serviceRecordId: draft.serviceRecordId,
    scheduledServiceId: draft.visit?.id || null,
    triggeredBy: 'staff_review_text',
    skipLegacyFollowup: true, // one text; the Day-3 reminder is not part of what the sender agreed to
    strictChannel: true, staffComposer: office, allowActiveSequence: true, manageRetryVia: 'none',
    approvedPhone: draft.contact.phone,
    shownAskAt: body.lastAskedAt || null, // a second tap after a slow answer stops here
  });
  if (result.outcome !== 'sent') {
    await closeWaiting(result.requestId);
    await refuseOutcome(result, draft.customer.id);
  }
  await recordSend(req, draft, result.requestId);
  return { sent: true };
}

/** Wording ideas for the middle sentence. Only first names and the service type go to the model. */
async function aiOptions(req, body) {
  if (!require('../config/feature-gates').visitFollowupAiRewriteLive()) throw new ReviewTextRefusal(404, 'Write with AI is off.');
  const draft = await loadDraft(req, body);
  if (draft.stop) throw cannotSend(draft.stop);
  checkedText(body.cue, draft); // refused here, so it never reaches the model
  const { etCalendarDaysBetween } = require('./review-ask-drafter').__private;
  const delayDays = draft.visit ? Math.max(0, etCalendarDaysBetween(dateOnly(draft.visit.scheduled_date), new Date()) || 0) : 1;
  return require('./review-wrapup-ai').generateReviewMiddleOptions({
    cue: body.cue, firstName: draft.firstName, techName: draft.techName || '', serviceName: draft.visit?.service_type || '', closing: CLOSING, delayDays,
  });
}

module.exports = { ReviewTextRefusal, REVIEW_TEXT_WINDOW_DAYS, searchCustomers, prepare, send, aiOptions };
