/**
 * Admin alert relevance — an unread admin bell clears itself when the visit,
 * series move or lead it is about has moved on (owner ruling 2026-09-28: "we
 * don't want garbage"; live with the ADMIN_ALERT_RELEVANCE kill switch, rule
 * 14: auto-applied, audit-trailed, no bell).
 *
 * Why this is a sweep and not another hook (AGENTS.md "extend the existing
 * mechanism"): the retire helpers that exist today — supersedeMissedCallAdmin,
 * markInboundSmsReadAdmin, first-application-sibling-split's clearStandingAlerts
 * — are per-class event hooks: each fires from the one code path its author
 * knew moves that subject on. Subjects move on through paths no hook sees (a
 * visit closed by a direct database edit, a lead quoted from another surface),
 * and every new alert class would need its own hook. This module judges the
 * LIVE record instead. It does not replace those hooks (their classes are
 * untouched); it only adds the classes below, judged by ONE periodic sweep,
 * runAdminAlertRelevanceSweep (scheduler.js, every 2 minutes):
 *   - It retires unread rows whose subject has moved on. Unread rows never
 *     age out of it (a refreshed bell keeps its first created_at). Each
 *     retirement is judged on a fresh read right before it is written, lands
 *     only on the version judged, and is judged once more after it; a change
 *     that landed in between, or a check after the write that could not
 *     finish, puts the bell back.
 *   - A retirement holds only while its rule does: each run first judges
 *     again what it retired in the last REARM_DAYS and puts back any row
 *     whose subject is relevant again (a booking cancelled, a visit
 *     reopened), since the emitters in the table never raise it again.
 *   - No row locks, ever: the sweep is advisory and must never block or fail
 *     a money path (invoice settlement takes the visit FOR UPDATE NOWAIT).
 * A bell is always rung as its emitter wrote it; the sweep clears it within
 * minutes once its subject has moved on.
 *
 * "Moved on" is judged from what the bell itself is about, never from the
 * customer's account: a stale visit by the bell's own predicate, a series-move
 * card by each item it flagged, and a new lead only by what happened AFTER the
 * bell was raised — the lead's current state can predate it (a website
 * submission attached to a lead already quoted or worked), so a status or an
 * earlier estimate is never read as the new bell handled.
 *
 * A retire is DONE (done_by 'relevance', the reason in words as the resolution,
 * `metadata.retired = {by, reason, at}`): the subject moved on, so the row
 * leaves the bell whether or not someone had already read it (read is not
 * done; a person's own read_at is kept, an unread row is read at the same
 * instant). A put-back clears the done fields and the stamp, and un-reads the
 * row only when the read was this module's own.
 *
 * The table holds only classes whose emitter never re-raises the same alert
 * on a stable dedupe key: a new lead (one intake event per submission), a
 * series-move card (written once per move), a stale-visit bell (its emitter
 * is gone). An alert
 * whose emitter re-raises a stable key — the first-application split, the
 * schedule watchdog's price / prepay / plan reviews, the estimate hot view —
 * is its emitter's to clear, with the emitter's own recurrence rules: a
 * retire from outside would either keep the key (and swallow the bell when
 * the subject comes back) or free it (and fight the emitter's dedupe). The
 * repeat-form alert (owner 2026-10-24) re-raises a stable key but dedupes on
 * open rows only, so freeing it is the intent: a retirement once the lead was
 * contacted ends the episode, and the next form rings a fresh row.
 *
 * Customer-initiated contact bells close once a person answers (owner
 * 2026-10-24: "most of these should close automatically ... text sent, agent
 * confirms resolved, appt booked, rescheduled"; this replaces the earlier
 * line that kept them out of the sweep). A text (inbound_sms) closes when the
 * Messages "needs a reply" reader no longer counts its conversation; a voicemail
 * callback request, an email and a new lead close when a person
 * called back and spoke, a person's text reached the customer, a visit was
 * booked or a quote was handed off, each judged only by what came AFTER the
 * event the bell is about. Every such fact is a shared witness read in
 * admin-alert-contact-witnesses.js, and read_at is never evidence. These
 * classes close like any other class. Review bells and
 * money-owed/failed/refund alerts are still never in the table: a class is
 * only in it if its category (plus dedupeKey prefix or trigger) is listed
 * below. A missed call (customer_missed_call) is NOT in the table: its one owner
 * is missed-call-bell.js (retireCalledBackMissedCalls, every 2 minutes), which
 * judges the same contact facts. A new text from a known
 * sender rewrites the sender's one thread bell and rings it again (the refresh clears done and the retired stamp). Two other customer-contact bells are in it by owner
 * ruling (2026-10-03), each closed only by the record that answers it: the
 * promise-chaser bell once the promise it chases is closed (since 2026-12-27 also once a person reached that caller
 * or the customer's visit moved, chasedCallerReached), and a portal chat
 * hand-off about adding a service once an estimate is handed off to that
 * customer (a person's contact also closes it, below). A self-booked re-service bell (owner 2026-10-05) closes once its
 * booked visit is completed, cancelled or gone. A phone-booking rain notice
 * (owner 2026-10-08) closes once its visit is closed, gone, moved off the
 * date or start it was booked for, or past its date. A call last-name
 * suggestion (owner 2026-10-08) closes once its customer has a last name or is
 * gone. A bounced-email alert (owner 2026-11-03, doneWhen
 * `bounced_email_replaced`) closes once its owner's record holds a different
 * valid address in the field that bounced and no email field on it is the
 * bounced address; its owner gone keeps it, and its fallback bell (a stable
 * dedupeKey) is a person's to close. Every other missed-call bell stays a
 * person's to close, and so does a
 * portal chat topic that no person has answered (owner 2026-10-31: "A chat item
 * closes itself when someone texts, calls or emails that customer after the
 * request"; below). A promise-chaser retirement is final (`rearm: false`),
 * like the close its own emitter writes inside its 30-minute window: a
 * promise reopened later is the promise list's and the SLA pager's to
 * surface, and a later callback rings its own bell.
 *
 * A text-note bell (owner 2026-11-02; the SMS reader's "check <name>'s text note", doneWhen
 * `text_note_checked`) also closes, once BOTH hold after the bell: a person
 * answered that customer (a text that reached them, a call a person made or took, a person's email: the
 * customer kind's witnesses) and a visit for that customer was completed (visitsCompletedAfterBell, by customer
 * id, any Eastern day).
 *
 * A complaint-call bell (`call_complaint`; a known customer's call got the final label complaint_escalated, dedupeKey
 * `call-complaint:<call id>`) closes once a person reached that customer after
 * the bell: a call back, an answered call, a text or an email (personContactReason). A booked visit or a sent estimate
 * alone never closes it.
 *
 * More rules, each judged by what came after the bell:
 *   - A voicemail callback request also closes once the voicemail's customer has
 *     a visit that completed after the call on the same Eastern day, when no
 *     person's contact did (voice items only).
 *   - The Leads bells whose emitters promise `doneWhen: 'lead_contacted'` (call or
 *     reply to a lead) close once a person's text or call reached the lead, a visit
 *     was booked for the lead's customer, or an estimate was handed off, each after
 *     the bell.
 *   - A staff action (a visit a person booked in the admin, a payment a person
 *     recorded, for the text's customer within 24 hours) answers a text.
 *   - Portal chat answered (owner 2026-10-31): a portal chat hand-off bell (dedupeKey
 *     `portal-chat-escalation:`, `doneWhen: 'customer_answered'`, a customer id) closes once a
 *     person called back, answered the customer's call, texted or emailed that customer after the
 *     bell's latest event (bellEventAt: a re-rung bell's `rungAt`). The add-a-service chat keeps its
 *     estimate rule, and also closes on this contact. The confirmed-email-change bell
 *     (`portal-chat-email-change:`) is never judged: its answer is the account change.
 *   - Two more portal classes (owner 2026-11-01). A portal request
 *     bell (category `service`, `doneWhen: 'request_answered'`, a request id and a customer id) closes on the
 *     same person contact after the bell as the chat hand-off. An add-service request bell (trigger
 *     `bundle_quote_requested` carrying its request id at the top of its metadata) closes once an estimate was
 *     handed to that customer after the bell. Whenever the sweep closes one of them it also resolves that
 *     request row quietly (portal-inbox.js resolveRequestQuietly: no customer email). A cancellation bell (`cancellation_reviewed`) is never judged.
 *   - Unfinished bookings (owner 2026-11-02): the unfinished-booking bell
 *     (portal-unfinished-bookings.js, the card step of an estimate our office sent: dedupeKey
 *     `portal-unfinished-checkout:<estimate id>`, `doneWhen: 'customer_answered'`) closes once a person
 *     contacted the customer after the drop-off (the portal request class's contact rule; an estimate with no
 *     customer on file is matched by the phone in the bell), or the estimate was accepted, declined or
 *     archived, or a visit was booked for the customer after the drop-off. Sends nothing to a customer.
 *
 * The estimator's call bells (owner 2026-11-09; estimator-engine notify: "Quote promised on call", "AI estimate draft
 * needs review", the commercial scaffold; category `lead`, `estimator_engine`, a `callSid`) close once a quote reached
 * the call's customer or lead (handedOffWithin, never sent_at), or a live top-level visit was booked for them, after
 * the CALL STARTED (callStartedAtSql over the call's call_log row, not the bell's created_at: a quote can go out between
 * the call and the bell). The lead is the bell's own and the one the call is stamped with or that carries the call's
 * sid (`call_log.metadata` `lead_id` / `relay_lead_id`; `leads.twilio_call_sid`), since an estimator bell carries no leadId. No call row, or a call with no customer and
 * no lead, leaves the bell open. A text-origin bell
 * (`smsThreadKey`, no callSid) is not in the class. No gate: it is an internal alert change, and the sweep's own kill
 * switch covers it.
 */

const db = require('../models/db');
const logger = require('./logger');
const { loadOpenTextPromises, textsWithOwnAlert, waitsOnPromise, loadCallsSettled } = require('./admin-alert-open-promises');
const { contactSinceReopen } = require('./bell-inbox');
const { adminAlertRelevanceLive } = require('../config/feature-gates');
const { etDateString } = require('../utils/datetime-et');
const { VISIT_NEVER_RAN_STATUSES } = require('./invoice-helpers');
const { CALL_REQUEST_BELL_SQL, isCallRequestBell } = require('./admin-alert-retention');
const smsConsent = require('./admin-alert-sms-consent-relevance');
// The dedupeKey prefix call-last-name-lookup.js gives its suggestion (its
// SUGGESTION_KEY_PREFIX). Repeated here, not imported: that module pulls in
// the county parcel lookup, and this one loads in the scheduler, the triggers
// and Needs Me. A test pins the two together.
const SUGGESTION_KEY_PREFIX = 'call-last-name-suggestion:';
// The dedupeKey prefix of the repeat-form alert (lead-webhook.js
// ringRepeatFormAlert). Repeated, not imported (a route module); a test pins
// the two together.
const REPEAT_FORM_PREFIX = 'lead-repeat-form:';
const CUSTOMER_QUOTE_FORM_PREFIX = 'customer-quote-form:';
// The dedupeKey prefix of a known sender's shared thread bell
// (sms-reply-alert-delivery.js threadBellKey). Repeated, not imported (it pulls
// in the webhook's delivery code); a test pins the two together.
const SMS_THREAD_PREFIX = 'sms-thread:';

// The dedupeKey prefix of the unfinished-booking bells (portal-unfinished-bookings.js KEY_PREFIX). Repeated, not
// imported: that module reads the database at load. A test pins the two together.
const UNFINISHED_BOOKING_PREFIX = 'portal-unfinished-';
// The bounced-email alert's doneWhen (email-bounce-rescue.js BOUNCE_ALERT_DONE_WHEN) and the
// customer email fields a bounce can come from (its CUSTOMER_EMAIL_FIELDS; billing_email is on
// notification_prefs). Repeated, not imported: that module pulls in the transcript rescue. A test
// pins them together.
const BOUNCE_DONE_WHEN = 'bounced_email_replaced';
// The dedupeKey prefix of a technician's held estimate (tech-estimate-office-bell.js KEY_PREFIX). Repeated, not imported:
// that module pulls in the pricing stack. A test pins the two together.
const TECH_ESTIMATE_PREFIX = 'tech-estimate-office-first:';
const BOUNCE_CUSTOMER_FIELDS = ['email', 'service_contact_email', 'service_contact2_email', 'service_contact3_email'];

const RETIRED_BY = 'alert-relevance';
const PAGE_SIZE = 200;
const MAX_PAGES = 50;
// How long a retirement stays open to being put back: after this, final.
const REARM_DAYS = 14;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// A visit that has finished or will never run: no longer worth a bell that
// asks someone to complete, price or review it. 'rescheduled' stays open (a
// pending reschedule request parks the same row).
const CLOSED_VISIT_STATUSES = new Set([...VISIT_NEVER_RAN_STATUSES, 'completed']);
// The statuses the stale in-progress bell was raised for (the removed
// schedule-integrity-watchdog class's STALE_STATUSES).
const STALE_IN_PROGRESS_STATUSES = new Set(['on_site', 'en_route']);

// notification-service's done helpers, read lazily like candidateQuery's.
const doneState = () => require('./notification-service')._private;
// A log line never carries err.message: knex puts the SQL and its bindings there, and the witness
// queries bind customer phone numbers and email addresses (AGENTS.md: no PII in logs).
const errSummary = (err) => require('./notification-service').safeErrorSummary(err);

const uuidOrNull = (v) => (typeof v === 'string' && UUID_RE.test(v.trim()) ? v.trim().toLowerCase() : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const first = (...vals) => vals.find((v) => v != null && v !== '');

function parseMeta(metadata) {
  if (metadata && typeof metadata === 'object') return metadata;
  if (typeof metadata !== 'string') return {};
  try { const m = JSON.parse(metadata); return m && typeof m === 'object' ? m : {}; } catch { return {}; }
}

function linkParams(link) {
  try { return new URL(String(link || ''), 'http://relevance.local').searchParams; } catch { return new URLSearchParams(); }
}

// Every record an alert points at, from its metadata and deep link. Bad ids
// parse to null/dropped — never a throw.
function refsFromRow(row) {
  const meta = parseMeta(row.metadata);
  const payload = parseMeta(meta.payload);
  const params = linkParams(row.link);
  // The alert's own visit first, then every other visit it names: a series
  // move's windowless conflicts and preserved occurrences (each { id, date }).
  const pageVisitId = require('./admin-alert-schedule-relevance').isReschedulePageBell(meta) ? meta.subject.id : null;
  const visitIds = [first(meta.scheduledServiceId, meta.scheduled_service_id, pageVisitId, params.get('appointment')),
    ...arr(meta.conflicts).map((c) => c?.id), ...arr(meta.preservedOccurrences).map((c) => c?.id)]
    .map(uuidOrNull).filter(Boolean);
  return {
    meta,
    visitId: visitIds[0] || null,
    visitIds: [...new Set(visitIds)],
    estimateId: uuidOrNull(first(meta.estimateId, meta.estimate_id, payload.estimateId, params.get('estimateId'))),
    leadId: uuidOrNull(first(
      payload.leadId,
      meta.leadId,
      meta.subject?.type === 'lead' ? meta.subject.id : null,
      params.get('lead'),
      params.get('leadId'),
    )),
    clarifyDraftId: String(meta.dedupeKey || '').startsWith(ESTIMATE_CLARIFY_PREFIX)
      ? uuidOrNull(meta.draftId) : null,
    promiseIds: arr(meta.promise_ids).map(uuidOrNull).filter(Boolean),
    // The one promise a promise-chaser bell is about (promise-chaser-bell.js).
    owedPromiseId: meta.triggerKey === 'promise_chaser' ? uuidOrNull(payload.commitmentId) : null,
    // The customer a last-name suggestion is about (call-last-name-lookup.js):
    // only that class names one, so no other bell loads a customer.
    nameCustomerId: String(meta.dedupeKey || '').startsWith(SUGGESTION_KEY_PREFIX)
      ? uuidOrNull(first(meta.customerId, params.get('customerId'))) : null,
  };
}

// A non-empty id as text (customer ids are stored as text here; bad values
// drop, never throw).
function idTextOrNull(value) {
  const text = value == null ? '' : String(value).trim();
  return text && text.length <= 64 ? text : null;
}

// Which live records this row is about, resolved against loaded maps (an id
// the maps do not hold resolves to undefined = the record is gone).
function resolveRefs(row, data) {
  const refs = refsFromRow(row);
  const visit = refs.visitId ? data.visits.get(refs.visitId) : undefined;
  const lead = refs.leadId ? data.leads.get(refs.leadId) : undefined;
  const estimateId = refs.estimateId || (lead?.estimate_id ? String(lead.estimate_id) : null);
  const estimate = estimateId ? data.estimates.get(estimateId) : undefined;
  const customer = refs.nameCustomerId ? data.customers.get(refs.nameCustomerId) : undefined;
  const clarifyDraft = refs.clarifyDraftId ? data.clarifyDrafts.get(refs.clarifyDraftId) : undefined;
  const leadClosedStatuses = refs.leadId ? data.leadClosedStatuses.get(refs.leadId) : undefined;
  const relayCustomer = relayCustomerSubjectId(refs.meta, classify(row));
  const resolvedLeadCustomer = relayCustomer || (lead?.customer_id ? String(lead.customer_id) : null);
  return { refs, visit, lead, estimate, customer, clarifyDraft, leadClosedStatuses, relayCustomer, resolvedLeadCustomer };
}

const emptyData = () => ({ visits: new Map(), leads: new Map(), leadClosedStatuses: new Map(), clarifyDrafts: new Map(), clarifyDraftsLoaded: false, estimates: new Map(), leadVisits: new Map(), leadQuotes: new Map(), leadPhoneQuotes: new Map(), quoteHandedOff: new Set(), heldWebDraft: new Set(), heldWebDraftReplaced: new Set(), bookingMovedOn: new Map(), callQuoteMovedOn: new Map(), callQuoteSubjects: new Map(), callQuoteFailed: false, calls: new Map(), openPromises: new Map(), smsQuoteMovedOn: new Map(), smsQuoteFailed: false, promises: new Map(), consents: new Map(), customers: new Map(), contacts: new Map(), contact: new Map(), noteVisits: new Map(), bounceRecords: new Map(), contactFailed: false, acceptedVisitBooked: { loaded: false, byId: new Map(), unscheduledIds: new Set() }, overlapVisits: new Map(), overlapLoaded: false, customerLeft: new Set() });

function canonicalPhoneKey(raw) {
  const { phoneMatchDigits, phoneIdentityKey } = require('../utils/phone');
  const phone = typeof raw === 'string' ? raw : '';
  if (!phoneMatchDigits(phone).length || require('./external-phone').isSentinelPhone(phone)) return null;
  return phoneIdentityKey(phone) || null;
}
const byId = (rows) => new Map(rows.map((r) => [String(r.id), r]));

// The latest valid time per customer across rows (a bad time is skipped).
function keepLatestPerCustomer(map, rows, timeKey) {
  for (const row of rows) {
    const key = String(row.customer_id);
    const at = new Date(row[timeKey]);
    if (!Number.isNaN(at.getTime()) && !(map.get(key) >= at)) map.set(key, at);
  }
}

// The customer a repeat-form alert is about (its own metadata), else null.
function repeatFormCustomerId(meta) {
  return String(meta.dedupeKey || '').startsWith(REPEAT_FORM_PREFIX) ? idTextOrNull(meta.customerId) : null;
}

// A booking someone made that is still to run or ran: never a child the
// system generated on its own (the nightly series top-up, a booking's seeded
// follow-ups — those land on an existing customer's plan whether or not anyone
// worked the lead), and never one that did not run (cancelled, no-show,
// skipped). The newest such booking's creation time per customer.
// The live-booking predicate: not one that did not run, and never a child the
// system generated on its own. Exported for missed-call-bell.js's SQL form.
function whereLiveBooking(q) {
  return q.where((w) => w.whereNull('status').orWhereNotIn('status', VISIT_NEVER_RAN_STATUSES))
    .whereNull('recurring_parent_id').whereNull('parent_service_id');
}

async function bookedVisitsByCustomer(conn, customerIds) {
  if (!customerIds.length) return new Map();
  const booked = await whereLiveBooking(conn('scheduled_services').whereIn('customer_id', customerIds))
    .groupBy('customer_id').select('customer_id').max('created_at as latest_created_at');
  return new Map(booked.map((r) => [String(r.customer_id), r.latest_created_at]));
}

// When a bell last became news. A refresh that changes content and rings (notifyAdmin's
// refreshOnDedupe, the default for ringOnRefresh) stamps `metadata.rungAt` and clears the done
// fields, but keeps `created_at` unless the emitter also asked for `bumpOnRefresh`; a quiet refresh
// stamps nothing. So the evidence boundary of a bell that can refresh is the later of the two, or
// contact that predates the new request would settle it (Codex on #6961). Null when neither parses.
function bellEventAt(row) {
  const meta = parseMeta(row.metadata);
  const times = [askedAtOf(row, meta), meta.rungAt].map((v) => (v ? new Date(v) : null))
    .filter((d) => d && !Number.isNaN(d.getTime()));
  return times.length ? new Date(Math.max(...times.map((d) => d.getTime()))) : null;
}

// When the customer asked, for a portal item bell: metadata.askedAt when present, else created_at. The
// owed-estimate re-ring (portal-late-rering.js) bumps created_at to move the row to the top and stamps askedAt first, so
// a person's reply that landed between the ask and the re-ring still counts as an answer.
function askedAtOf(row, meta = parseMeta(row.metadata)) {
  const stamped = meta.askedAt ? new Date(meta.askedAt) : null;
  return stamped && !Number.isNaN(stamped.getTime()) ? stamped : row.created_at;
}

const TEXT_NOTE_CLASS = 'text_note_checked';
const BELL_EVENT_CLASSES = new Set(['lead_contacted', 'lead_repeat_form', 'portal_chat_add_service', 'portal_chat_answered', 'portal_request_answered', 'customer_quote_form', 'attention_contacted']);
// (portal_add_service_request has no contact witness; its estimate boundary is bellEventAt, in loadQuoteHandoffs.)

// The classes that judge a text from a sender with no customer on file, and what each names (needs the text's sid).
// The tracking-line row (new_lead) names the text it shows. Any other class gets nothing, so such a text is not judged.
const UNKNOWN_SENDER_REFS = {
  tracking_text: (sid) => sid && { sid, customerId: null },
};

function smsContactRefs(refs, payload, params, cls) {
  const key = String(refs.meta.dedupeKey || '');
  const customerId = key.startsWith(SMS_THREAD_PREFIX) ? uuidOrNull(key.slice(SMS_THREAD_PREFIX.length)) : uuidOrNull(first(payload.threadId, params.get('thread')));
  const displayedSid = first(params.get('message'), payload.twilioSid);
  const sid = first(payload.latestInboundSid, displayedSid);
  // An unknown sender's sms_reply bell (no customer on file) is not judged. A tracking-line text row (new_lead, the
  // tracking_text class) names the text it shows, so that text anchors it and its sender's number is the
  // subject (the witnesses resolve the number from the text).
  // A text from a sender with no customer on file: only the classes that name one judge it (UNKNOWN_SENDER_REFS).
  if (!customerId) return UNKNOWN_SENDER_REFS[cls.key]?.(sid);
  return { sid, ...(displayedSid && displayedSid !== sid ? { extraSids: [displayedSid] } : {}), customerId };
}

function leadContactRefs(refs, data, cls) {
  const lead = refs.leadId ? data.leads.get(refs.leadId) : null;
  if (lead) return { customerId: uuidOrNull(lead.customer_id), phone: lead.phone, email: lead.email };
  const customerId = relayCustomerSubjectId(refs.meta, cls);
  return customerId ? { customerId, phone: null } : null;
}

// What a customer-contact bell is about, for the witnesses: the text, call or
// email it names, or the lead's own phone. Nothing here reads the customer's
// account at large.
function contactRefs(kind, row, data, cls) {
  const refs = refsFromRow(row);
  const payload = parseMeta(refs.meta.payload);
  const params = linkParams(row.link);
  if (kind === 'sms') return smsContactRefs(refs, payload, params, cls);
  if (kind === 'voice') {
    // holdCallLogId: a hold voicemail bell's call (metadata.callLogId), read for the Voicemail tab's stamps only.
    return { callLogId: uuidOrNull(payload.callLogId), customerId: uuidOrNull(payload.customerId), phone: payload.phone, holdCallLogId: uuidOrNull(refs.meta.callLogId) };
  }
  if (kind === 'email') {
    return {
      emailId: uuidOrNull(first(payload.emailId, refs.meta.email_id)),
      customerId: uuidOrNull(first(payload.customerId, refs.meta.customerId)),
    };
  }
  // A portal chat hand-off is about its customer alone (metadata.customerId); one without is not judged.
  if (kind === 'customer') {
    if (cls?.key === 'promise_chaser') {
      // Who called back: the trigger's own payload (promise-chaser-bell.js).
      return { customerId: uuidOrNull(payload.customerId), phone: payload.phone, visitMoves: true };
    }
    const customerId = uuidOrNull(refs.meta.customerId);
    if (customerId) return { customerId };
    // An unfinished-booking bell or an estimate bell (attention-bell-kinds.js) for someone with no customer on file:
    // matched by the phone the bell carries.
    const byPhone = cls?.key === 'attention_contacted' || String(refs.meta.dedupeKey || '').startsWith(UNFINISHED_BOOKING_PREFIX);
    const phone = byPhone ? String(refs.meta.contactPhone || '').trim() : '';
    return phone ? { customerId: null, phone } : null;
  }
  return leadContactRefs(refs, data, cls);
}

// Load the witnesses for the customer-contact rows of this batch. A load that fails is no verdict, never
// a guess: rows stay unjudged and the re-arm pass leaves them as they are.
async function loadContact(rows, data, conn) {
  const items = [];
  for (const row of rows) {
    const cls = classify(row);
    if (!cls) continue;
    const refs = cls.contact ? contactRefs(cls.contact, row, data, cls) : null;
    if (!refs) continue;
    // A lead_contacted or portal chat bell can be refreshed and rung again: its boundary is its latest event. An
    // unfinished-booking bell's is the drop-off (bookingBoundaryAt).
    const bellAt = BELL_EVENT_CLASSES.has(cls.key) ? bellEventAt(row)
      : (cls.key === 'portal_unfinished_booking' ? bookingBoundaryAt(row) : (row.created_at ? new Date(row.created_at) : null));
    items.push({ id: row.id, kind: cls.contact, bellAt: bellAt && !Number.isNaN(bellAt.getTime()) ? bellAt : null, keptAt: parseMeta(row.metadata).keptOpenAt, refs });
  }
  if (!items.length) return;
  try {
    const { loadContactBundles } = require('./admin-alert-contact-witnesses');
    data.contact = await loadContactBundles(items, {
      conn,
      bookedVisits: (ids) => bookedVisitsByCustomer(conn, ids),
    });
    const waiting = items.map((item) => ({ item, found: data.contact.get(String(item.id)) })).filter(({ found }) => found?.customerId && found.anchor)
      .map(({ item, found }) => ({ id: item.id, customerId: String(found.customerId), anchor: found.anchor, thread: item.kind === 'sms' }));
    data.openPromises = await loadOpenTextPromises(conn, waiting);
    const texts = items.filter(({ kind, refs }) => kind === 'sms' && refs.sid && refs.customerId && !refs.extraSids);
    const repeated = await textsWithOwnAlert(conn, texts.map(({ id, refs }) => ({ id, sid: refs.sid, customerId: refs.customerId })));
    for (const id of repeated) if (data.contact.has(id)) data.contact.get(id).ownAlert = true;
  } catch (err) {
    data.contactFailed = true;
    // Contact without the promises behind it is half an answer: judge nothing.
    data.contact = new Map();
    logger.warn(`[alert-relevance] customer-contact witnesses failed to load: ${errSummary(err)}`);
  }
}

// Each text-note bell (the SMS reader's "check <name>'s text note"): did a visit for its customer complete
// after the bell? The shared visit witness (admin-alert-contact-witnesses.js visitsCompletedAfterBell), by
// customer id only. A load that fails is no verdict.
async function loadNoteVisits(rows, data, conn) {
  const items = [];
  for (const row of rows) {
    if (classify(row)?.key !== TEXT_NOTE_CLASS) continue;
    const refs = contactRefs('customer', row, data);
    const bellAt = row.created_at ? new Date(row.created_at) : null;
    if (refs && bellAt && !Number.isNaN(bellAt.getTime())) items.push({ id: row.id, customerId: refs.customerId, bellAt });
  }
  if (!items.length) return;
  try {
    data.noteVisits = await require('./admin-alert-contact-witnesses').visitsCompletedAfterBell(conn, items);
  } catch (err) {
    data.contactFailed = true;
    logger.warn(`[alert-relevance] text-note visit witnesses failed to load: ${errSummary(err)}`);
  }
}

// Each add-a-service portal chat bell, add-service request bell and repeat-form
// alert: was an estimate handed off to its customer after the bell? The promise lane's own handoff witness
// (call-commitments.js handedOffWithin: a real delivery or the customer's acceptance after the boundary) and
// its estimate-ownership fence, never sent_at: a suppressed send stamps sent_at with nothing delivered, and
// an estimate accepted during its first send is delivered with sent_at still null. One small query per bell
// (these classes are a handful of rows).
async function loadQuoteHandoffs(rows, data, conn) {
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    const customerId = isAddServiceChat(meta) || isBundleRequestBell(meta) || isWdoPositiveFindingBell(meta)
      ? uuidOrNull(meta.customerId) : uuidOrNull(repeatFormCustomerId(meta));
    const bellAt = bellEventAt(row);
    if (!customerId || !bellAt) continue;
    if (await quoteAnswered(conn, { meta, customerId, bellAt })) data.quoteHandedOff.add(String(row.id));
  }
}

// Each unfinished-booking bell (the card step of an estimate our office sent): did it end
// after the drop-off? The estimate was accepted, declined or archived, or a live visit was booked for the bell's
// customer after the drop-off (the new-lead class's live-booking predicate). Person contact is the contact rule's,
// not read here. A bell with no customer is judged by the estimate alone. Loaded into data.bookingMovedOn (bell id
// -> the reason in plain words); a read that fails throws and the sweep skips the batch.
const isUnfinishedBookingBell = (meta) => String(meta.dedupeKey || '').startsWith(UNFINISHED_BOOKING_PREFIX);

// An unfinished-booking bell's evidence boundary is the drop-off itself (metadata.dropOffAt), the boundary the
// detection read used: a person's reply or a visit that lands between that read and the bell's insert must still
// close it. A bell with no readable dropOffAt falls back to its ask time.
function bookingBoundaryAt(row, meta = parseMeta(row.metadata)) {
  const dropOff = meta.dropOffAt ? new Date(meta.dropOffAt) : null;
  return dropOff && !Number.isNaN(dropOff.getTime()) ? dropOff : new Date(askedAtOf(row, meta));
}

async function loadUnfinishedBookings(rows, data, conn) {
  const bells = rows.map((row) => ({ row, meta: parseMeta(row.metadata) })).filter(({ meta }) => isUnfinishedBookingBell(meta));
  if (!bells.length) return;
  const pick = (key) => [...new Set(bells.map(({ meta }) => uuidOrNull(meta[key])).filter(Boolean))];
  const estimateIds = pick('checkoutEstimateId');
  const customerIds = pick('customerId');
  const estimates = estimateIds.length ? await conn('estimates').whereIn('id', estimateIds).select('id', 'accepted_at', 'status', 'archived_at') : [];
  // The estimate's end, in words: the same three states estimateCardQuery never raises a bell for.
  const estimateEnded = new Map(estimates.map((r) => [String(r.id), (r.accepted_at || r.status === 'accepted') ? 'Estimate was accepted'
    : (r.status === 'declined' ? 'Estimate was declined' : (r.archived_at ? 'Estimate was archived' : null))]).filter(([, reason]) => reason));
  const booked = await bookedVisitsByCustomer(conn, customerIds);
  for (const { row, meta } of bells) {
    const reason = unfinishedBookingReason(meta, bookingBoundaryAt(row, meta), { estimateEnded, booked });
    if (reason) data.bookingMovedOn.set(String(row.id), reason);
  }
}

// The first fact, in order, that the estimate ended or the customer booked another way.
function unfinishedBookingReason(meta, bellAt, { estimateEnded, booked }) {
  const ended = estimateEnded.get(String(uuidOrNull(meta.checkoutEstimateId)));
  if (ended) return ended;
  const customerId = uuidOrNull(meta.customerId);
  const visitAt = customerId && bellAt ? booked.get(customerId) : null;
  return visitAt && new Date(visitAt).getTime() > new Date(bellAt).getTime() ? 'A visit was booked' : null;
}

// The coarse service line (call-estimate-service-match.js, the shared estimate-side classifier) an add-service
// request asks for, by its normalized requested service. A request bell asks for ONE service, so only a delivered
// estimate that prices that line answers it: a pest estimate never closes a lawn ask (outside review 2026-11-02).
const REQUEST_LINE = { lawn_care: 'lawn', pest_control: 'pest', mosquito: 'mosquito', tree_shrub: 'tree_shrub', termite_bait: 'termite' };

// The shared `termite` line also covers trenching, Bora-Care, foam and WDO work, so a bait ask also needs bait
// monitoring itself: the estimator's bait flag, the engine's bait service, or a recurring line named for termite
// bait / monitoring / stations.
function termiteBaitPriced(estimate) {
  const data = require('./estimate-service-lines').parseEstimateData(estimate.estimate_data) || {};
  const services = data.engineInputs?.services || {};
  if (data.inputs?.svcTermiteBait === true || services.termite_bait || services.termiteBait) return true;
  const recurring = data.result?.recurring?.services || data.engineResult?.recurring?.services || [];
  return (Array.isArray(recurring) ? recurring : []).some((line) => {
    const words = [line?.service, line?.serviceKey, line?.service_key, line?.name, line?.label].filter((w) => typeof w === 'string').join(' ');
    return /termite/i.test(words) && /bait|monitor|station/i.test(words);
  });
}

// Does a delivered estimate price the request's service line? estimateServiceLines reads an estimate it cannot
// classify (no structured line, unknown text, a plan with one-time rows beside it) as no lines: here that never
// answers the ask (fail closed, the opposite default of the call promises, which keep their old close).
function estimatePricesRequest(estimate, serviceKey) {
  const { estimateServiceLines } = require('./call-estimate-service-match');
  if (!estimateServiceLines(estimate).includes(REQUEST_LINE[serviceKey])) return false;
  return serviceKey !== 'termite_bait' || termiteBaitPriced(estimate);
}

// Was the quote this bell asks for handed to its customer after `bellAt`? The witness is the promise lane's
// (handedOffWithin: a real delivery or the customer's acceptance, never sent_at) inside the estimate-ownership
// fence. An add-service REQUEST bell (bundle_quote_requested with its request id) also needs the estimate to price
// the request's own service, read from the request row; a request whose service no estimate line can name never
// closes this way (fail closed: a person marks it handled). The chat and repeat-form classes carry no service and
// keep the customer-level rule. Also read by the owed-estimate re-ring (portal-late-rering.js), so an estimate for another
// service is no answer there either.
async function quoteAnswered(conn, { meta, customerId, bellAt }) {
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  const handedOff = () => whereEstimateCustomerOwnership(handedOffWithin(conn('estimates'), bellAt), customerId);
  if (isWdoPositiveFindingBell(meta)) {
    const { deliveredTermiteTreatmentEstimate } = require('./wdo-positive-finding-alert');
    const estimates = await handedOff().select('estimates.id', 'estimates.estimate_data', 'estimates.pricing_authority');
    return estimates.some((estimate) => deliveredTermiteTreatmentEstimate(estimate, bellAt));
  }
  if (!isBundleRequestBell(meta)) return Boolean(await handedOff().first('estimates.id'));
  const request = await conn('service_requests').where({ id: meta.requestId, customer_id: customerId })
    .first('requested_service', conn.raw("pricing_revision->'mintedEstimate'->>'id' as minted_estimate_id"));
  const { normalizeRequestedServiceKey } = require('./estimate-add-service-request');
  const serviceKey = normalizeRequestedServiceKey(request?.requested_service);
  if (!REQUEST_LINE[serviceKey]) return false;
  const estimates = await handedOff().select('estimates.*');
  // The request's own minted estimate answers it as made (its lines need not name the service); any other
  // estimate must price the requested service.
  return estimates.some((estimate) => (request.minted_estimate_id && String(estimate.id) === String(request.minted_estimate_id))
    || estimatePricesRequest(estimate, serviceKey));
}

// Was an estimate handed off to each
// lead_contacted bell's lead after the bell? The promise lane's own witness again (a real
// delivery or the customer's acceptance, never sent_at), by the lead's customer. One small
// query per bell, and only for these bells. Needs the batch's leads loaded.
async function quoteWizardLeadHandedOff(conn, lead, customerId, bellAt) {
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  const ownScope = (q) => (customerId ? whereEstimateCustomerOwnership(q, customerId) : q);
  if (lead?.estimate_id) {
    if (await ownScope(handedOffWithin(conn('estimates').where({ id: lead.estimate_id }), bellAt)).first('estimates.id')) return true;
  }
  if (lead?.id) {
    const byLead = await ownScope(handedOffWithin(
      conn('estimates').whereRaw("estimates.estimate_data->>'lead_id' = ?", [String(lead.id)]),
      bellAt,
    )).first('estimates.id');
    if (byLead) return true;
  }
  if (!customerId) return false;
  const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
  const sibling = await conn('leads')
    .where({ customer_id: customerId })
    .whereNull('deleted_at')
    .whereNull('converted_at')
    .whereIn('status', OPEN_LEAD_STATUSES)
    .whereNot({ id: lead.id })
    .first('id');
  if (sibling) return false;
  const fallback = whereEstimateCustomerOwnership(handedOffWithin(conn('estimates'), bellAt), customerId)
    .whereRaw("COALESCE(estimates.estimate_data->>'lead_id', '') IN ('', ?)", [String(lead.id)])
    .whereNotExists(function otherLeadLinked() {
      this.select(1).from('leads as other_lead')
        .whereRaw('other_lead.estimate_id = estimates.id')
        .where('other_lead.id', '<>', lead.id);
    });
  return Boolean(await fallback.first('estimates.id'));
}

const {
  ESTIMATE_CLARIFY_PREFIX,
  RELAY_HOT_LEAD_PREFIX,
  loadLeadRelevanceData,
  relayCustomerSubjectId,
  explicitLeadClosedReason,
  quoteWizardNewLeadMovedOn,
  relayHotLeadSettled,
  relayHotLeadAnswered,
  estimateClarifySettled,
} = require('./admin-alert-lead-relevance');
const LEAD_HANDOFF_CLASSES = new Set(['lead_contacted', 'quote_wizard_new_lead', 'duplicate_quote_wizard_lead', 'relay_hot_lead', 'estimate_clarify']);

async function loadLeadHandoffs(rows, data, conn) {
  for (const row of rows) {
    const cls = classify(row);
    if (!LEAD_HANDOFF_CLASSES.has(cls?.key)) continue;
    const refs = refsFromRow(row);
    const lead = data.leads.get(refs.leadId);
    const customerId = (lead?.customer_id ? uuidOrNull(String(lead.customer_id)) : null) || relayCustomerSubjectId(refs.meta, cls);
    const bellAt = bellEventAt(row);
    if (!bellAt) continue;
    if (cls.key === 'quote_wizard_new_lead' || cls.key === 'duplicate_quote_wizard_lead') {
      if (await quoteWizardLeadHandedOff(conn, lead, customerId, bellAt)) data.quoteHandedOff.add(String(row.id));
      continue;
    }
    if (!customerId) continue;
    const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
    if (await whereEstimateCustomerOwnership(handedOffWithin(conn('estimates'), bellAt), customerId).first('estimates.id')) data.quoteHandedOff.add(String(row.id));
  }
}

// An estimator-engine call bell (estimator-engine/index.js notify: "Quote promised on call", "AI estimate draft needs
// review", the commercial scaffold): category lead, `estimator_engine`, and the call's Twilio sid.
const CALL_QUOTE_CLASS = 'call_quote_sent';
const LIVE_CALL_NEXT_STEP_PREFIX = 'live-call-next-step:';
const LIVE_CALL_NEXT_STEP_CLASS = 'live_call_next_step';
const LIVE_CALL_UPSET_PREFIX = 'live-call-upset:';
const SMS_QUOTE_CLASS = 'sms_quote_sent';
const SMS_THREAD_KEY_RE = /^sms:(\d{10,})$/;

function isCallQuoteBell(meta, row) {
  return row.category === 'lead' && meta.estimator_engine === true && typeof meta.callSid === 'string' && meta.callSid.trim() !== '';
}

function callSidOfBell(meta) {
  if (typeof meta.callSid === 'string' && meta.callSid.trim() !== '') return meta.callSid.trim();
  const key = String(meta.dedupeKey || '');
  const prefix = [LIVE_CALL_NEXT_STEP_PREFIX, LIVE_CALL_UPSET_PREFIX].find((p) => key.startsWith(p));
  return prefix ? key.slice(prefix.length).trim() || null : null;
}

function isLiveCallNextStepBell(meta, row) {
  return row.category === 'live_call_next_step' && Boolean(callSidOfBell(meta));
}

function isSmsQuoteBell(meta, row) {
  return row.category === 'lead'
    && meta.estimator_engine === true
    && !(typeof meta.callSid === 'string' && meta.callSid.trim() !== '')
    && typeof meta.smsThreadKey === 'string'
    && SMS_THREAD_KEY_RE.test(meta.smsThreadKey.trim());
}

// Each estimator call bell (owner 2026-11-09) and live_call_next_step bell (owner 2026-12-02): did a quote reach
// the call's customer or lead, or a live top-level visit get booked for them, AFTER THE CALL STARTED?
// Never closes on mere "answered" (text/call/read_at).
// A partial-delivery bell — or one whose Approve & send tap is currently in
// flight (buttonClaim.action === 'approve_send') — stays open against generic
// customer-level estimate handoffs so a concurrent relevance sweep cannot close
// the alert before partialDeliveryPending lands (and a later email never closes
// a failed-SMS alert). Still closes on a booked visit or accepted/declined/archived.
function partialEstimateFloor(meta, startedAt) {
  const approvalInFlight = meta?.buttonClaim?.action === 'approve_send';
  if (meta?.partialDeliveryPending !== true && !approvalInFlight) {
    return { estimateSince: startedAt, skipEstimateHandoff: false };
  }
  return { estimateSince: startedAt, skipEstimateHandoff: true };
}

function callQuoteSubject(row, calls, data, linkedLeads, sidLeads) {
  const meta = parseMeta(row.metadata);
  const callSid = callSidOfBell(meta);
  const call = callSid ? calls.get(callSid) : null;
  const startedAt = call?.started_at ? new Date(call.started_at) : null;
  if (!startedAt || Number.isNaN(startedAt.getTime())) return null;
  const lead = data.leads.get(refsFromRow(row).leadId);
  const linked = linkedLeads.get(uuidOrNull(String(call.linked_lead_id || '')) || '');
  const customerIds = [...new Set([call.customer_id, lead && !lead.deleted_at ? lead.customer_id : null, linked ? linked.customer_id : null,
    ...((sidLeads.get(callSid) || []).length === 1 ? [sidLeads.get(callSid)[0].customer_id] : [])]
    .map((id) => (id ? uuidOrNull(String(id)) : null)).filter(Boolean))];
  return customerIds.length ? { startedAt, customerIds, ...partialEstimateFloor(meta, startedAt) } : null;
}

// An estimate truly unlinked to any customer or lead (neither customer_id,
// nor estimate_data->>'lead_id', nor any leads.estimate_id pointing at it).
const UNLINKED_ESTIMATE_SQL = [
  'estimates.customer_id IS NULL',
  "NULLIF(BTRIM(COALESCE(estimates.estimate_data ->> 'lead_id', '')), '') IS NULL",
  'NOT EXISTS (SELECT 1 FROM leads l WHERE l.estimate_id = estimates.id)',
].join(' AND ');

function leadRecipientKey(lead) {
  return lead.customer_id ? `customer:${String(lead.customer_id)}` : `lead:${String(lead.id)}`;
}

function addRecipient(recipients, key, id) {
  if (!key || !id) return;
  if (!recipients.has(key)) recipients.set(key, new Set());
  recipients.get(key).add(id);
}

const CUSTOMER_PHONE_COLS = ['phone', 'secondary_phone', 'service_contact_phone', 'service_contact2_phone', 'service_contact3_phone'];

async function loadCustomersByPhoneKey(conn, phoneKeys) {
  const { phoneIdentityKey } = require('../utils/phone');
  const { phoneIdentitySql } = require('./sms-response-policy');
  const customersByPeer = new Map();
  if (!phoneKeys.length) return customersByPeer;
  const keySet = new Set(phoneKeys);
  const matchClause = CUSTOMER_PHONE_COLS.map((col) => `${phoneIdentitySql(col)} = ANY(?)`).join(' OR ');
  const matched = await conn('customers').whereNull('deleted_at')
    .whereRaw(`(${matchClause})`, CUSTOMER_PHONE_COLS.map(() => phoneKeys))
    .select('id', ...CUSTOMER_PHONE_COLS);
  for (const c of matched) {
    const cid = String(c.id);
    for (const col of CUSTOMER_PHONE_COLS) {
      const peer = phoneIdentityKey(c[col]);
      if (!peer || !keySet.has(peer)) continue;
      const list = customersByPeer.get(peer) || [];
      if (!list.includes(cid)) customersByPeer.set(peer, [...list, cid]);
    }
  }
  return customersByPeer;
}

// Distinct live recipients per canonical phone (live customers + open leads via the
// canonical lead-statuses predicate) so unowned phone-only estimates never close alerts
// when two customers or open requests share one phone number.
async function loadPhoneRecipients(conn, phoneKeys) {
  const { phoneIdentitySql } = require('./sms-response-policy');
  const { applyOpenLeadPredicate, isOpenLeadRow } = require('./lead-statuses');
  const recipients = new Map();
  if (!phoneKeys.length) return recipients;
  const keySet = new Set(phoneKeys);
  const customersByPhone = await loadCustomersByPhoneKey(conn, phoneKeys);
  for (const [key, ids] of customersByPhone) for (const id of ids) addRecipient(recipients, key, `customer:${id}`);
  const activeLeads = await applyOpenLeadPredicate(conn('leads').whereNull('deleted_at'))
    .whereRaw(`${phoneIdentitySql('phone')} = ANY(?)`, [phoneKeys])
    .select('id', 'phone', 'customer_id', 'status', 'converted_at');
  for (const l of activeLeads) {
    if (!isOpenLeadRow(l)) continue;
    const key = canonicalPhoneKey(l.phone);
    if (!key || !keySet.has(key)) continue;
    addRecipient(recipients, key, leadRecipientKey(l));
  }
  return recipients;
}

function whereEstimateForUniqueCustomer(query, customerId, phoneKey) {
  const { whereEstimateCustomerOwnership } = require('./call-commitments');
  const { phoneIdentitySql } = require('./sms-response-policy');
  return query.where(function ownedOrUnlinkedPhone() {
    this.where(function owned() { whereEstimateCustomerOwnership(this, customerId); });
    this.orWhereRaw(
      `(${UNLINKED_ESTIMATE_SQL} AND ${phoneIdentitySql("BTRIM(COALESCE(estimates.customer_phone, ''))")} = ?)`,
      [phoneKey],
    );
  });
}

async function loadLeadPhoneQuotes(rows, data, conn) {
  const bellTimes = rows
    .filter((row) => classify(row)?.key === 'new_lead' && row.created_at)
    .map((row) => new Date(row.created_at))
    .filter((d) => !Number.isNaN(d.getTime()));
  if (!bellTimes.length) return;
  const { isOpenLeadRow } = require('./lead-statuses');
  const openLeads = [...data.leads.values()].filter((l) => !l.deleted_at && isOpenLeadRow(l));
  const leadPhoneKeys = [...new Set(openLeads.map((l) => canonicalPhoneKey(l.phone)).filter(Boolean))];
  if (!leadPhoneKeys.length) return;
  const recipients = await loadPhoneRecipients(conn, leadPhoneKeys);
  for (const l of openLeads) addRecipient(recipients, canonicalPhoneKey(l.phone), leadRecipientKey(l));
  const uniquePhoneOwner = new Map();
  for (const k of leadPhoneKeys) {
    const set = recipients.get(k);
    if (set?.size === 1) uniquePhoneOwner.set(k, [...set][0]);
  }
  if (!uniquePhoneOwner.size) return;
  const earliestBellAt = new Date(Math.min(...bellTimes.map((d) => d.getTime())));
  const { HANDOFF_COLS, handedOffWithin, latestHandoffAt } = require('./call-commitments');
  const { phoneIdentitySql } = require('./sms-response-policy');
  const phoneQuotes = await handedOffWithin(
    conn('estimates')
      .whereNull('customer_id')
      .whereRaw(`(${UNLINKED_ESTIMATE_SQL} AND ${phoneIdentitySql("BTRIM(COALESCE(estimates.customer_phone, ''))")} = ANY(?::text[]))`, [[...uniquePhoneOwner.keys()]]),
    earliestBellAt,
  ).select('customer_phone', ...HANDOFF_COLS(conn));
  for (const r of phoneQuotes) {
    const ownerKey = uniquePhoneOwner.get(canonicalPhoneKey(r.customer_phone));
    const at = latestHandoffAt(r);
    if (!ownerKey || !at || Number.isNaN(at.getTime())) continue;
    const prev = data.leadPhoneQuotes.get(ownerKey);
    if (!prev || at > prev) data.leadPhoneQuotes.set(ownerKey, at);
  }
}

async function resolveOutcomeMovedOn(conn, subjects, targetMap) {
  const allCustomerIds = [...new Set([...subjects.values()].flatMap((s) => s.customerIds))];
  const booked = await bookedVisitsByCustomer(conn, allCustomerIds);
  const { handedOffWithin, whereEstimateCustomerOwnership } = require('./call-commitments');
  const customerRows = allCustomerIds.length
    ? await conn('customers').whereIn('id', allCustomerIds).select('id', 'phone')
    : [];
  const phoneByCustomer = new Map(customerRows.map((c) => [String(c.id), c.phone || '']));
  const phoneKeys = [...new Set([...phoneByCustomer.values()].map(canonicalPhoneKey).filter(Boolean))];
  const recipients = await loadPhoneRecipients(conn, phoneKeys);
  for (const [cid, phone] of phoneByCustomer) addRecipient(recipients, canonicalPhoneKey(phone), `customer:${cid}`);
  for (const [id, { startedAt, customerIds, estimateSince = startedAt, skipEstimateHandoff = false }] of subjects) {
    if (customerIds.some((c) => booked.get(c) && new Date(booked.get(c)).getTime() > startedAt.getTime())) {
      targetMap.set(id, 'A visit was booked');
      continue;
    }
    if (skipEstimateHandoff) continue;
    for (const customerId of customerIds) {
      const phone = phoneByCustomer.get(customerId) || '';
      const phoneKey = canonicalPhoneKey(phone);
      const uniqueOwner = Boolean(phoneKey && recipients.get(phoneKey)?.size === 1 && recipients.get(phoneKey).has(`customer:${customerId}`));
      const base = handedOffWithin(conn('estimates'), estimateSince);
      const query = uniqueOwner
        ? whereEstimateForUniqueCustomer(base, customerId, phoneKey)
        : whereEstimateCustomerOwnership(base, customerId);
      if (await query.first('estimates.id')) {
        targetMap.set(id, 'Estimate was sent');
        break;
      }
    }
  }
}

// The calls behind the live-call bells: ended or not, and whether what we promised on them is done.
async function loadLiveCalls(rows, data, conn) {
  const sids = rows.filter((row) => ['live_call_next_step', 'live_call_upset'].includes(row.category))
    .map((row) => callSidOfBell(parseMeta(row.metadata))).filter(Boolean);
  if (!sids.length) return;
  try {
    data.calls = await loadCallsSettled(conn, [...new Set(sids)]);
  } catch (err) {
    data.callQuoteFailed = true;
    logger.warn(`[alert-relevance] live-call witnesses failed to load: ${errSummary(err)}`);
  }
}

async function loadCallQuoteMovedOn(rows, data, conn) {
  const bells = rows.filter((row) => {
    const meta = parseMeta(row.metadata);
    return isCallQuoteBell(meta, row) || isLiveCallNextStepBell(meta, row);
  });
  if (!bells.length) return;
  try {
    const { callStartedAtSql } = require('./sms-pending-conversations');
    const sids = [...new Set(bells.map((row) => callSidOfBell(parseMeta(row.metadata))).filter(Boolean))];
    const found = await conn('call_log as cl').whereIn('cl.twilio_call_sid', sids)
      .select('cl.twilio_call_sid', 'cl.customer_id', conn.raw(`${callStartedAtSql('cl')} as started_at`),
        conn.raw("COALESCE(cl.metadata->>'lead_id', cl.metadata->>'relay_lead_id') as linked_lead_id"));
    const calls = new Map(found.map((call) => [call.twilio_call_sid, call]));
    const linkedIds = [...new Set(found.map((call) => (call.linked_lead_id ? uuidOrNull(String(call.linked_lead_id)) : null)).filter(Boolean))];
    const linkedLeads = new Map(linkedIds.length
      ? (await conn('leads').whereIn('id', linkedIds).whereNull('deleted_at').select('id', 'customer_id')).map((l) => [String(l.id), l])
      : []);
    const sidLeads = new Map();
    if (sids.length) {
      for (const l of await conn('leads').whereIn('twilio_call_sid', sids).whereNull('deleted_at').select('id', 'customer_id', 'twilio_call_sid')) {
        sidLeads.set(l.twilio_call_sid, [...(sidLeads.get(l.twilio_call_sid) || []), l]);
      }
    }
    const subjects = new Map(bells.map((row) => [String(row.id), callQuoteSubject(row, calls, data, linkedLeads, sidLeads)]).filter(([, subject]) => subject));
    data.callQuoteSubjects = subjects;
    await resolveOutcomeMovedOn(conn, subjects, data.callQuoteMovedOn);
  } catch (err) {
    data.callQuoteMovedOn.clear();
    data.callQuoteFailed = true;
    logger.warn(`[alert-relevance] estimator call-bell witnesses failed to load: ${errSummary(err)}`);
  }
}

function smsThreadPeerOf(row) {
  const { phoneIdentityKey } = require('../utils/phone');
  const m = SMS_THREAD_KEY_RE.exec(String(parseMeta(row.metadata).smsThreadKey || '').trim());
  return m ? phoneIdentityKey(m[1]) : null;
}

async function loadSmsPeerCustomers(bells, conn) {
  const peers = [...new Set(bells.map(smsThreadPeerOf).filter(Boolean))];
  return loadCustomersByPhoneKey(conn, peers);
}

function settledSmsEstimateReason(est) {
  if (!est) return null;
  const st = String(est.status || '').toLowerCase();
  if (est.accepted_at || st === 'accepted') return 'Estimate was accepted';
  if (st === 'declined') return 'Estimate was declined';
  if (est.archived_at) return 'Estimate was archived';
  return null;
}

function smsQuoteSubjectOf(row, est, data, customersByPeer) {
  const refs = refsFromRow(row);
  const lead = refs.leadId ? data.leads.get(refs.leadId) : null;
  const knownOwners = [...new Set([
    est?.customer_id,
    lead && !lead.deleted_at ? lead.customer_id : null,
  ].map((cid) => (cid ? uuidOrNull(String(cid)) : null)).filter(Boolean))];
  let customerIds = knownOwners;
  if (!customerIds.length) {
    const peer = smsThreadPeerOf(row);
    const peerMatches = peer ? (customersByPeer.get(peer) || []) : [];
    if (peerMatches.length === 1) {
      const fallbackId = uuidOrNull(String(peerMatches[0]));
      if (fallbackId) customerIds = [fallbackId];
    }
  }
  const bellMs = row.created_at ? new Date(row.created_at).getTime() : NaN;
  if (!customerIds.length || !Number.isFinite(bellMs)) return null;
  const startedAt = new Date(bellMs);
  return { startedAt, customerIds, ...partialEstimateFloor(parseMeta(row.metadata), startedAt) };
}

// Text-origin estimator bells (smsThreadKey, no callSid; owner 2026-12-02): settled when the named estimate itself
// was accepted/declined/archived, or once a quote reached that customer or a live visit was booked after the bell.
// Fail closed on shared phones: only uses a phone lookup when exactly one live customer holds that number.
async function loadSmsQuoteMovedOn(rows, data, conn) {
  const bells = rows.filter((row) => isSmsQuoteBell(parseMeta(row.metadata), row));
  if (!bells.length) return;
  try {
    const estimateIds = [...new Set(bells.map((row) => refsFromRow(row).estimateId).filter(Boolean))];
    const estimatesById = new Map(estimateIds.length
      ? (await conn('estimates').whereIn('id', estimateIds).select('id', 'customer_id', 'status', 'accepted_at', 'archived_at', 'created_at')).map((e) => [String(e.id), e])
      : []);
    const customersByPeer = await loadSmsPeerCustomers(bells, conn);
    const subjects = new Map();
    for (const row of bells) {
      const id = String(row.id);
      const est = refsFromRow(row).estimateId ? estimatesById.get(refsFromRow(row).estimateId) : null;
      const ended = settledSmsEstimateReason(est);
      if (ended) { data.smsQuoteMovedOn.set(id, ended); continue; }
      const subject = smsQuoteSubjectOf(row, est, data, customersByPeer);
      if (subject) subjects.set(id, subject);
    }
    if (subjects.size) await resolveOutcomeMovedOn(conn, subjects, data.smsQuoteMovedOn);
  } catch (err) {
    data.smsQuoteMovedOn.clear();
    data.smsQuoteFailed = true;
    logger.warn(`[alert-relevance] estimator sms-bell witnesses failed to load: ${errSummary(err)}`);
  }
}

// The address a bounced-email alert is about, its owner and the field it bounced from, from the
// alert's own metadata (email-bounce-rescue.js bounceAlertMetadata), else null. Only that class
// names one, so no other bell loads an email.
function bounceRefOf(meta) {
  if (meta.doneWhen !== BOUNCE_DONE_WHEN) return null;
  const bouncedEmail = String(meta.bouncedEmail || '').trim().toLowerCase();
  const customerId = uuidOrNull(meta.customerId);
  const leadId = customerId ? null : uuidOrNull(meta.leadId);
  const field = customerId ? meta.ownerField : 'email';
  const fields = customerId ? [...BOUNCE_CUSTOMER_FIELDS, 'billing_email'] : ['email'];
  if (!bouncedEmail || !(customerId || leadId) || !fields.includes(field)) return null;
  return { bouncedEmail, field, customerId, leadId, key: customerId ? `customer:${customerId}` : `lead:${leadId}` };
}

// The bounced-email alerts' owners, live ones only (a soft-deleted record is not in the map, which
// keeps the alert): every email field on the record, keyed `customer:<id>` / `lead:<id>`.
async function loadBounceRecords(rows, data, conn) {
  const refs = rows.map((row) => bounceRefOf(parseMeta(row.metadata))).filter(Boolean);
  const customerIds = [...new Set(refs.map((r) => r.customerId).filter(Boolean))];
  const leadIds = [...new Set(refs.map((r) => r.leadId).filter(Boolean))];
  if (customerIds.length) {
    const prefs = await conn('notification_prefs').whereIn('customer_id', customerIds).select('customer_id', 'billing_email');
    const billing = new Map(prefs.map((p) => [String(p.customer_id), p.billing_email ?? null]));
    const customers = await conn('customers').whereIn('id', customerIds).whereNull('deleted_at').select('id', ...BOUNCE_CUSTOMER_FIELDS);
    for (const c of customers) {
      const record = Object.fromEntries(BOUNCE_CUSTOMER_FIELDS.map((f) => [f, c[f] ?? null]));
      data.bounceRecords.set(`customer:${String(c.id).toLowerCase()}`, { ...record, billing_email: billing.get(String(c.id)) ?? null });
    }
  }
  if (leadIds.length) {
    const leads = await conn('leads').whereIn('id', leadIds).whereNull('deleted_at').select('id', 'email');
    for (const l of leads) data.bounceRecords.set(`lead:${String(l.id).toLowerCase()}`, { email: l.email ?? null });
  }
}

// A bounced-email alert's subject: its ref and the owner's live record (undefined = gone), else null.
function webDraftIdForRow(row, data) {
  if (classify(row)?.key !== 'new_lead') return null;
  const refs = refsFromRow(row);
  const lead = refs.leadId ? data.leads.get(refs.leadId) : null;
  return idTextOrNull(refs.meta.payload?.draftEstimateId || refs.meta.draftEstimateId)
    || (lead?.estimate_id ? String(lead.estimate_id) : null);
}

// Held website quote drafts on open new_lead bells must not be retired by a
// suppressed send or a quote for another property before draft-review-reminder
// runs — apply the same delivery-witness and same-property checks.
async function loadHeldWebDraftReplacements(rows, data, conn) {
  const {
    isLeadWebhookDraftHeld, loadSentEstimatesByCustomer, hasCompetingSentEstimate, earliestCreatedAt,
  } = require('./draft-review-reminder')._private;
  const held = [];
  for (const row of rows) {
    const estId = webDraftIdForRow(row, data);
    const est = estId ? data.estimates.get(estId) : null;
    if (!isLeadWebhookDraftHeld(est)) continue;
    data.heldWebDraft.add(String(row.id));
    const lead = data.leads.get(refsFromRow(row).leadId);
    held.push({ row, est, custId: uuidOrNull(est.customer_id || lead?.customer_id) });
  }
  if (!held.length) return;
  const customerIds = [...new Set(held.map((h) => h.custId).filter(Boolean))];
  const sentByCustomer = await loadSentEstimatesByCustomer(customerIds, earliestCreatedAt(held.map((h) => h.est)), conn);
  for (const { row, est, custId } of held) {
    if (custId && hasCompetingSentEstimate(est, sentByCustomer.get(custId), bellEventAt(row))) {
      data.heldWebDraftReplaced.add(String(row.id));
    }
  }
}

function bounceSubject(meta, data) {
  const ref = bounceRefOf(meta);
  return ref ? { ref, record: data.bounceRecords.get(ref.key) } : null;
}

// The live records for a batch of notification rows: one query per table per
// batch (a lead's estimate is only known once the lead is loaded, so estimates
// run second). Plain reads — never a lock.
async function loadSubjects(rows, conn = db) {
  const data = emptyData();
  const all = rows.map(refsFromRow);
  const ids = (pick) => [...new Set(all.flatMap(pick))];
  const visitIds = ids((r) => r.visitIds);
  const leadIds = ids((r) => (r.leadId ? [r.leadId] : []));
  const clarifyDraftIds = ids((r) => (r.clarifyDraftId ? [r.clarifyDraftId] : []));
  const promiseIds = ids((r) => [...r.promiseIds, ...(r.owedPromiseId ? [r.owedPromiseId] : [])]);
  const nameCustomerIds = ids((r) => (r.nameCustomerId ? [r.nameCustomerId] : []));
  // The last-name bells' customers, live ones only: a soft-deleted customer
  // is not in the map, which reads as gone. The name itself is the rule's.
  if (nameCustomerIds.length) {
    data.customers = byId(await conn('customers').whereIn('id', nameCustomerIds).whereNull('deleted_at').select('id', 'last_name'));
  }
  if (promiseIds.length) {
    data.promises = byId(await conn('call_commitments').whereIn('id', promiseIds).select('id', 'status', 'human_state', 'reviewed_at'));
  }
  await loadQuoteHandoffs(rows, data, conn);
  await loadUnfinishedBookings(rows, data, conn);
  await loadEstimateEmailAcceptances(rows, data, conn);
  await loadBounceRecords(rows, data, conn);
  if (visitIds.length) {
    // The service date as text: a DATE parsed to a JS Date lands at the
    // host's midnight, the previous ET day on a UTC host.
    data.visits = byId(await conn('scheduled_services as ss').whereIn('ss.id', visitIds)
      .select('ss.id', 'ss.customer_id', 'ss.status', 'ss.window_start', conn.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as service_date")));
  }
  if (leadIds.length) {
    data.leads = byId(await conn('leads').whereIn('id', leadIds).select('id', 'deleted_at', 'customer_id', 'estimate_id', 'status', 'converted_at', 'phone', 'email'));
  }
  await loadLeadRelevanceData(conn, data, clarifyDraftIds);
  await loadContact(rows, data, conn);
  await loadNoteVisits(rows, data, conn);
  await loadLeadHandoffs(rows, data, conn);
  await loadCallQuoteMovedOn(rows, data, conn);
  await loadLiveCalls(rows, data, conn);
  await loadSmsQuoteMovedOn(rows, data, conn);
  // The stale-consent bells' customers: when did each last record a consent
  // at a CURRENT recurring-card text version — the base text or the
  // after-visit variant's (local max-effort review on #5434: an after-visit
  // reauthorization lands as AFTER_VISIT_CONSENT_VERSION, and it settles
  // the bell exactly like the base text does). A card-hold consent is not a
  // recurring authorization and never settles it.
  // (A customer id is deliberately NOT a subject ref — only this class reads
  // it, straight from its own metadata.)
  const consentCustomerIds = [...new Set(rows
    .map((row) => parseMeta(row.metadata))
    .filter((meta) => String(meta.dedupeKey || '').startsWith(CONSENT_STALE_PREFIX))
    .map((meta) => idTextOrNull(meta.customerId)).filter(Boolean))];
  if (consentCustomerIds.length) {
    const { CONSENT_VERSION, AFTER_VISIT_CONSENT_VERSION } = require('./payment-method-consent-text');
    const recorded = await conn('payment_method_consents').whereIn('customer_id', consentCustomerIds)
      .whereIn('consent_text_version', [CONSENT_VERSION, AFTER_VISIT_CONSENT_VERSION])
      .groupBy('customer_id').select('customer_id').max('created_at as latest_created_at');
    data.consents = new Map(recorded.map((r) => [String(r.customer_id), r.latest_created_at]));
  }
  // The repeat-form alerts' customers: the latest staff text that reached
  // each (deliveredTexts, the one definition of a text that reached the other
  // side). Never a call row: a dialer bridge writes it before Twilio dials,
  // and the customer leg is recorded only for callback attempts, so it does
  // not prove the lead was reached. Their quotes and bookings load below
  // with the leads' customers, with or without a lead row.
  const contactCustomerIds = [...new Set(rows.map((row) => repeatFormCustomerId(parseMeta(row.metadata))).filter(Boolean))];
  if (contactCustomerIds.length) {
    const { deliveredTexts } = require('./messaging/auto-text-holds');
    const { HUMAN_REPLY_TYPES } = require('./sms-suggest-mode');
    const texts = await deliveredTexts(conn).whereIn('customer_id', contactCustomerIds)
      .where({ direction: 'outbound' }).whereIn('message_type', HUMAN_REPLY_TYPES)
      .groupBy('customer_id').select('customer_id').max('created_at as latest_created_at');
    keepLatestPerCustomer(data.contacts, texts, 'latest_created_at');
  }
  const resolved = rows.map((row) => resolveRefs(row, data));
  const estimateIds = [...new Set([
    ...resolved.flatMap((r) => [r.refs.estimateId, r.lead?.estimate_id && String(r.lead.estimate_id)]),
    ...rows.map((row) => webDraftIdForRow(row, data)),
  ].filter(Boolean))];
  const leadCustomerIds = [...new Set([
    ...[...data.leads.values()].map((l) => l.customer_id && String(l.customer_id)),
    ...resolved.map((r) => r.relayCustomer),
    ...contactCustomerIds,
  ].filter(Boolean))];
  if (estimateIds.length) {
    data.estimates = byId(await conn('estimates').whereIn('id', estimateIds).select('id', 'sent_at', 'status', 'accepted_at', 'archived_at', 'expires_at', 'last_viewed_at', 'viewed_at', 'source', 'customer_id', 'property_id', 'address', 'created_at', 'estimate_data'));
  }
  await loadHeldWebDraftReplacements(rows, data, conn);
  if (leadCustomerIds.length) {
    data.leadVisits = await bookedVisitsByCustomer(conn, leadCustomerIds);
    // Every quote sent to the lead's customer, not only the one the lead
    // points at now: a newer draft can take over leads.estimate_id
    // (draft-builder's writeGuardedLeadEstimateLink) without un-sending it.
    const quotes = await conn('estimates').whereIn('customer_id', leadCustomerIds).whereNotNull('sent_at').select('customer_id', 'sent_at');
    keepLatestPerCustomer(data.leadQuotes, quotes, 'sent_at');
  }
  await loadLeadPhoneQuotes(rows, data, conn);
  await require('./admin-alert-schedule-relevance').loadScheduleRelevanceData(rows, data, conn, refsFromRow);
  await smsConsent.loadSmsConsentData(rows, data, conn);
  await loadBellsOfCustomersWhoLeft(rows, data, conn);
  return data;
}

function subjectFor(row, data, todayET) {
  const resolved = resolveRefs(row, data);
  const bellAt = row.created_at ? new Date(row.created_at) : null;
  // A repeat-form alert is about its own customer, with or without a lead row.
  const repeatCustomer = repeatFormCustomerId(resolved.refs.meta);
  const leadCustomer = repeatCustomer || resolved.resolvedLeadCustomer;
  const leadPhoneRecipient = resolved.lead && !resolved.lead.deleted_at ? leadRecipientKey(resolved.lead) : null;
  return {
    ...resolved,
    meta: resolved.refs.meta,
    todayET,
    // When the bell was raised: a new lead is judged only by what came after.
    bellAt: bellAt && !Number.isNaN(bellAt.getTime()) ? bellAt : null,
    // The bell's latest event (its creation, or the last ringing refresh): the lead_contacted boundary.
    eventAt: bellEventAt(row),
    // A visit the row names, by id; loaded ids only, so a miss is a visit gone.
    visitOf: (id) => data.visits.get(id),
    // A promise the row names, by id; loaded ids only, so a miss is a promise gone.
    promiseOf: (id) => data.promises.get(id),
    leadBookedAt: leadCustomer ? data.leadVisits.get(leadCustomer) : null,
    leadQuotedAt: leadCustomer ? data.leadQuotes.get(leadCustomer) : null,
    leadPhoneQuotedAt: leadPhoneRecipient ? data.leadPhoneQuotes.get(leadPhoneRecipient) || null : null,
    // The latest consent the bell's customer recorded at the current text
    // version (loaded for stale-consent bells only).
    consentRecordedAt: (() => { const id = idTextOrNull(resolved.refs.meta.customerId); return id ? data.consents.get(id) : null; })(),
    // An estimate was handed off to the bell's customer after the bell
    // (loaded for add-a-service portal chat bells, repeat-form alerts and lead_contacted bells only).
    quoteHandedOff: data.quoteHandedOff.has(String(row.id)),
    heldWebDraft: data.heldWebDraft.has(String(row.id)),
    heldWebDraftReplaced: data.heldWebDraftReplaced.has(String(row.id)),
    // Why an estimator call bell's quote is out or a visit is booked, after the call started (those bells only), else null.
    callQuoteReason: data.callQuoteMovedOn.get(String(row.id)) || null,
    callQuoteUnknown: data.callQuoteFailed,
    call: data.calls.get(callSidOfBell(resolved.refs.meta)),
    openPromise: data.openPromises.get(String(row.id)),
    smsQuoteReason: data.smsQuoteMovedOn.get(String(row.id)) || null,
    smsQuoteUnknown: data.smsQuoteFailed,
    // Why an unfinished-booking bell's booking is finished (loaded for those bells only), else null.
    bookingMovedOn: data.bookingMovedOn.get(String(row.id)) || null,
    // The latest staff text that reached the bell's customer (loaded for
    // repeat-form alerts only).
    leadContactedAt: repeatCustomer ? data.contacts.get(repeatCustomer) : null,
    // This row's contact witnesses (absent = the subject could not be identified, or the
    // load failed — contactUnknown — and either way nothing is judged).
    contactUnknown: data.contactFailed,
    contact: contactSinceReopen(data.contact.get(String(row.id)) || null, resolved.refs.meta),
    // When a visit for the bell's customer was completed after the bell (text-note bells only).
    noteVisitDoneAt: data.noteVisits.get(String(row.id)) || null,
    // A bounced-email alert's address and its owner's live record (those alerts only).
    bounce: bounceSubject(resolved.refs.meta, data),
    // Clarifying draft load flag for estimate-clarify:* bells (clarifyDraft resolved in resolveRefs).
    clarifyDraftsLoaded: data.clarifyDraftsLoaded,
    // Accepted-unbooked estimate and schedule-overlap live records (admin-alert-schedule-relevance.js).
    acceptedVisitBooked: data.acceptedVisitBooked,
    overlapVisits: data.overlapVisits,
    visitMovedAt: data.visitMovedAt,
    overlapLoaded: data.overlapLoaded,
    smsRestarted: data.smsRestarted,
    smsSuppressed: data.smsSuppressed,
    customerLeft: data.customerLeft.has(String(row.id)),
  };
}

// The stale in-progress bell's own predicate, judged again: a visit from
// before today (ET) still on_site or en_route (the removed watchdog class's
// isStaleInProgress). Settled once that no longer holds — the visit is gone,
// has left those statuses (closed, or corrected back to pending, confirmed or
// rescheduled), or was moved to today or later. A bell naming no visit is
// never judged.
function staleVisitSettled(s) {
  if (!s.refs.visitId) return null;
  if (!s.visit) return 'Visit is gone';
  if (!STALE_IN_PROGRESS_STATUSES.has(String(s.visit.status))) return 'Visit is no longer in progress';
  const day = String(s.visit.service_date || '');
  return DATE_RE.test(day) && day < s.todayET ? null : 'Visit is no longer past its date';
}

// A series-move card's own work (admin-dispatch.js applySeriesMoveEffects):
// each windowless conflict needs a time, each preserved occurrence a cadence
// review, each overlap date a route check. The card is settled once every
// item is — a conflict given a time, closed or gone; a preserved occurrence
// closed or gone; any item whose day has passed (the visit's current date
// when it is loaded, else the date the card stored). A card that names no
// item is never judged. Not the moved visit itself (the card's subject, not
// its work), and never the customer's account: the card is written once per
// move (conflict_card_at).
function seriesMoveMovedOn(s) {
  const past = (day) => DATE_RE.test(day) && day < s.todayET;
  const visitItem = (item, settled) => {
    const id = uuidOrNull(item?.id);
    const visit = id ? s.visitOf(id) : undefined;
    if (id && !visit) return true;
    if (visit && settled(visit)) return true;
    return past(String(visit?.service_date || item?.date || '').slice(0, 10));
  };
  const closed = (v) => CLOSED_VISIT_STATUSES.has(String(v.status));
  const items = [
    ...arr(s.meta.conflicts).map((c) => visitItem(c, (v) => closed(v) || v.window_start != null)),
    ...arr(s.meta.preservedOccurrences).map((c) => visitItem(c, closed)),
    ...arr(s.meta.overlapDates).map((d) => past(String(d || '').slice(0, 10))),
  ];
  return items.length && items.every(Boolean) ? 'Everything it flagged is settled' : null;
}

// A new-lead bell is about the submission that raised it, so only what
// happened AFTER the bell counts: explicit terminal outcome (admin-alert-lead-relevance.js),
// a quote sent (the one it points at, or any to its customer), or a live visit booked.
function newLeadMovedOn(s) {
  const lead = s.lead;
  // A missing lead row is "unknown", never "gone": the emitter falls back to a
  // customer id when lead creation failed.
  if (!lead || !s.bellAt) return null;
  const closed = explicitLeadClosedReason(lead, s.bellAt, s.leadClosedStatuses);
  if (closed) return closed;
  const after = (at) => !!at && new Date(at).getTime() > s.bellAt.getTime();
  if (s.heldWebDraft) {
    if (s.heldWebDraftReplaced) return 'Estimate was sent';
  } else if (after(s.estimate?.sent_at) || after(s.leadQuotedAt) || after(s.leadPhoneQuotedAt)) {
    return 'Estimate was sent';
  }
  if (after(s.leadBookedAt)) return 'A visit was booked';
  return null;
}

function isQuoteWizardNewLeadBell(meta, row) {
  return row.category === 'new_lead' && !meta.triggerKey && meta.createdLead === true && !meta.duplicateOfLeadId && !!refsFromRow(row).leadId;
}

function isDuplicateQuoteWizardBell(meta, row) {
  return row.category === 'new_lead' && !meta.triggerKey && !!uuidOrNull(meta.duplicateOfLeadId) && !!refsFromRow(row).leadId;
}

// The repeat-form alert asks the office to call a lead who sent the quote
// form again (lead-webhook.js, ringRepeatFormAlert). Only what reached the customer after
// its latest form counts, each by its shared witness: a staff text
// (deliveredTexts), an estimate handed off (handedOffWithin, never sent_at),
// a live visit booked; or the lead deleted. A call alone is a person's to mark
// done (no call row proves the customer leg was reached). Never the new-lead
// bell's handled shortcut: a lead marked handled before this form is the
// lead coming back.
function repeatFormSettled(s) {
  if (!s.bellAt) return null;
  const after = (at) => !!at && new Date(at).getTime() > s.bellAt.getTime();
  if (s.quoteHandedOff) return 'Estimate was sent';
  if (after(s.leadBookedAt)) return 'A visit was booked';
  if (after(s.lead?.deleted_at)) return 'Lead was deleted';
  return null;
}
// Silent when the contact read failed; a text from before a person put the alert back never closes it again.
function repeatFormContacted(s) {
  if (!s.contact || !contactAfter(s.contact, s.leadContactedAt)) return null;
  const keptAt = s.meta.keptOpenAt ? new Date(s.meta.keptOpenAt) : null;
  return keptAt && new Date(s.leadContactedAt) <= keptAt ? null : 'Lead was contacted';
}

// The stale-consent bell (payment-method-consents.js
// refuseDeferredConsentRecording, dedupeKey consent_version_stale:<intent>):
// a deferred capture carried a consent text version that was no longer
// current, so the authorization was withheld and the office asked to
// re-collect it. Settled only by the customer re-authorizing — a consent row
// at a CURRENT recurring-card text version (base or after-visit) recorded
// after the bell; never by the intent
// (its stamp stays stale for good) and never by an older-version row
// (codex local max-effort review on #5434).
const CONSENT_STALE_PREFIX = 'consent_version_stale:';
function consentReauthorized(s) {
  if (!s.bellAt || !idTextOrNull(s.meta.customerId)) return null;
  const at = s.consentRecordedAt ? new Date(s.consentRecordedAt) : null;
  return at && !Number.isNaN(at.getTime()) && at.getTime() > s.bellAt.getTime() ? 'Authorization was re-collected' : null;
}

// A promise-mark bell (visit-promises.js alertUnsavedVisitPromiseMarks) is
// about technician marks that never reached the office's promise list. It is
// settled once every promise it names is closed (done or dismissed), gone,
// or acted on by the office after the bell (reviewed_at, stamped by a Mark
// done, an edit, a confirm, a Reopen). A bell naming no promise is never
// judged. The emitter closes its own bell when a resumed completion saves the
// marks.
function promiseMarksSettled(s) {
  const ids = s.refs.promiseIds;
  if (!ids.length || !s.bellAt) return null;
  const settled = ids.every((id) => {
    const promise = s.promiseOf(id);
    if (!promise || String(promise.status) !== 'open') return true;
    const reviewedAt = promise.reviewed_at ? new Date(promise.reviewed_at).getTime() : NaN;
    return reviewedAt > s.bellAt.getTime();
  });
  return settled ? 'Every promise it named is settled' : null;
}

// A promise-chaser bell (promise-chaser-bell.js: a caller rang back while a
// Waves promise to them was still open) is settled once that promise is
// closed: kept, dismissed, or dismissed by staff while its status stays open
// (call-commitments.js reads human_state the same way). A promise row that is
// gone is "unknown", never "closed". Final, never re-armed: the emitter's own
// close (ringForCall, inside its 30-minute window) is final too, so the two
// closes read the same; see the module header.
function chasedPromiseClosed(s) {
  const promise = s.refs.owedPromiseId ? s.promiseOf(s.refs.owedPromiseId) : undefined;
  if (!promise) return null;
  return String(promise.status) !== 'open' || promise.human_state === 'dismissed' ? 'The promise was closed' : null;
}

// A portal chat hand-off (ai-assistant/assistant.js notifyTeamOfEscalation)
// about adding a service is answered by an estimate: settled once one is
// handed off to that customer after the bell (owner 2026-10-03; the witness
// is loadSubjects'). Any estimate counts, not
// only one for the service asked about: the bell records the topic, not the
// service. Every other topic (a cancellation, a complaint, a schedule change)
// is never judged, and neither is a bell written before the topic was stored.
const PORTAL_CHAT_PREFIX = 'portal-chat-escalation:';
function isAddServiceChat(meta) {
  return String(meta.dedupeKey || '').startsWith(PORTAL_CHAT_PREFIX) && meta.topic === 'add_service';
}
// An add-service request bell: the trigger `bundle_quote_requested` rung for a
// request row (a portal home card, a service report card, a public estimate), carrying that request id and
// its customer at the TOP of its metadata (notification-triggers.js adds both; the
// trigger's own fields stay nested under `payload`). The same answer as the add-service chat: an estimate.
const BUNDLE_QUOTE_TRIGGER = 'bundle_quote_requested';
function isBundleRequestBell(meta) {
  return meta.triggerKey === BUNDLE_QUOTE_TRIGGER && !!uuidOrNull(meta.requestId) && !!uuidOrNull(meta.customerId);
}
function addServiceQuoted(s) {
  return (isAddServiceChat(s.meta) || isBundleRequestBell(s.meta)) && s.quoteHandedOff ? 'Estimate was sent' : null;
}
// Positive-WDO termite treatment follow-up bell (wdo-positive-finding-alert.js):
// settled once a termite treatment estimate (not a WDO-only quote) is handed off
// to that customer after the bell.
const WDO_POSITIVE_FINDING_PREFIX = 'wdo-positive-finding:';
function isWdoPositiveFindingBell(meta) {
  return String(meta.dedupeKey || '').startsWith(WDO_POSITIVE_FINDING_PREFIX)
    && meta.doneWhen === 'termite_estimate_sent'
    && !!uuidOrNull(meta.customerId);
}
function wdoPositiveFindingQuoted(s) {
  return isWdoPositiveFindingBell(s.meta) && s.quoteHandedOff ? 'Termite estimate was sent' : null;
}
// A portal request bell (POST /api/requests: category `service`, `doneWhen: 'request_answered'`, its request
// and customer ids). A cancellation bell has another promise (`cancellation_reviewed`) and never matches.
function isPortalRequestBell(meta) {
  return meta.doneWhen === 'request_answered' && !!uuidOrNull(meta.requestId) && !!uuidOrNull(meta.customerId);
}
// Any portal chat hand-off that asks for a customer answer (`doneWhen: 'customer_answered'`) and names
// its customer. The confirmed-email-change bell (`portal-chat-email-change:`, `doneWhen: 'email_changed'`)
// has another prefix and another promise: the account change is its answer, so it never matches.
function isAnswerableChat(meta) {
  return meta.doneWhen === 'customer_answered' && !!uuidOrNull(meta.customerId);
}

// A re-service request bell (notification-triggers.js reservice_self_booked)
// is about its booked visit: done once that visit is completed, cancelled or
// gone. Its emitter re-raises the same per-visit key only while the visit is
// open and new (reservice-public.js ringReserviceBooked), so a retire never
// fights it.
function reserviceVisitClosed(s) {
  if (!s.refs.visitId) return null;
  if (!s.visit) return 'Visit is gone';
  return CLOSED_VISIT_STATUSES.has(String(s.visit.status)) ? 'Visit is closed' : null;
}

// A phone-booking rain notice (call-booking-rain-flag.js) is about ONE visit
// at the date and start it was booked for: done once that visit is closed or
// gone, was moved off that date or start (the forecast it quoted no longer
// describes the visit), or its date has passed. Its emitter raises it once
// per visit and never again, so a retire never fights it.
function callBookingRainSettled(s) {
  if (!s.refs.visitId) return null;
  if (!s.visit) return 'Visit is gone';
  if (CLOSED_VISIT_STATUSES.has(String(s.visit.status))) return 'Visit is closed';
  const day = String(s.visit.service_date || '');
  const bookedDay = String(s.meta.scheduled_date || '');
  const bookedStart = String(s.meta.window_start || '').slice(0, 5);
  if (DATE_RE.test(bookedDay) && day !== bookedDay) return 'Visit was moved';
  if (bookedStart && String(s.visit.window_start || '').slice(0, 5) !== bookedStart) return 'Visit was moved';
  return DATE_RE.test(day) && day < s.todayET ? 'Visit date has passed' : null;
}

// A bounced-email alert (email-bounce-rescue.js sendSuggestionEmail, doneWhen 'bounced_email_replaced';
// owner 2026-11-03: a hand-fixed email left the alert open with a stale guess) is done once its owner's
// record holds a different valid address in the field that bounced, and no email field on the record is
// the bounced address (email-equivalence.js bouncedEmailReplaced, the Triage bounce card's rule too). An
// owner gone, or the field emptied, keeps it: nobody has a working address yet.
function bouncedEmailFixed(s) {
  const b = s.bounce;
  if (!b?.record) return null;
  const { bouncedEmailReplaced } = require('../utils/email-equivalence');
  const replaced = bouncedEmailReplaced({ replacement: b.record[b.ref.field], onFile: Object.values(b.record), bounced: [b.ref.bouncedEmail] });
  return replaced ? 'Email on file was changed' : null;
}

// A last-name suggestion (call-last-name-lookup.js: one bell per customer who
// gave a first name on a call) is about that customer's missing last name:
// done once the customer has a non-blank last name, or is gone (deleted or
// soft-deleted). A live customer with a blank last name keeps it. The emitter
// raises it once per customer and never again, so a retire never fights it; a
// name blanked again inside the re-arm window puts the bell back. A bell naming
// no usable customer id is never judged.
function lastNameSaved(s) {
  if (!s.refs.nameCustomerId) return null;
  if (!s.customer) return 'Customer is gone';
  return String(s.customer.last_name ?? '').trim() ? 'Last name was saved' : null;
}

// ---- Customer-contact bells ---------------------
// Each rule reads `s.contact`, the witnesses admin-alert-contact-witnesses.js
// loaded for the row; a row with none (its subject could not be identified, or
// the load failed) is never judged. Only events AFTER the bundle's anchor count
// (the text, call or email the bell is about). Reasons are plain words.
const contactAfter = (c, at) => !!at && new Date(at).getTime() > c.anchor.getTime();

// A text (notification-triggers.js sms_reply): closed once the Messages
// "needs a reply" reader (loadPendingSmsConversations) no longer counts the
// sender's conversation. The reader already counts a person's text and a
// person's call after the text as answers, and a courtesy text as needing none;
// the reason only names which, from the same witnesses (the reader also counts
// the texting assistant's reply as an answer, which has no witness of its own
// here, hence the plain last reason).
// A SHARED phone (another customer is tied to the number) is the exception: the
// reader judges by phone alone and cannot say whom a reply reached, so its verdict
// is not used. The bell closes only on this customer's own evidence by customer id
// (a person's reply to them, a person's call with them), loaded as textAt / backAt /
// inAt, an email or estimate sent to them, or a staff action; nothing else, and never "no reply needed".
function textAnswered(s) {
  const c = s.contact;
  if (!c) return null;
  if (c.ownAlert) return 'Its follow-up has its own alert';
  // An email or an estimate names its own customer, so either answers a shared phone's text too (owner 2026-12-24).
  const action = staffActionAnswer(c) || writtenAnswer(c) || (c.quote ? 'Estimate was sent' : null);
  if (c.shared) {
    if (contactAfter(c, c.textAt)) return 'Answered by text';
    if (contactAfter(c, c.backAt) || contactAfter(c, c.inAt)) return 'Answered by a call';
    return action;
  }
  if (c.pending !== false) return action;
  if (contactAfter(c, c.textAt)) return 'Answered by text';
  if (contactAfter(c, c.backAt) || contactAfter(c, c.inAt)) return 'Answered by a call';
  // Before the plain fallback so the reason names the action.
  if (action) return action;
  return 'Answered, or no reply needed';
}

// A person's email, or their message in the customer's portal, after the bell's event.
function writtenAnswer(c) {
  if (contactAfter(c, c.replyAt)) return 'Answered by email';
  return contactAfter(c, c.portalAt) ? 'Answered in the portal' : null;
}

// A staff action for the text's customer after the text ("Stuck Alert Fixes" F1: a visit a person
// booked in the admin, or a payment a person recorded, within 24 hours, by customer id).
let staffActionReasons;
function staffActionAnswer(c) {
  if (!c.staffActionKind || !contactAfter(c, c.staffActionAt)) return null;
  staffActionReasons ||= require('./sms-staff-action-answers').STAFF_ACTION_REASONS;
  return staffActionReasons[c.staffActionKind] || null;
}

// A voicemail callback request: a person called back and
// spoke with them, the customer called in and a person answered, a person's
// text, email or portal message reached them, a visit was booked, or a quote was handed off.
function callerReached(s) {
  const c = s.contact;
  if (!c) return null;
  if (contactAfter(c, c.backAt)) return 'A person called back';
  if (contactAfter(c, c.inAt)) return 'A person answered their call';
  if (contactAfter(c, c.textAt)) return 'Answered by text';
  const written = writtenAnswer(c);
  if (written) return written;
  if (contactAfter(c, c.visitAt)) return 'A visit was booked';
  return c.quote ? 'Estimate was sent' : null;
}

// The bell's customer had a visit move after it on the same Eastern day: En route pressed, arrived or completed (owner
// 2026-12-27: "en route should clear voicemail alerts too"). The reason is the missed-call lane's wording for the same
// fact. Voicemail and promise-chaser bells only.
let visitUnderwayResolution;
function visitWentAhead(s) {
  const c = s.contact;
  if (!c || !contactAfter(c, c.visitMovedAt)) return null;
  visitUnderwayResolution ||= require('./missed-call-bell').VISIT_UNDERWAY_RESOLUTION;
  return visitUnderwayResolution;
}

// The Communications Voicemail tab's other ways a voicemail is done (owner 2026-12-21): Mark done on its call, or
// the caller's later call the AI answered. voicemail-callback-reminder.js reached() reads the same two.
function voicemailTabDone(c) {
  if (!c) return null;
  if (c.voicemailDoneAt) return 'Marked done in Voicemail';
  return contactAfter(c, c.aiInAt) ? 'The AI answered their call' : null;
}

// A voicemail callback request: any contact witness first (callerReached), the Voicemail tab, else the visit.
function voicemailAnswered(s) {
  return callerReached(s) || voicemailTabDone(s.contact) || visitWentAhead(s);
}

// An email from a customer: a person's reply in its Gmail thread, else the
// same witnesses as a call (owner 2026-09-28: a text or call back closes an
// email ask).
function emailAnswered(s) {
  const c = s.contact;
  if (!c) return null;
  return contactAfter(c, c.replyAt) ? 'Answered by email' : callerReached(s);
}

// Terminal email-extraction failure alert: only closes when a person directly
// replied in that failed email's Gmail thread (never on unrelated customer calls/texts).
function emailThreadReplied(s) {
  const c = s.contact;
  if (!c) return null;
  return contactAfter(c, c.replyAt) ? 'Answered by email' : null;
}

// A new lead a person reached after the bell, by any channel (personContactReason): the
// part of the new-lead class the contact witnesses answer (its other reasons are
// newLeadMovedOn's).
function leadContacted(s) {
  return s.contact && s.lead && personContactReason(s.contact) ? 'Lead was contacted' : null;
}

// The first fact, in order, that a person reached the customer after the bell's anchor: a call back, an
// answered call, a text, a Gmail send, a portal message. The reasons are plain words (they become the bell's resolution).
function personContactReason(c) {
  if (contactAfter(c, c.backAt)) return 'A person called back';
  if (contactAfter(c, c.inAt)) return 'A person answered their call';
  if (contactAfter(c, c.textAt)) return 'Answered by text';
  return writtenAnswer(c);
}
// A portal chat hand-off (owner 2026-10-31: "a chat item closes itself
// when someone texts, calls or emails that customer after the request"): a person called back, answered
// the customer's call, texted or emailed that customer after the bell's latest event (the witnesses'
// anchor, bellEventAt). It is portalItemAnswered below. No visit or estimate reason here: the add-a-service
// chat keeps its estimate rule beside it.
// A current or past customer's quote-form bell (lead-webhook.js ringCustomerQuoteFormAlert,
// GATE_CURRENT_CUSTOMER_QUOTE_TEXT): closed once a person reached that customer after the latest form, by the shared
// customer-kind witnesses (personContactReason). A booked visit or a quote alone never closes it: a customer's own plan
// books visits by itself.
function customerQuoteFormAnswered(s) {
  return s.contact ? personContactReason(s.contact) : null;
}
// The same contact for a portal request bell.
function portalItemAnswered(s) {
  const c = s.contact;
  const reason = c ? personContactReason(c) : null;
  return reason || null;
}

// A promise-chaser bell ("called back — we still owe"): closed once a person got in touch after it rang, or the
// customer's visit moved that day, En route included (owner 2026-12-27: "a missed call alert should clear ... emails,
// text messages, whatever ... en route needs to count"). The promise itself stays open on the Promises list.
function chasedCallerReached(s) {
  return (s.contact && personContactReason(s.contact)) || visitWentAhead(s);
}

// Non-assessment live bookings per customer (latest created_at) — used by
// estimate_email_accepted auto-close so a free Waves Assessment never closes
// an email-acceptance alert, while a booked paid job closes it.
async function paidBookedVisitsByCustomer(conn, customerIds) {
  if (!customerIds.length) return new Map();
  const { excludeAssessmentBookings } = require('./assessment-booking');
  const booked = await excludeAssessmentBookings(
    whereLiveBooking(conn('scheduled_services').leftJoin('services', 'services.id', 'scheduled_services.service_id').whereIn('scheduled_services.customer_id', customerIds), 'scheduled_services'),
    'scheduled_services',
    'services',
  ).groupBy('scheduled_services.customer_id').select('scheduled_services.customer_id').max('scheduled_services.created_at as latest_created_at');
  return new Map(booked.map((r) => [String(r.customer_id), r.latest_created_at]));
}

function estimateEndedReason(row) {
  if (row.accepted_at || row.status === 'accepted') return 'Estimate was accepted';
  if (row.status === 'declined') return 'Estimate was declined';
  return row.archived_at ? 'Estimate was archived' : null;
}

const bellMetaValue = (meta, key) => meta.payload?.[key] ?? meta[key];

const isEstimateEmailAcceptedBell = (row, meta) => row?.category === 'estimate' && (meta?.triggerKey === 'estimate_email_accepted' || meta?.doneWhen === 'estimate_email_accepted_handled');

async function loadEstimateEmailAcceptances(rows, data, conn) {
  const bells = rows.map((row) => ({ row, meta: parseMeta(row.metadata) }))
    .filter(({ row, meta }) => isEstimateEmailAcceptedBell(row, meta));
  if (!bells.length) return;
  const pick = (key) => [...new Set(bells.map(({ meta }) => uuidOrNull(bellMetaValue(meta, key))).filter(Boolean))];
  const estimateIds = pick('estimateId');
  const estimates = estimateIds.length ? await conn('estimates').whereIn('id', estimateIds).select('id', 'accepted_at', 'status', 'archived_at') : [];
  const estimateEnded = new Map(estimates.map((r) => [String(r.id), estimateEndedReason(r)]).filter(([, reason]) => reason));
  const booked = await paidBookedVisitsByCustomer(conn, pick('customerId'));
  for (const { row, meta } of bells) {
    const ended = estimateEnded.get(String(uuidOrNull(bellMetaValue(meta, 'estimateId')) || ''));
    if (ended) { data.bookingMovedOn.set(String(row.id), ended); continue; }
    const visitAt = booked.get(String(uuidOrNull(bellMetaValue(meta, 'customerId')) || ''));
    const bellAt = bellMetaValue(meta, 'receivedAt') || row.created_at;
    if (visitAt && bellAt && new Date(visitAt).getTime() > new Date(bellAt).getTime()) {
      data.bookingMovedOn.set(String(row.id), 'A job was booked');
    }
  }
}

// An unfinished-booking bell: finished once the estimate was accepted, declined or
// archived, or a visit was booked for the customer after the drop-off (loadUnfinishedBookings, bookingBoundaryAt).
// A person's contact after the drop-off closes it too, by the portal request class's contactRule (portalItemAnswered).
function unfinishedBookingSettled(s) {
  return isUnfinishedBookingBell(s.meta) ? s.bookingMovedOn : null;
}

function estimateEmailAcceptedSettled(s) {
  return isEstimateEmailAcceptedBell(s.row, s.meta) ? s.bookingMovedOn : null;
}

// A text-note bell (sms-operational-actions.js recordMessageOperations, doneWhen 'text_note_checked'; owner
// 2026-11-02, option B: closes by itself once someone answered the customer AND a visit for them was done).
// Both facts are judged only after the bell. Answered = a person's text that reached the customer, a call a
// person made or took, or a person's email (personContactReason: the shared customer-kind witnesses). The
// visit is the shared completed-visit witness (noteVisitDoneAt, by customer id). A booking, a quote, read
// state or a bare call row is never evidence.
function textNoteSettled(s) {
  const c = s.contact;
  if (!c || !s.noteVisitDoneAt || !personContactReason(c)) return null;
  return contactAfter(c, s.noteVisitDoneAt) ? 'Answered, and a visit after the text is done' : null;
}

// What closing a portal item bell also settles: its request row, resolved quietly with the reason as the
// admin note (portal-inbox.js; no customer email). Failing here never undoes the bell's close.
// The request is resolved only if nobody touched it after the bell's ask (askedAtOf: the ask, not a re-ring's
// bumped created_at): a refreshed request is a newer revision, with a bell of its own.
function resolveRequestOf(bell, note) {
  const meta = parseMeta(bell.metadata);
  return require('./portal-inbox').resolveRequestQuietly(uuidOrNull(meta.requestId), uuidOrNull(meta.customerId), note, { notAfter: askedAtOf(bell, meta) });
}

function resolveChatOf(bell, note) {
  const meta = parseMeta(bell.metadata);
  if (['complaint', 'cancellation'].includes(String(meta.topic || '').toLowerCase())) return Promise.resolve(0);
  return require('./portal-inbox').resolveChatQuietly(uuidOrNull(meta.escalationId), uuidOrNull(meta.customerId), note, { notAfter: bellEventAt(bell) });
}

// A lead_contacted Leads bell: the emitters promise "done when
// the lead is contacted" and nothing closed it. Judged only by what came AFTER the bell
// (its latest event, bellEventAt: created_at or the last ringing refresh's rungAt): a person reached the lead (the
// lead contact kind's witnesses, as the class's contact rule), a live top-level visit was booked for the lead's customer,
// or an estimate was handed off (loadLeadHandoffs). A lead row that is gone is unknown.
const LEAD_CONTACTED = 'lead_contacted';
function leadContactedMovedOn(s) {
  if (!s.lead || !s.eventAt) return null;
  if (s.leadBookedAt && new Date(s.leadBookedAt).getTime() > s.eventAt.getTime()) return 'A visit was booked';
  return s.quoteHandedOff ? 'Estimate was sent' : null;
}

// An estimator call bell (CALL_QUOTE_CLASS): settled once a quote reached the call's customer or lead, or a live visit
// was booked for them, after the call started (loadCallQuoteMovedOn). Nothing else: not read_at, not a call row, not a
// lead's status.
// A live call's next step is also done once every promise we made on that call is kept (owner 2026-12-27).
// Another alert about the same call, or the same customer's next call, says the same thing: one per problem.
const liveCallNextStepSettled = (s) => {
  const settled = callQuoteSettled(s);
  if (settled || s.callQuoteUnknown || !s.call) return settled;
  if (s.call.promisesKept) return 'Everything promised on the call was done';
  return s.call.covered ? 'Covered by a newer alert for this customer' : null;
};
// "Step in on an upset caller" is about the call while it is live.
const liveCallOver = (s) => (s.call?.ended ? 'The call ended' : null);
const callQuoteSettled = (s) => {
  if (s.callQuoteUnknown) return null;
  if (s.meta?.partialDeliveryPending === true) {
    const ended = settledSmsEstimateReason(s.estimate);
    if (ended) return ended;
  }
  return s.callQuoteReason;
};
const smsQuoteSettled = (s) => (s.smsQuoteUnknown ? null : s.smsQuoteReason);

// A technician's held estimate (tech-estimate-office-bell.js, doneWhen `estimate_sent_or_closed`): the office had to check it
// before it went out. The fact judged is the office's release, not delivery: the tool never sends a held estimate and no
// automatic sender selects a tool draft, so only an office send finishes one. Done = that send finished (`sent_at`, or the
// status it settles on), or the estimate is closed: accepted, declined, expired, archived, or gone. A send that is only
// queued (`scheduled`), in flight (`sending`) or failed (`send_failed`) keeps the bell: the retirement is final, and the
// estimate has not gone.
const RELEASED_STATUSES = new Set(['sent', 'viewed']);
const ESTIMATE_ENDED = new Map([['declined', 'Estimate was declined'], ['expired', 'Estimate expired']]);
function techEstimateChecked(s) {
  if (!s.refs.estimateId) return null;
  const e = s.estimate;
  if (!e) return 'Estimate was removed';
  const status = String(e.status || '').toLowerCase();
  if (e.archived_at) return 'Estimate was archived';
  if (e.accepted_at || status === 'accepted') return 'Estimate was accepted';
  if (ESTIMATE_ENDED.has(status)) return ESTIMATE_ENDED.get(status);
  // A bell to send it again names the send before it (tech-estimate-office-bell.js), and waits for a later one.
  const sentBefore = Number(String(s.meta.dedupeKey).split(':')[2]);
  if (new Date(e.sent_at) <= sentBefore) return null;
  return e.sent_at || RELEASED_STATUSES.has(status) ? 'Estimate was sent' : null;
}

function termiteHotAnswered(s) {
  const c = s.contact;
  if (!c) return null;
  const viewRaw = s.estimate?.last_viewed_at || s.estimate?.viewed_at || null;
  const viewMs = viewRaw ? new Date(viewRaw).getTime() : NaN;
  const anchorMs = c.anchor ? new Date(c.anchor).getTime() : NaN;
  const effective = Number.isFinite(viewMs) && (!Number.isFinite(anchorMs) || viewMs > anchorMs)
    ? { ...c, anchor: new Date(viewMs) }
    : c;
  return personContactReason(effective) || null;
}

function termiteHotClosed(s) {
  if (!s.refs.estimateId) return null;
  const e = s.estimate;
  if (!e) return 'Estimate was removed';
  const status = String(e.status || '').toLowerCase();
  if (e.archived_at) return 'Estimate was archived';
  if (e.accepted_at || status === 'accepted') return 'Estimate was accepted';
  if (status === 'declined') return 'Estimate was declined';
  if (status === 'expired' || (e.expires_at && Number.isFinite(new Date(e.expires_at).getTime()) && new Date(e.expires_at).getTime() <= Date.now())) {
    return 'Estimate expired';
  }
  return null;
}

// An auto-dispatch needs-person conflict notice (needs-person-notice.js): closes
// mid-day when the visit is gone, closed, moved off the conflict date, or cleared
// of its arrival window, instead of waiting for the 4:10 AM dispatch run.
function needsPersonConflictSettled(s) {
  const { dateOnlyString } = require('../utils/date-only');
  const conflictDate = dateOnlyString(s.meta?.scheduledDate);
  if (!DATE_RE.test(String(conflictDate || '')) || !s.refs?.visitId) return null;
  if (!s.visit) return 'Visit is gone';
  if (!['pending', 'confirmed'].includes(String(s.visit.status || ''))) return 'Visit is no longer pending or confirmed';
  if (dateOnlyString(s.visit.service_date) !== conflictDate) return 'Visit moved off the conflict date';
  if (s.visit.window_start == null) return 'Visit no longer has an arrival window';
  return null;
}

async function retireNeedsPersonNoticeTitle(bell) {
  const { RESOLVED_TITLE } = require('./auto-dispatch/needs-person-notice');
  await db('notifications')
    .where({ id: bell.id, recipient_type: 'admin', done_by: 'relevance' })
    .whereNotNull('done_at')
    .whereRaw("COALESCE(title, '') <> ?", [RESOLVED_TITLE])
    .update({
      title: RESOLVED_TITLE,
      body: 'This visit moved, was fixed or is no longer on that date.',
      detail: null,
    });
}

// Alert classes: category (+ dedupeKey prefix, looked up in each emitter) → a
// rule returning null while the alert is still relevant, else a short reason.
const CLASSES = [
  { // twilio-webhook.js notifyInboundOptOut — one alert per opt-out text; closes on the customer's own START.
    key: 'sms_opt_out', categories: ['inbound_sms'], prefix: smsConsent.OPT_OUT_PREFIX, doneWhen: 'opt_out_reviewed', rule: smsConsent.optOutSettled, rearm: false,
  },
  { // messaging/unclear-wrong-number.js — one alert per kept text; closes once the number is suppressed.
    key: 'sms_wrong_number', categories: ['inbound_sms'], prefix: smsConsent.WRONG_NUMBER_PREFIX, doneWhen: 'wrong_number_checked', rule: smsConsent.wrongNumberSettled, rearm: false,
  },
  { // payment-method-consents.js refuseDeferredConsentRecording — one bell per intent
    key: 'consent_version_stale', categories: ['billing'], prefix: CONSENT_STALE_PREFIX, rule: consentReauthorized,
  },
  { // emitter removed in #5223; unread rows remain. Only the visit itself settles it.
    key: 'stale_visit', categories: ['alert'], prefix: 'stale-visit:', rule: staleVisitSettled,
  },
  { // admin-dispatch.js applySeriesMoveEffects — one card per move
    key: 'series_move', categories: ['schedule_conflict'], match: (meta) => !!meta.seriesMoveId, rule: seriesMoveMovedOn,
  },
  { // auto-dispatch/needs-person-notice.js — one bell per visit and conflict date
    key: 'auto_dispatch_needs_person', categories: ['schedule_conflict'], prefix: 'auto-dispatch-needs-person:', rule: needsPersonConflictSettled, onRetired: retireNeedsPersonNoticeTitle, rearm: false,
  },
  { // call-recording-processor.js — phone-booked schedule overlap alert (owner ruling 2026-12-07).
    key: 'call_booking_overlap', categories: ['schedule'],
    match: (meta) => require('./admin-alert-schedule-relevance').isCallBookingOverlapBell(meta),
    rule: (s) => require('./admin-alert-schedule-relevance').callBookingOverlapSettled(s),
    narrow: (cq) => cq.whereRaw("jsonb_typeof(metadata->'conflicting_visit_ids') = 'array' AND jsonb_array_length(metadata->'conflicting_visit_ids') > 0"),
  },
  { // estimate-public.js — accepted estimate waiting on office scheduling (owner ruling 2026-12-07).
    key: 'accepted_estimate_visit_booked', categories: ['estimate'], doneWhen: 'visit_booked',
    match: (meta) => require('./admin-alert-schedule-relevance').isAcceptedVisitBookedBell(meta),
    rule: (s) => require('./admin-alert-schedule-relevance').acceptedVisitBookedSettled(s),
    narrow: (cq) => cq.whereRaw("COALESCE(metadata->>'source', '') <> 'estimate_first_visit_request'"),
  },
  { // estimate-public.js: an accept with nothing left to do. Closes a day after it rang, once nothing is left to schedule.
    key: 'accepted_estimate_notice', categories: ['estimate'], triggerKey: 'estimate_accepted', doneWhen: 'already_done',
    match: (meta) => require('./admin-alert-schedule-relevance').isAcceptedNoticeBell(meta),
    rule: (s) => require('./admin-alert-schedule-relevance').acceptedNoticeSettled(s), rearm: false,
  },
  { // reschedule-follow-up.js: a customer's words from the reschedule page, or one who left it without moving the visit.
    // Closes with the visit, or on a person's contact with that customer after it.
    key: 'reschedule_page', categories: ['ops_digest'], prefix: 'owner-alert:reschedule-',
    match: (meta) => require('./admin-alert-schedule-relevance').isReschedulePageBell(meta),
    rule: (s) => require('./admin-alert-schedule-relevance').reschedulePageSettled(s), contact: 'customer', contactRule: portalItemAnswered, rearm: false,
  },
  { // notification-triggers.js new_lead — the intake bell, one event per
    // submission, no dedupe key. A direct notifyAdmin('new_lead') (a repeat
    // submission filed as a duplicate, an email follow-up's new draft) is
    // fresh work about a lead already on file, never judged.
    key: 'new_lead', categories: ['new_lead'], match: (meta, row) => meta.triggerKey === 'new_lead' && !!refsFromRow(row).leadId, rule: newLeadMovedOn,
    // Also "Lead was contacted" (a person reached them after the bell).
    contact: 'lead', contactRule: leadContacted,
  },
  { // public-quote.js quote_wizard — one intake bell per newly created calculator
    // lead (createdLead: true, never a repeat duplicate or email follow-up draft).
    // Closes on real quote handoff / customer acceptance, live booking, or human contact.
    key: 'quote_wizard_new_lead', categories: ['new_lead'],
    match: isQuoteWizardNewLeadBell,
    rule: quoteWizardNewLeadMovedOn,
    contact: 'lead', contactRule: leadContacted,
    narrow: (cq) => cq
      .whereRaw("metadata->>'triggerKey' IS NULL")
      .whereRaw("metadata->>'createdLead' = 'true'")
      .whereRaw("metadata->>'duplicateOfLeadId' IS NULL"),
  },
  { // public-quote.js repeat calculator submission filed as a duplicate: stays open on
    // bare status='duplicate' so the repeat request is preserved, and closes once a person
    // contacts the lead, hands off a quote, books a visit, or explicitly closes it after the bell.
    key: 'duplicate_quote_wizard_lead', categories: ['new_lead'],
    match: isDuplicateQuoteWizardBell,
    rule: quoteWizardNewLeadMovedOn,
    contact: 'lead', contactRule: leadContacted,
    rearm: false,
    narrow: (cq) => cq
      .whereRaw("metadata->>'triggerKey' IS NULL")
      .whereRaw("COALESCE(metadata->>'duplicateOfLeadId', '') <> ''"),
  },
  { // notification-triggers.js relay_hot_lead — urgent phone-assistant callback page.
    // Closes on a person's callback/answered call/text, quote handoff, booking, or explicit lead close.
    key: 'relay_hot_lead', categories: ['new_lead'], prefix: RELAY_HOT_LEAD_PREFIX,
    triggerKey: 'relay_hot_lead', doneWhen: 'urgent_caller_called_back',
    rule: relayHotLeadSettled, contact: 'lead', contactRule: relayHotLeadAnswered,
    rearm: false,
  },
  { // estimate-clarify-asks.js — missing-address clarifying text drafted for approval.
    // Closes once the draft leaves pending or the lead is explicitly closed/quoted/booked.
    key: 'estimate_clarify', categories: ['lead'], prefix: ESTIMATE_CLARIFY_PREFIX,
    match: (meta) => meta.estimate_clarify === true && !!uuidOrNull(meta.draftId),
    rule: estimateClarifySettled,
    rearm: false,
  },
  { // visit-promises.js alertUnsavedVisitPromiseMarks — one bell per visit,
    // raised again (same key) only while a mark is still unsaved.
    key: 'promise_marks', categories: ['alert'], prefix: 'visit-promise-marks:', rule: promiseMarksSettled,
  },
  { // promise-chaser-bell.js — one bell per promise and call day
    key: 'promise_chaser', categories: ['missed_call'], prefix: 'promise_chaser:', match: (meta) => meta.triggerKey === 'promise_chaser', rule: chasedPromiseClosed,
    contact: 'customer', contactRule: chasedCallerReached, rearm: false,
  },
  { // reservice-public.js ringReserviceBooked — one bell per self-booked visit
    key: 'reservice_booked', categories: ['schedule'], prefix: 'reservice-booked:', match: (meta) => meta.triggerKey === 'reservice_self_booked', rule: reserviceVisitClosed,
  },
  { // call-booking-rain-flag.js — one notice per phone-booked visit
    key: 'call_booking_rain', categories: ['schedule'], prefix: 'call-booking-rain:', rule: callBookingRainSettled,
  },
  { // station-placement.js — one notice per install visit whose station plan needs a person to know
    key: 'station_placement', categories: ['schedule'], prefix: 'station-placement:', rule: reserviceVisitClosed,
  },
  { // call-last-name-lookup.js — one suggestion per customer
    key: 'call_last_name_suggestion', categories: ['customer'], prefix: SUGGESTION_KEY_PREFIX, rule: lastNameSaved,
  },
  { // tech-estimate-office-bell.js — one bell per technician estimate held for the office; the bell dedupes on the key
    // for good (no dedupeOpenOnly), so a retirement is final and the estimate never rings again.
    key: 'tech_estimate_office_first', categories: ['estimate'], prefix: TECH_ESTIMATE_PREFIX, doneWhen: 'estimate_sent_or_closed',
    match: (meta) => meta.doneWhen === 'estimate_sent_or_closed', rule: techEstimateChecked, rearm: false,
  },
  { // email-bounce-rescue.js sendSuggestionEmail — a fresh row per examined bounce, never refreshed on a key.
    // Its fallback bell (suggestionFallbackBell) keeps a stable dedupeKey, so that one stays a person's to close.
    key: 'email_bounce_fix', categories: ['ops_digest'], doneWhen: BOUNCE_DONE_WHEN,
    match: (meta) => meta.doneWhen === BOUNCE_DONE_WHEN && meta.opsKey === 'email-bounce-rescue', rule: bouncedEmailFixed,
  },
  { // ai-assistant/assistant.js notifyTeamOfEscalation — one bell per hand-off
    key: 'portal_chat_add_service', categories: ['alert'], prefix: PORTAL_CHAT_PREFIX, match: isAddServiceChat, rule: addServiceQuoted,
    // Also closed by a person's contact after the bell.
    contact: 'customer', contactRule: portalItemAnswered,
    onRetired: (bell, reason) => resolveChatOf(bell, reason),
  },
  { // the same hand-off for every other topic: closed only by a person's contact (add_service matched above)
    key: 'portal_chat_answered', categories: ['alert'], prefix: PORTAL_CHAT_PREFIX, match: isAnswerableChat,
    contact: 'customer', contactRule: portalItemAnswered,
    onRetired: (bell, reason) => resolveChatOf(bell, reason),
  },
  { // requests.js POST /api/requests — a customer's request from the app. Closed by a
    // person's contact with that customer after the bell, like a chat hand-off; its request row is resolved quietly.
    key: 'portal_request_answered', categories: ['service'], doneWhen: 'request_answered', match: isPortalRequestBell,
    contact: 'customer', contactRule: portalItemAnswered,
    onRetired: (bell, reason) => resolveRequestOf(bell, reason),
  },
  { // estimate-change-request.js — a customer's call request on an estimate (owner 2026-12-22). Closed by a person's
    // contact with that customer after the bell, like a portal request; its request row closes with it.
    key: 'estimate_call_request', categories: ['estimate_change_request'],
    match: (meta, row) => isCallRequestBell(row, meta) && !!uuidOrNull(meta.requestId) && !!uuidOrNull(meta.customerId),
    narrow: (cq) => cq.whereRaw(CALL_REQUEST_BELL_SQL),
    contact: 'customer', contactRule: portalItemAnswered,
    onRetired: (bell) => require('./portal-inbox').closeCallRequestsOfDoneAlerts([bell.id]),
    onPutBack: (bell) => require('./portal-inbox').reopenCallRequestsOfAlerts([bell.id]),
  },
  { // notification-triggers.js bundle_quote_requested — an add-service request. Closed by
    // an estimate handed to that customer after the bell; its request row is resolved quietly as "Estimate sent".
    key: 'portal_add_service_request', categories: ['estimate'], triggerKey: BUNDLE_QUOTE_TRIGGER, match: isBundleRequestBell,
    rule: addServiceQuoted,
    onRetired: (bell, reason) => resolveRequestOf(bell, reason === CUSTOMER_LEFT ? reason : 'Estimate sent'),
  },
  { // wdo-positive-finding-alert.js — one bell per closed WDO with visible WDO evidence and no recent termite quote.
    // Dedupes permanently on its project key, so retirement is final once a termite estimate is handed off.
    key: 'wdo_positive_finding', categories: ['estimate'], prefix: WDO_POSITIVE_FINDING_PREFIX, doneWhen: 'termite_estimate_sent',
    match: isWdoPositiveFindingBell, rule: wdoPositiveFindingQuoted, rearm: false,
  },
  { // termite-quote-rescue-alerts.js — stale unsent termite/WDO draft >= 24h; settles on send/close.
    key: 'termite_draft_stale', categories: ['estimate'], prefix: 'termite-draft-stale:', doneWhen: 'termite_draft_resolved',
    rule: techEstimateChecked, rearm: false,
  },
  { // termite-quote-rescue-alerts.js — viewed 2+ times with 0 follow-up; settles on quote close or person contact.
    key: 'termite_hot_unfollowed', categories: ['estimate'], prefix: 'termite-quote-hot-unfollowed:', doneWhen: 'termite_hot_quote_followed_up',
    rule: termiteHotClosed, contact: 'customer', contactRule: termiteHotAnswered, rearm: false,
  },
  { // estimate-email-acceptance.js — customer accepted their one open estimate by email.
    // Closes when the estimate is accepted, declined, archived, or a paid job is booked.
    key: 'estimate_email_accepted', categories: ['estimate'], triggerKey: 'estimate_email_accepted', doneWhen: 'estimate_email_accepted_handled',
    rule: estimateEmailAcceptedSettled, rearm: false,
  },
  { // portal-unfinished-bookings.js — a customer opened the card step of an estimate our office sent and left.
    // Closed by a person's contact with that customer after the drop-off (an estimate with no customer on file by the
    // phone in the bell), or when the estimate ended or a visit was booked.
    key: 'portal_unfinished_booking', categories: ['alert'], prefix: UNFINISHED_BOOKING_PREFIX, doneWhen: 'customer_answered',
    // Only the bell that promises an answer to the customer: the class's doneWhen, checked like the request class's.
    match: (meta) => meta.doneWhen === 'customer_answered',
    rule: unfinishedBookingSettled, contact: 'customer', contactRule: portalItemAnswered,
  },
  { // estimator-engine/index.js notify — the call's quote bells ("Quote promised on call", "AI estimate draft needs
    // review", the commercial scaffold), one per call. Nothing closed them when the quote went out (owner 2026-11-09).
    // Judged from the call's start; `narrow` keeps the candidate query off the other Leads bells.
    // `inActivity`: the "estimate already open" one is written to the Activity list, and closes there too (owner 2026-12-30).
    key: CALL_QUOTE_CLASS, categories: ['lead'], match: isCallQuoteBell, rule: callQuoteSettled, inActivity: true,
    narrow: (cq) => cq.whereRaw("metadata->>'estimator_engine' = 'true'").whereRaw("COALESCE(metadata->>'callSid', '') <> ''"),
  },
  { // estimator-engine/index.js notify — text-origin quote/draft bells (smsThreadKey, no callSid; owner 2026-12-02).
    // Closes once the estimate ended, a quote reached that customer, or a live top-level visit was booked after the bell.
    key: SMS_QUOTE_CLASS, categories: ['lead'], match: isSmsQuoteBell, rule: smsQuoteSettled,
    narrow: (cq) => cq.whereRaw("metadata->>'estimator_engine' = 'true'")
      .whereRaw("COALESCE(metadata->>'callSid', '') = ''")
      .whereRaw("COALESCE(metadata->>'smsThreadKey', '') LIKE 'sms:%'"),
  },
  { // live-call-early-summary.js alertOfficeCall — staff call next-step bell (owner 2026-12-02).
    // Closes on booking or quote handoff after call start, or once every promise of the call is kept (never mere "answered").
    key: LIVE_CALL_NEXT_STEP_CLASS, categories: ['live_call_next_step'], prefix: LIVE_CALL_NEXT_STEP_PREFIX,
    match: isLiveCallNextStepBell, rule: liveCallNextStepSettled,
  },
  { // live-call-upset-alert.js raiseAlert — one bell per call, once.
    key: 'live_call_upset', categories: ['live_call_upset'], prefix: LIVE_CALL_UPSET_PREFIX, rule: liveCallOver, rearm: false,
  },
  { // lead-webhook.js ringRepeatFormAlert — it dedupes on OPEN rows only, so a
    // retirement ends the episode and the lead's next form rings a fresh row.
    // Final, like the promise chaser's: a put-back would stand beside that row.
    key: 'lead_repeat_form', categories: ['lead'], prefix: REPEAT_FORM_PREFIX, rule: repeatFormSettled, contact: 'customer', contactRule: repeatFormContacted, rearm: false,
  },
  { // lead-webhook.js ringCustomerQuoteFormAlert (GATE_CURRENT_CUSTOMER_QUOTE_TEXT): a current or past customer sent
    // the quote form. Open-only dedupe like the repeat form's, so a retirement ends the episode and the next form rings
    // a fresh row; its boundary is the latest form (BELL_EVENT_CLASSES)..
    key: 'customer_quote_form', categories: ['lead'], prefix: CUSTOMER_QUOTE_FORM_PREFIX, contact: 'customer',
    contactRule: customerQuoteFormAnswered, rearm: false,
  },
  // Customer-initiated contact bells (owner 2026-10-24), keyed by the emitter's trigger.
  { // notification-triggers.js sms_reply. A known sender's texts share ONE row
    // (sms-thread:<customer>) that a new text rewrites, bumps and rings again,
    // which also clears the done fields and the retired stamp (notification-
    // service mergeRefreshMetadata), so a text after a close always rings. An
    // unknown sender's bell (a row per 4-hour window, sms-reply:<sid>) is NOT
    // judged (contactRefs returns null): a second text inside the window raises
    // no new row, so no anchor can stand for its latest text.
    key: 'inbound_sms', categories: ['inbound_sms'], triggerKey: 'sms_reply', contact: 'sms', contactRule: textAnswered,
  },
  { // twilio-webhook.js: a number with no customer record texting a website or van-wrap line rings a new_lead
    // row with no lead record (sms-reply-alert-delivery.js ringTrackingLineTextBell: one row per sender that each
    // new text rewrites; one row per text before 2026-11-04). The row names the text it shows (?message=<sid>), so
    // it is judged like a known sender's thread, by that text's sender number (owner 2026-11-04, "D").
    // rearm: false (owner 2026-12-15 "build recs"): once answered, a later text from that converted customer
    // belongs to their customer sms-thread bell and must never resurrect the old tracking-line new_lead bell.
    key: 'tracking_text', categories: ['new_lead'], triggerKey: 'new_lead', contact: 'sms', contactRule: textAnswered,
    match: (meta, row) => !refsFromRow(row).leadId && Boolean(first(linkParams(row.link).get('message'), parseMeta(meta.payload).twilioSid)),
    rearm: false,
  },
  { // call-recording-processor.js — one bell per voicemail, no dedupe key
    key: 'voicemail_callback', categories: ['voicemail_callback'], triggerKey: 'customer_voicemail_callback', contact: 'voice', contactRule: voicemailAnswered,
  },
  { // call-hold.js raiseVoicemailAlert (GATE_CALL_HOLD): the star-key hold sent the caller to voicemail (dedupeKey
    // call-hold-voicemail:<CallSid>, one bell per call, never refreshed). Judged like a voicemail callback, by the
    // caller's number from the bell's time. Its payload names no call: the held call was answered by a person, and the
    // witnesses count it only until its hold went to voicemail (admin-alert-contact-witnesses.js).
    key: 'hold_voicemail', categories: ['voicemail_callback'], prefix: 'call-hold-voicemail:', contact: 'voice', contactRule: voicemailAnswered,
  },
  { // twilio.js _visitPrefsFor: a visit text was blocked because the property's settings could not be read, so the office
    // contacts the customer (one bell per visit and text). Closes once a person did, like a complaint call.
    key: 'visit_text_blocked', categories: ['appointment'], prefix: 'property-prefs-unreadable:', doneWhen: 'customer_contacted',
    contact: 'customer', contactRule: customerQuoteFormAnswered,
  },
  { // call-wide-net-slot-reply.js: a customer booked by answering 1 or 2 and our confirmation did not go out (one bell per
    // visit). Closes once a person reached the customer.
    key: 'slot_reply_unconfirmed', categories: ['appointment'], prefix: 'slot-reply-unconfirmed:', doneWhen: 'customer_contacted',
    contact: 'customer', contactRule: customerQuoteFormAnswered,
  },
  { // call-recording-processor.js keepComplaintCallAlert: a known customer's call got the final label complaint_escalated
    // (dedupeKey call-complaint:<call id>, one bell per call, never refreshed, so created_at is its boundary). Closes once a
    // person reached that customer after the bell (customerQuoteFormAnswered: personContactReason, the customer kind's
    // witnesses). A booked visit or a sent estimate alone never closes it.
    key: 'call_complaint', categories: ['customer'], prefix: 'call-complaint:', contact: 'customer',
    contactRule: customerQuoteFormAnswered,
  },
  // Missed calls (customer_missed_call) are NOT here: missed-call-bell.js owns them
  // (retireCalledBackMissedCalls, every 2 minutes, one owner), and it judges the
  // same contact facts. The promise chaser, repeat caller
  // and Sandy hand-off bells share the category and keep their own owners.
  { // email-sync.js ringCustomerEmailBell — one bell per email
    key: 'inbound_email', categories: ['inbound_email'], triggerKey: 'customer_email_received', contact: 'email', contactRule: emailAnswered,
  },
  { // email-operational-actions.js recordFailedAttempt — terminal extraction retry failure (owner 2026-12-02).
    // Closes only when a person directly replied in that failed email's Gmail thread.
    key: 'email_operational_exception', categories: ['alert'], prefix: 'email-operations-failed:',
    triggerKey: 'email_operational_exception', contact: 'email', contactRule: emailThreadReplied,
  },
  { // sms-operational-actions.js recordMessageOperations — the SMS reader's "check <name>'s text note" bell,
    // one per text (dedupeKey sms-property-instructions:<sms_log id>, never refreshed, so created_at is its
    // boundary). Closes once a person answered that customer AND a visit for them completed after the bell
    // (owner 2026-11-02, option B). The failure bell (sms-operations-failed:) has no doneWhen and never matches.
    key: TEXT_NOTE_CLASS, categories: ['alert'], prefix: 'sms-property-instructions:', doneWhen: 'text_note_checked',
    match: (meta) => meta.doneWhen === 'text_note_checked', contact: 'customer', contactRule: textNoteSettled,
  },
  // Leads bells that promise `doneWhen: 'lead_contacted'` and name a lead (lead-call-text-followup,
  // lead-call-reply-ring, sms-lead-extraction, lead-unverified-hold, caller-callback-bell; the lead id is in metadata.leadId
  // and the link's ?lead=). The repeat-form alert (same doneWhen) is the lead_repeat_form class above,
  // matched first. A bid-invite Leads bell (doneWhen bid_decided) never matches.
  {
    key: 'lead_contacted', categories: ['lead'], doneWhen: LEAD_CONTACTED, contact: 'lead', rule: leadContactedMovedOn, contactRule: leadContacted,
    match: (meta, row) => meta.doneWhen === LEAD_CONTACTED && !!refsFromRow(row).leadId,
  },
  // attention-bells.js: an estimate viewed, declined or expiring, or a customer who may cancel. A person's call, text or
  // email after the bell closes it here; the estimate's own outcome closes it there. Final (rearm: false).
  ...require('./attention-bell-kinds').CONTACT_CLOSES.map(([prefix, category]) => ({
    key: 'attention_contacted', categories: [category], prefix, contact: 'customer', contactRule: customerQuoteFormAnswered, rearm: false,
  })),
];

// One row's verdict: `reason` closes it now (null = nothing to close). A contact rule is silent when its witnesses
// did not load.
const NONE = Object.freeze({ reason: null });
// Bells about selling to or booking a customer, moot once that customer has left (owner 2026-12-28). Everything else stays
// open after they leave: a message or call to answer, a complaint, money, a payment consent, a visit's own problem, and
// a clarifying text waiting for approval (its draft can move to a newer request while the bell keeps the old lead).
const CUSTOMER_LEFT = 'The customer left';
const MOOT_ONCE_LEFT = new Set(['accepted_estimate_visit_booked', 'reschedule_page', 'new_lead', 'quote_wizard_new_lead', 'duplicate_quote_wizard_lead',
  'tech_estimate_office_first', 'portal_chat_add_service', 'portal_add_service_request',
  'termite_draft_stale', 'termite_hot_unfollowed', 'estimate_email_accepted', 'portal_unfinished_booking', 'lead_repeat_form',
  'customer_quote_form', CALL_QUOTE_CLASS]);

// Which of those bells are about a customer who left after the bell's latest event. A later event is them coming back.
async function loadBellsOfCustomersWhoLeft(rows, data, conn) {
  const asked = rows.filter((row) => MOOT_ONCE_LEFT.has(classify(row)?.key)).map((row) => {
    const { refs, lead, estimate, resolvedLeadCustomer } = resolveRefs(row, data);
    // A quote call's bell may name only its call: whoever that call belongs to, when that is one customer.
    const callers = data.callQuoteSubjects.get(String(row.id))?.customerIds;
    const customerId = callers ? callers.length === 1 && callers[0] : [refs.meta.customerId, resolvedLeadCustomer, lead?.customer_id, estimate?.customer_id].map(uuidOrNull).find(Boolean);
    return { id: String(row.id), customer_id: customerId || null, created_at: bellEventAt(row) };
  });
  const stamped = await require('./customer-stages').loadCustomerLeft(conn, asked);
  data.customerLeft = new Set(stamped.filter((bell) => bell.customer_left_at).map((bell) => bell.id));
}

// A call-back ask is answered by any contact (owner 2026-12-26); every other contact close waits while our text only
// promised a visit, a move, a cancellation or a quote that is not done (owner 2026-12-27, admin-alert-open-promises.js).
const CALLBACK_ASKS = new Set(['voicemail_callback', 'relay_hot_lead', 'hold_voicemail', 'promise_chaser', 'estimate_call_request']);
function judge(cls, s, retiredAt = null) {
  const base = (cls.rule && cls.rule(s)) || (s.customerLeft && MOOT_ONCE_LEFT.has(cls.key) && CUSTOMER_LEFT);
  if (base) return { reason: base };
  if (!cls.contactRule) return NONE;
  if (!CALLBACK_ASKS.has(cls.key) && waitsOnPromise(s.openPromise, retiredAt)) return NONE;
  const reason = cls.contactRule(s);
  // `undo`: a person may put this one back (bell-inbox.js). Not where the close settles a request too.
  return reason ? { reason, undo: !cls.onRetired } : NONE;
}

// The class a row belongs to, or null. Category first, then the emitter's
// dedupeKey prefix / trigger / extra metadata test.
function classify(row) {
  const meta = parseMeta(row.metadata);
  const dedupeKey = String(meta.dedupeKey || '');
  return CLASSES.find((c) => c.categories.includes(row.category)
    && (!c.prefix || dedupeKey.startsWith(c.prefix))
    && (!c.triggerKey || meta.triggerKey === c.triggerKey)
    && (!c.match || c.match(meta, row))) || null;
}

// Open (not done) admin rows this sweep could judge: bell-visible (or of an `inActivity` class), of a class
// in the table, never one already retired (a person who reopened a retired row
// keeps it open: the stamp survives a reopen and a put-back removes it), of any age (a refreshed bell keeps its first created_at, so an age
// cut-off would hide a re-rung one for good). Keyset-paged on id: retiring a
// row removes it from the set, so an offset would skip rows.
function candidateQuery(cursor) {
  const { excludeActivityOnlyFromBell } = require('./notification-service')._private;
  return db('notifications').where({ recipient_type: 'admin' })
    // Open rows, and rows a PERSON (or the quiet fall-off, admin-alert-retention.js) marked done
    // (openToCloser's rule; the fall-off's stamp is not `retired`, so a row it closed stays judgeable): when the
    // subject moves on, the sweep takes the close over so their Reopen can't
    // bring back an obsolete alert. A row any system component closed is left.
    // Bounded to the Recently done window (7 days), the only place a Reopen is
    // offered, so a person-done row is not re-read by every sweep forever.
    .where((q) => q.whereNull('done_at').orWhere((p) => p
      .whereRaw(`COALESCE(${require('./notification-service')._private.REOPENABLE_DONE_BY_SQL}, false)`)
      .whereRaw("done_at >= now() - interval '7 days'")))
    .whereRaw("metadata->'retired' IS NULL")
    .where((q) => {
      for (const c of CLASSES) {
        q.orWhere((cq) => {
          cq.whereIn('category', c.categories);
          if (!c.inActivity) excludeActivityOnlyFromBell(cq);
          if (c.doneWhen) cq.whereRaw("metadata->>'doneWhen' = ?", [c.doneWhen]);
          if (c.prefix) cq.whereRaw("left(COALESCE(metadata->>'dedupeKey', ''), ?) = ?", [c.prefix.length, c.prefix]);
          if (c.triggerKey) cq.whereRaw("metadata->>'triggerKey' = ?", [c.triggerKey]);
          if (c.narrow) c.narrow(cq);
        });
      }
    })
    .modify((q) => { if (cursor) q.where('id', '>', cursor); })
    .orderBy('id', 'asc')
    .limit(PAGE_SIZE)
    .select('id', 'category', 'link', 'metadata', 'created_at', 'done_at', 'done_by');
}

// The row as the batch read it, still: a refresh that rewrote it since is
// left for the next sweep to judge.
const sameRow = (a, b) => a.category === b.category && (a.link || null) === (b.link || null)
  && JSON.stringify(parseMeta(a.metadata)) === JSON.stringify(parseMeta(b.metadata));

// The same predicate as a write condition: the retire lands only on the
// version it judged (category, link and metadata — everything the rule reads),
// never on a bell an emitter refreshed in between.
const sameVersion = (q, row) => q.where('category', row.category)
  .whereRaw('link IS NOT DISTINCT FROM ?', [row.link ?? null])
  .whereRaw('metadata IS NOT DISTINCT FROM ?::jsonb', [row.metadata == null ? null : JSON.stringify(parseMeta(row.metadata))]);

// The bell as it read before this module's stamp.
function unretired(metadata) {
  const { retired: _stamp, ...meta } = parseMeta(metadata);
  return meta;
}

// Judges one row on a fresh read and retires it only if it is still moved on
// and still the version judged, then judges it once more AFTER the write, on
// the bell as it stands then (a quiet refresh rewrites content without
// touching done_at): a change that landed between the read and the write (a
// visit reopened, a lead reopened) puts the bell back — unless a person
// reopened it since, or a refresh rang it again (the emitter's: a ringing
// refresh clears the done fields, so the fence below no longer matches). A check after the write that fails
// is no verdict, so it puts the bell back too; a put-back that fails is
// judged again by the next run's re-arm pass (rearmRelevantAgain). No row
// locks: see the module header. A change after the final judgement is the
// re-arm pass's.
async function retireIfStillMovedOn(row, cls, todayET, now) {
  if (row.done_at) return takeOverPersonDone(row, cls, todayET);
  const current = await db('notifications').where({ id: row.id, recipient_type: 'admin' }).whereNull('done_at')
    .first('id', 'category', 'link', 'metadata', 'created_at');
  if (!current || !sameRow(current, row)) return null;
  const { reason, undo } = judge(cls, subjectFor(current, await loadSubjects([current]), todayET));
  if (!reason) return null;
  // The stamp's `at` IS the done_at this write stores — an explicit
  // millisecond instant, not NOW() (Postgres keeps microseconds, which a JS
  // Date read back would truncate) — so every put-back, now or on a later
  // run, can require that this module's done is still the one on the row.
  const doneAt = new Date(now.getTime());
  const stamp = { by: RETIRED_BY, reason, at: doneAt.toISOString(), ...(undo && { undo }) };
  const [retired] = await sameVersion(db('notifications').where({ id: row.id, recipient_type: 'admin' }).whereNull('done_at'), current)
    .update({
      ...doneState().doneColumns({ by: 'relevance', resolution: reason, at: doneAt, keepExisting: true }),
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ retired: stamp })]),
    })
    .returning(['id']);
  if (!retired) return null;
  const stillOurs = (q) => q.where({ id: row.id, done_at: doneAt }).whereRaw("metadata->'retired'->>'at' = ?", [stamp.at]);
  try {
    const latest = await stillOurs(db('notifications')).first('id', 'category', 'link', 'metadata', 'created_at');
    if (!latest) return null;
    const judged = { ...latest, metadata: unretired(latest.metadata) };
    if (judge(cls, subjectFor(judged, await loadSubjects([judged]), todayET)).reason) {
      await settleAfterRetire(cls, judged, reason);
      return reason;
    }
  } catch (err) {
    logger.warn(`[alert-relevance] notification ${row.id}: the check after retiring failed, putting it back: ${errSummary(err)}`);
  }
  await stillOurs(db('notifications')).update(undone(doneAt));
  return null;
}

// A class that settles more than its bell (the portal request classes also resolve their request row) says
// so in `onRetired`. It runs once the retirement stood its final judgement, and a failure is logged and
// never undoes the close.
async function settleAfterRetire(cls, bell, reason) {
  if (!cls.onRetired) return;
  try {
    await cls.onRetired(bell, reason);
  } catch (err) {
    logger.warn(`[alert-relevance] notification ${bell.id}: the request behind it was not resolved: ${errSummary(err)}`);
  }
}

// Rows this module retired (done, stamped) in the last REARM_DAYS,
// keyset-paged on id.
function retiredQuery(cursor, since) {
  return db('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->'retired'->>'by' = ?", [RETIRED_BY])
    .whereRaw("metadata->'retired'->>'at' > ?", [since])
    .modify((q) => { if (cursor) q.where('id', '>', cursor); })
    .orderBy('id', 'asc')
    .limit(PAGE_SIZE)
    .select('id', 'category', 'link', 'metadata', 'read_at', 'created_at');
}

// A row a person already marked done whose subject has moved on: the sweep
// takes the close over (done_by 'relevance'), fenced on that person's done_by
// still being the one on the row. Their done time, read and resolution stand.
// No retired stamp: the row is already out of the bell, so there is nothing
// for the re-arm pass to put back — it only stops a stale Reopen.
async function takeOverPersonDone(row, cls, todayET) {
  // The exact completion and content judged: done_at at full precision (text,
  // microseconds) plus category / link / metadata. A refresh and a newer Done
  // in between never match, so only the close that was judged is taken over.
  const current = await db('notifications').where({ id: row.id, recipient_type: 'admin', done_by: row.done_by })
    .whereNotNull('done_at').first('id', 'category', 'link', 'metadata', 'created_at', db.raw('done_at::text AS done_at_token'));
  if (!current || !sameRow(current, row)) return null;
  const reason = judge(cls, subjectFor(current, await loadSubjects([current]), todayET)).reason;
  if (!reason) return null;
  const exact = (q, by) => sameVersion(q.where({ id: row.id, recipient_type: 'admin', done_by: by })
    .whereRaw('done_at = ?::timestamptz', [current.done_at_token]), current);
  const updated = await exact(db('notifications'), row.done_by).update({ done_by: 'relevance', resolution: db.raw('COALESCE(resolution, ?)', [reason]) });
  if (!updated) return null;
  // Judged once more after the write, like a retire: a subject that came back
  // in between hands the close back to the person (their Reopen returns).
  let stillMovedOn = false;
  try {
    stillMovedOn = !!judge(cls, subjectFor(current, await loadSubjects([current]), todayET)).reason;
  } catch (err) {
    logger.warn(`[alert-relevance] notification ${row.id}: the check after a takeover failed, handing it back: ${errSummary(err)}`);
  }
  if (!stillMovedOn) {
    await exact(db('notifications'), 'relevance').update({ done_by: row.done_by });
    return null;
  }
  // Not counted as a retire: the row was already out of the bell. The request behind it is settled like any
  // other close: a person's Done on the bell did not touch it.
  await settleAfterRetire(cls, current, reason);
  logger.info(`[alert-relevance] notification ${row.id}: took over a person's Done (${reason})`);
  return null;
}

// The put-back write: not done, no retired stamp, and unread only when the
// read was this module's own (a read at the stamp's instant). A person's own
// read, before or after the retire, stands.
const undone = (ourDone) => ({
  read_at: db.raw('CASE WHEN read_at = ?::timestamptz THEN NULL ELSE read_at END', [ourDone]),
  ...doneState().DONE_CLEARED,
  metadata: db.raw("metadata - 'retired'"),
});

// Puts back one retired row whose subject is relevant again onto exactly the
// version read (category, link, metadata) and only while the row's done is
// still the one this module wrote (the stamp's `at`): a row a person reopened
// is theirs, on this run and every later one. Nothing is pushed. A class that
// settled its request with the bell (`onRetired`) opens it again (`onPutBack`).
async function putBack(row, cls) {
  const ourDone = new Date(parseMeta(row.metadata).retired?.at || NaN);
  if (Number.isNaN(ourDone.getTime())) return 0;
  const back = await sameVersion(db('notifications').where({ id: row.id, recipient_type: 'admin' }), row)
    .where({ done_at: ourDone })
    // A re-arm is news: it also stamps the quiet fall-off's hold (admin-alert-retention.js), so a row older than
    // 72 hours is not closed again right after the put-back. The retire's own after-write put-back (above) is
    // not: that restores the bell exactly as it was.
    .update({ ...undone(ourDone), metadata: db.raw("(metadata - 'retired') || ?::jsonb", [JSON.stringify({ [doneState().QUIET_HOLD_KEY]: new Date().toISOString() })]) });
  if (back && cls.onPutBack) await cls.onPutBack(row);
  return back;
}

// The emitters in the table are one-shot: a booking cancelled or a visit or
// lead reopened raises nothing. So each run judges again what this module
// retired in the last REARM_DAYS, on the bell as it read before the stamp,
// and puts back any row whose rule no longer holds. Also the
// retry for a retire whose put-back failed. A retirement older than that is
// final: a subject that comes back weeks later is a new event, not this bell.
// Walked across runs like the retire pass (resumeAfter below): a run that
// stops at the page cap leaves where it stopped, so rows past it are reached
// by the next run instead of waiting behind the same first pages.
let rearmResumeAfter = null;

async function rearmRelevantAgain(now, todayET) {
  const since = new Date(now.getTime() - REARM_DAYS * 24 * 60 * 60 * 1000).toISOString();
  let rearmed = 0;
  let cursor = rearmResumeAfter;
  rearmResumeAfter = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await retiredQuery(cursor, since);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    if (rows.length === PAGE_SIZE && page === MAX_PAGES - 1) rearmResumeAfter = cursor;
    const judged = rows.map((row) => ({ row, bell: { ...row, metadata: unretired(row.metadata) } }));
    const data = await loadSubjects(judged.map((j) => j.bell));
    for (const { row, bell } of judged) {
      try {
        const cls = classify(bell);
        if (!cls || cls.rearm === false) continue;
        const subject = subjectFor(bell, data, todayET);
        // Witnesses that failed to load are no verdict: leave the row as it is.
        if (cls.contact && subject.contactUnknown) continue;
        if ([CALL_QUOTE_CLASS, LIVE_CALL_NEXT_STEP_CLASS].includes(cls.key) && subject.callQuoteUnknown) continue;
        if (cls.key === SMS_QUOTE_CLASS && subject.smsQuoteUnknown) continue;
        if (judge(cls, subject, new Date(parseMeta(row.metadata).retired.at)).reason) continue;
        rearmed += await putBack(row, cls);
      } catch (err) {
        logger.warn(`[alert-relevance] notification ${row.id} not re-armed: ${errSummary(err)}`);
      }
    }
    if (rows.length < PAGE_SIZE) break;
  }
  return rearmed;
}

// A backlog bigger than one run (MAX_PAGES pages) is walked across runs: a
// run that stops at the cap leaves where it stopped, and the next run
// resumes after it; a run that reaches the end leaves nothing, so the next
// one starts over. In-process: a restart simply starts over.
let resumeAfter = null;

// One row of a batch. The batch read is a first pass: only a row that looks
// moved on pays for the fresh recheck that actually retires it.
async function sweepRow(row, cls, subject, { now, todayET, byClass }) {
  const verdict = judge(cls, subject);
  if (verdict.reason && await retireIfStillMovedOn(row, cls, todayET, now)) byClass[cls.key] = (byClass[cls.key] || 0) + 1;
}

// `clock` (tests): the fresh clock the two lead reminders ask their hours with at each stamp and dispatch; omitted, the
// real time. `now` stays the sweep's own time for everything else.
async function runAdminAlertRelevanceSweep({ now = new Date(), clock } = {}) {
  if (!adminAlertRelevanceLive()) return { skipped: true, reason: 'switch_off' };
  const todayET = etDateString(now);
  // First, so a row put back is judged again by the retire pass below.
  const rearmed = await rearmRelevantAgain(now, todayET);
  const byClass = {};
  let scanned = 0;
  let cursor = resumeAfter;
  resumeAfter = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const rows = await candidateQuery(cursor);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    scanned += rows.length;
    if (rows.length === PAGE_SIZE && page === MAX_PAGES - 1) resumeAfter = cursor;
    const data = await loadSubjects(rows);
    for (const row of rows) {
      try {
        const cls = classify(row);
        if (cls) await sweepRow(row, cls, subjectFor(row, data, todayET), { now, todayET, byClass });
      } catch (err) {
        logger.warn(`[alert-relevance] notification ${row.id} skipped: ${errSummary(err)}`);
      }
    }
    if (rows.length < PAGE_SIZE) break;
  }
  const retired = Object.values(byClass).reduce((a, b) => a + b, 0);
  if (retired) logger.info(`[alert-relevance] retired ${retired} of ${scanned} unread alert(s): ${JSON.stringify(byClass)}`);
  if (rearmed) logger.info(`[alert-relevance] put back ${rearmed} alert(s) whose subject is relevant again`);
  const estimateReRung = await estimateReRingPass(now);
  const bookingsRaised = await unfinishedBookingsPass(now);
  const reminders = await reminderPasses(now, clock);
  return { skipped: false, scanned, retired, byClass, rearmed, ...(estimateReRung ? { estimateReRung } : {}), ...(bookingsRaised ? { bookingsRaised } : {}), ...reminders };
}

// An add-service request still owed its estimate after 2 business days rings once
// more (portal-late-rering.js), whatever a person has said since. After the closes above. A
// failure is logged and never fails the sweep.
async function estimateReRingPass(now) {
  try {
    return (await require('./portal-late-rering').runPortalEstimateRering({ now })).rung;
  } catch (err) {
    logger.warn(`[alert-relevance] the estimate re-ring pass failed: ${errSummary(err)}`);
    return null;
  }
}

// A visitor who started to book and left rings ONE admin bell (portal-unfinished-
// bookings.js). After the re-ring pass, so a bell this run just raised is judged by the next sweep. A failure is logged and never fails the sweep.
async function unfinishedBookingsPass(now) {
  try {
    return (await require('./portal-unfinished-bookings').runPortalUnfinishedBookings({ now })).raised;
  } catch (err) {
    logger.warn(`[alert-relevance] the unfinished-booking pass failed: ${errSummary(err)}`);
    return null;
  }
}

// A lead's call request (a missed press-1 ring, a night call-back bell) still open after one
// business hour sends ONE phone banner (lead-call-reminder.js). After the closes above, so a bell this run just closed
// sends nothing. A failure is logged and never fails the sweep.
async function leadCallReminderPass(now, clock) {
  try {
    return (await require('./lead-call-reminder').runLeadCallReminder({ now, ...(clock ? { clock } : {}) })).reminded || null;
  } catch (err) {
    logger.warn(`[alert-relevance] the lead call reminder pass failed: ${errSummary(err)}`);
    return null;
  }
}

// Voicemail callback reminder (voicemail-callback-reminder.js; owner 2026-12-08): an open voicemail_callback bell
// nobody has returned after 1 business hour (8 AM to 8 PM ET) sends ONE admin-only phone banner. After the closes
// above, so a bell this run just closed sends nothing. A failure is logged and never fails the sweep.
async function voicemailCallbackReminderPass(now, clock) {
  try {
    return (await require('./voicemail-callback-reminder').runVoicemailCallbackReminder({ now, ...(clock ? { clock } : {}) })).reminded || null;
  } catch (err) {
    logger.warn(`[alert-relevance] the voicemail callback reminder pass failed: ${errSummary(err)}`);
    return null;
  }
}

// Held quote draft 30-min reminder (draft-review-reminder.js; owners 2026-12-14 & 2026-12-15): an open
// estimator_engine draft bell or an open new_lead bell with a held/blocked lead_webhook draft still unsent
// after 30 business minutes (Mon-Sat 8 AM-6 PM ET) sends ONE admin-only phone banner. After the closes
// above, so a bell this run just closed sends nothing.
async function draftReviewReminderPass(now, clock) {
  try {
    return (await require('./draft-review-reminder').runDraftReviewReminder({ now, ...(clock ? { clock } : {}) })).reminded || null;
  } catch (err) {
    logger.warn(`[alert-relevance] the draft review reminder pass failed: ${errSummary(err)}`);
    return null;
  }
}

// The reminder passes below, as the fields the sweep's result carries (a pass that sent nothing adds none).
async function reminderPasses(now, clock) {
  const leadAlertsFolded = await leadFoldPass(now);
  const leadCallReminders = await leadCallReminderPass(now, clock);
  const newLeadRealerts = await newLeadRealertPass(now, clock);
  const voicemailCallbackReminders = await voicemailCallbackReminderPass(now, clock);
  const draftReviewReminders = await draftReviewReminderPass(now, clock);
  return {
    ...(leadAlertsFolded ? { leadAlertsFolded } : {}),
    ...(leadCallReminders ? { leadCallReminders } : {}),
    ...(newLeadRealerts ? { newLeadRealerts } : {}),
    ...(voicemailCallbackReminders ? { voicemailCallbackReminders } : {}),
    ...(draftReviewReminders ? { draftReviewReminders } : {}),
  };
}

// One open alert per lead (lead-one-alert.js; owner 2026-12-24). After the closes, before the re-alert that makes the one
// left louder. A failure is logged and never fails the sweep.
async function leadFoldPass(now) {
  try {
    return await require('./lead-one-alert').foldLeadAlerts({ now });
  } catch (err) {
    logger.warn(`[alert-relevance] the lead fold pass failed: ${errSummary(err)}`);
    return null;
  }
}

// New-lead re-alert (new-lead-reminder.js; owner 2026-11-19): an open new-lead or repeat-form bell nobody has reached gets
// ONE more phone push at 15 business minutes (Monday to Saturday, 8 AM to 6 PM ET). No gate: the push goes to admin users
// only. After the closes above, so a bell this run just closed sends nothing. A failure is logged and never fails the sweep.
async function newLeadRealertPass(now, clock) {
  try {
    const out = await require('./new-lead-reminder').runNewLeadReminder({ now, ...(clock ? { clock } : {}) });
    return out.pushed ? { pushed: out.pushed } : null;
  } catch (err) {
    logger.warn(`[alert-relevance] the new-lead re-alert pass failed: ${errSummary(err)}`);
    return null;
  }
}

async function scopedNewLeadCandidateQuery(leadId) {
  const id = uuidOrNull(leadId);
  if (!id) return [];
  return db('notifications')
    .where({ recipient_type: 'admin', category: 'new_lead' })
    .whereNull('done_at')
    .whereRaw("metadata->'retired' IS NULL")
    .whereRaw("(metadata->>'triggerKey' = 'new_lead' OR (metadata->>'triggerKey' IS NULL AND metadata->>'createdLead' = 'true' AND metadata->>'duplicateOfLeadId' IS NULL))")
    .where((q) => {
      q.whereRaw("metadata->'payload'->>'leadId' = ?", [id])
        .orWhereRaw("metadata->>'leadId' = ?", [id])
        .orWhere('link', 'like', `%lead=${id}%`);
    })
    .orderBy('id', 'asc')
    .limit(20)
    .select('id', 'category', 'link', 'metadata', 'created_at', 'done_at', 'done_by');
}

// Scoped immediate relevance pass for one lead's open `new_lead` admin alerts
// (e.g., right after a follow-up call books a visit within a 48h episode).
// Uses the exact same live judgement, fresh recheck, metadata.retired stamp,
// post-write check, kill switch, and automatic re-arming as the sweep.
async function reconcileLeadAlertsNow({ leadId, now = new Date() } = {}) {
  if (!adminAlertRelevanceLive()) return { skipped: true, reason: 'switch_off', retired: 0 };
  const rows = await scopedNewLeadCandidateQuery(leadId);
  if (!rows.length) return { skipped: false, scanned: 0, retired: 0, byClass: {} };
  const todayET = etDateString(now);
  const byClass = {};
  const data = await loadSubjects(rows);
  for (const row of rows) {
    try {
      const cls = classify(row);
      if (cls?.key === 'new_lead' || cls?.key === 'quote_wizard_new_lead') {
        await sweepRow(row, cls, subjectFor(row, data, todayET), { now, todayET, byClass });
      }
    } catch (err) {
      logger.warn(`[alert-relevance] scoped lead alert ${row.id} skipped: ${errSummary(err)}`);
    }
  }
  const retired = Object.values(byClass).reduce((a, b) => a + b, 0);
  return { skipped: false, scanned: rows.length, retired, byClass };
}

module.exports = {
  runAdminAlertRelevanceSweep,
  reconcileLeadAlertsNow,
  quoteAnswered,
  classify,
  loadSubjects,
  subjectFor,
  refsFromRow,
  bellEventAt,
  parseMeta,
  judge,
  whereLiveBooking,
  CLASSES,
  bookedVisitsByCustomer,
};
