/**
 * One-hour follow-up watcher — the fast pager for promises made on calls.
 *
 * Owner rulings (2026-09-26): a promise our staff makes on a call (call the
 * customer back, send a quote, come back with a time) is due within ONE
 * HOUR, counted only between 8:00 AM and 8:00 PM ET — a 7:30 PM promise is
 * due 8:30 AM the next day. The missed list is a rolling 24 hours,
 * regardless of how many items it holds. A callback already listed stays past
 * the 24 hours until someone reaches the person (owner 2026-12-27).
 *
 * Why a separate pager: the daily watchers (call-commitments-watchdog,
 * promised-estimate-watcher, unworked-comms-watcher) all fired on the
 * dropped promises that prompted this, but as once-a-day backlogs of
 * hundreds of rows nobody could act on. This one looks only at promises
 * whose one-hour deadline passed in the last 24 hours.
 *
 * Scope: promises heard on a call that no one has touched (isPagerScope);
 * reviewed work stays with the Owed queue and the daily overdue watchdog.
 *
 * A promise counts as followed up when call-commitments' own fulfillment
 * proof closes it (estimate sent, a returned call that reached the customer,
 * handoff, staff marked done), when staff dismissed or snoozed it, or when
 * the customer shows later activity the proof does not model: a visit
 * booked, a connected call about a quote or scheduling promise (ours to them,
 * or theirs that a person here answered and talked on), an estimate
 * sent to the customer (a quote promise; a callback only by its own call's
 * quote), or a text a staff
 * member sent by hand.
 *
 * Alert: one rolling "missed in the last 24 hours" list (see runInner) —
 * posted fresh when a new miss joins it, rewritten in place when items drop
 * off, retired when it empties. Internal only — nothing here reaches a
 * customer. Read-only except admin notifications and the
 * fulfillment stamps refreshFulfillment already writes.
 *
 * Gates: GATE_FOLLOWUP_SLA_ALERTS (this pager) on top of
 * GATE_CALL_COMMITMENTS (no rows exist without it).
 */

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { askedRequiredLinesForPromise, estimatesCoverAskedLines, ASK_CALL_COLUMNS } = require('./call-estimate-service-match');
const commitments = require('./call-commitments');
const { etDateString, etCalendarDayOf, etParts, formatETTime } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { raiseAdminAlert, composeAdminAlert, breaksAlertRules, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { fitAction, tidyName, shortDateET, redactedWords, listWords, nameOnFileForPhone } = require('./admin-alert-names');
const { stripEmoji } = require('../utils/strip-emoji');
const { agreedTimes } = require('./schedule-visit-proof');
const { answeredTalkSql, numberIsOnePerson } = require('./callback-contact-proof');
const { callStartedAtSql } = require('./sms-pending-conversations');
const { withoutOwnAlerts } = require('./promise-own-alert');
const {
  STAFF_APPROVED_SMS_TYPES, STAFF_CALL_SOURCES, operatorReply, personCallBack, smsDelivered,
  operatorSentSql, smsContactSelects, callContactSelects, connectedOutboundCallSql,
} = require('./staff-contact');

// Same trigger as the overdue watchdog: registered tech-visible, so the
// bell reaches the staff who work the Owed tab. With GATE_TECH_LOGIN_PRIVACY
// on, a technician never sees this list: an alert with no customer is the
// office's (notification-service's privacy rule).
const TRIGGER_KEY = 'call_commitment_overdue';
const SLA_KINDS = Object.freeze(['callback', 'send_estimate', 'schedule_visit']);
const ESTIMATE_SENT_SMS_TYPE = 'estimate_sent';
const SLA_MINUTES = 60;
const DAY_OPEN = '08:00';
const DAY_CLOSE = '20:00';
const WINDOW_MS = 24 * 60 * 60 * 1000;
const SCAN_LIMIT = 200;
// Each rolling-list post is keyed `${ROLLING_KEY}:<posted at>`.
const ROLLING_KEY = 'followup-sla-rolling';

// The SLA clock: the owner's 8 AM–8 PM ET hours (ruling 2026-09-26 — wider
// than the booking day in booking_config), skipping every day the office
// calendar marks closed (holidays, closures: the blackout layers the
// callback cards already honor). The math is callback-cards' staffedDeadline.
const OPEN_CALENDAR = Object.freeze({ start: DAY_OPEN, end: DAY_CLOSE, closed: new Set() });
// Closed days from the oldest promise scanned through the furthest deadline
// staffedDeadline can reach from now (60 days ahead) — today's and future
// closures included, or a closed day would count as staffed time.
async function loadSlaCalendar(conn, from, now = new Date()) {
  const { getBlackoutLayers } = require('./scheduling/blackout-dates');
  const { addETDays } = require('../utils/datetime-et');
  const { dates } = await getBlackoutLayers(etDateString(from), etDateString(addETDays(now, 60)), conn);
  return { start: DAY_OPEN, end: DAY_CLOSE, closed: dates };
}

// The moment a promise made at `promisedAt` is due: SLA_MINUTES of open
// office time after it. Time outside those hours, and closed days, do not
// count.
function followUpDueAt(promisedAt, calendar = OPEN_CALENDAR, minutes = SLA_MINUTES) {
  const t = new Date(promisedAt);
  if (Number.isNaN(t.getTime())) return null;
  return require('./callback-cards').staffedDeadline(t, calendar, minutes);
}

// When the promise stands from: the row for one staff entered by hand; for
// one heard on a call, the moment that call ENDED (call_ended_at, attached
// in runInner) — never its start, or a promise made late in a long call
// would fall due early. The start is only a fallback for a call row that
// could not be read.
function promisedAt(row) {
  const basis = row.source === 'human' ? row.created_at : (row.call_ended_at || row.call_started_at || row.created_at);
  const at = basis ? new Date(basis) : null;
  return at && !Number.isNaN(at.getTime()) ? at : null;
}

// The deadline this pager enforces. A stated time ("call you tomorrow at
// 10") is the promise itself and wins; a snoozed callback waits for its
// snooze, as everywhere else in the Owed queue.
function slaDueAt(row, calendar = OPEN_CALENDAR) {
  // The customer said yes to a time staff texted and no visit exists (withAgreedTimes): booking it is owed from then.
  return row.agreed_at ? followUpDueAt(row.agreed_at, calendar) : promiseDueAt(row, calendar);
}
function promiseDueAt(row, calendar) {
  // A stated time is a DEADLINE only when extraction said so (due_type
  // 'deadline'); otherwise — 'floor' ("send it after the inspection"), or a
  // missing type / human-edited time — it is the earliest moment the work
  // can happen, and the one-hour clock starts there (call-commitments'
  // due_type contract).
  const stated = row.due_at ? new Date(row.due_at) : null;
  const statedOk = stated && !Number.isNaN(stated.getTime());
  let due = statedOk && row.due_type === 'deadline' ? stated : null;
  if (!due) {
    const at = promisedAt(row);
    const from = statedOk && (!at || stated > at) ? stated : at;
    due = from ? followUpDueAt(from, calendar) : null;
  }
  if (!due) return null;
  // Only a live callback card's snooze counts — the Owed queue's own rule
  // (overdueAt / stillOpenIds): after a callback-card rollback a stored
  // snooze postpones nothing.
  const snoozed = row.snoozed_until && require('./callback-cards').enabled() ? new Date(row.snoozed_until) : null;
  return snoozed && snoozed.getTime() > due.getTime() ? snoozed : due;
}

// The pager's scope: a promise heard on a call (AI-detected) that no one
// has touched. Once staff confirm, edit, reopen or dismiss a promise — or
// enter one by hand — someone is on it, and it stays with the Owed queue
// and the daily overdue watchdog, which own reviewed work.
function isPagerScope(r) {
  return !!r && r.party === 'waves' && SLA_KINDS.includes(r.kind) && r.source !== 'human' && !r.human_state;
}

// Rows with `agreed_at` on each promise to schedule a visit whose customer said yes to a time staff offered by text
// while no visit was made for it (schedule-visit-proof.js). Staff texts are no follow-up there: the visit is.
async function withAgreedTimes(conn, rows) {
  const agreed = await agreedTimes(conn, rows.filter((r) => isPagerScope(r) && r.status === 'open' && !r.snoozed_until));
  return agreed.size ? rows.map((r) => (agreed.has(String(r.id)) ? { ...r, agreed_at: agreed.get(String(r.id)) } : r)) : rows;
}

// Which of these the pager must not list: followed up, or a visit the customer agreed to that is booked by now.
async function settledIds(conn, rows) {
  const waiting = rows.filter((r) => r.agreed_at);
  const settled = await followedUpIds(conn, rows.filter((r) => !r.agreed_at));
  const stillAgreed = await agreedTimes(conn, waiting);
  for (const r of waiting) if (!stillAgreed.has(String(r.id))) settled.add(r.id);
  return settled;
}

// Pure: untouched open Waves promises of the SLA kinds whose deadline passed
// within the last 24 hours.
function selectMissed(rows, { now = new Date(), calendar = OPEN_CALENDAR } = {}) {
  const floor = now.getTime() - WINDOW_MS;
  return (rows || [])
    .filter((r) => isPagerScope(r) && r.status === 'open' && !isInternalTestCustomerId(r.customer_id))
    .map((r) => ({ ...r, sla_due_at: slaDueAt(r, calendar) }))
    .filter((r) => r.sla_due_at && r.sla_due_at.getTime() <= now.getTime() && r.sla_due_at.getTime() > floor)
    .sort((a, b) => a.sla_due_at - b.sla_due_at);
}

// Customer activity after the promise that the fulfillment proof does not
// model: a visit booked, a person's call that reached the customer (on any
// SLA kind, not only callbacks), or a person's text that was delivered.
// Automated calls and texts (collections, reminders, confirmations) never
// count as a follow-up.
// The caller's number on the promise's call: the dialed number on an
// outbound call, the caller ID on an inbound one.
// The call-commitments digits rule (phoneDigits / phoneWhere), so the pager
// and the fulfillment proof always agree on which numbers match.
function phoneKey(value) {
  return commitments.phoneDigits(value) || null;
}

function contactPhone(row) {
  return String(row.direction || '').startsWith('outbound') ? row.to_phone : row.from_phone;
}

// Where evidence may start: after the promise's call ENDED (promisedAt) —
// a text sent mid-call is not a follow-up. Pager rows are untouched, so no
// staff renewal can move this boundary.
// Which of these promises show follow-up the proof does not close on its
// own, in a few queries however many rows (the check also runs under the publishing
// lock): a booking someone made, a call that reached the customer, a call in a
// person answered, or a text a staff member typed. Evidence counts only after the promise's call ENDED
// (promisedAt) and is matched by customer — or, for a caller with no
// customer record yet, by the number the promise was made on.
// Evidence for a promise counts from when it became actionable: the call's
// end, or — for a floor (or untyped) stated time — that later time, so
// unrelated activity before "after the inspection" never keeps it.
function evidenceFrom(r) {
  const at = promisedAt(r);
  const stated = r.due_at && r.due_type !== 'deadline' ? new Date(r.due_at) : null;
  return stated && !Number.isNaN(stated.getTime()) && (!at || stated > at) ? stated : at;
}

// A WAVES promise staff RE-OPENED or edited moves the evidence boundary
// forward to that renewal (call-commitments' own resolveFulfillment rule):
// the record that kept the promise before is not proof it was kept again.
// This pager's own candidates never carry a human_state (isPagerScope
// excludes them — reviewed work stays with the Owed queue), so this stays
// a no-op for every row the pager itself passes in regardless of kind; it
// matters for another caller (the promise-chaser bell) that reuses this
// evidence check on a promise staff have since touched — including a
// send_estimate / schedule_visit promise, not only a callback (Codex #5019
// r12 P1: a lead texted BEFORE a reopen, then calling back AFTER it, was
// wrongly read as already kept by that stale pre-renewal text, since this
// function skipped the renewal check entirely for those kinds even though
// obligationRenewedAt itself already supports them). No kind filter here
// at all now — obligationRenewedAt is the single source of truth for which
// kinds/party/human_state combinations it renews, so this never duplicates
// (or drifts from) that decision.
// A lookup failure here PROPAGATES rather than reading as "no renewal" —
// every caller of followedUpIds already wraps it in its own fail-closed
// .catch (unproven evidence must never count as fulfillment, here specifically:
// old evidence from BEFORE a reopen must never count as kept AFTER it). Both
// existing callers already treat a thrown followedUpIds as "unverified, hold
// for retry" (runFollowUpSlaWatcher's own .catch, promise-chaser-bell's).
async function renewedFloors(conn, rows) {
  const floors = new Map();
  for (const r of rows || []) {
    const renewed = await commitments.obligationRenewedAt(conn, r);
    if (renewed) floors.set(String(r.id), renewed);
  }
  return floors;
}

// The stated time of a scheduling promise is usually the appointment itself
// ("I'll put you on the schedule for around 3"), and its booking always
// comes before it: a visit booked after the call FOR exactly that slot — the
// stated ET day, arriving at the stated minute — is the promised appointment
// and keeps the promise early. Every other early booking waits for the
// stated time: an unrelated visit ("schedule it after the 2 PM inspection"),
// or any booking on another kind of promise (booking Thursday's inspection
// does not send the quote promised after it). A booking linked to the call
// itself is the fulfillment proof's to close (visit_booked_from_this_call).
// The stated slot ({ day, minute } in ET), or null when there is none to wait for.
function appointmentSlot(r) {
  if (r.kind !== 'schedule_visit') return null;
  const since = evidenceFrom(r);
  const at = promisedAt(r);
  if (!since || !at || since.getTime() <= at.getTime()) return null;
  const { hour, minute } = etParts(since);
  return { day: etDateString(since), minute: hour * 60 + minute };
}

// A TIME column's HH:MM[:SS] as minutes past midnight (NaN when unreadable).
function minuteOfDay(time) {
  const [h, m] = String(time).split(':').map(Number);
  return h * 60 + m;
}

// The promise as the evidence checks read it: its evidence floor, with any
// staff renewal moving it forward. A renewal floor applies to every alertable
// SLA kind, not only callbacks (Codex #5019 r11/r12 P2/P1), including
// schedule_visit, which also carries its own appointment slot. The two
// matching paths (`since`, and the exact-slot booking check) each carry the
// renewal forward in their own terms — `since` directly, `slotFloor` — so a
// schedule_visit reopened after an earlier matching-slot booking is never
// read as already kept by that stale booking (Codex #5019 r13 P1).
function scopePromise(r, renewedAt) {
  const base = evidenceFrom(r);
  const since = renewedAt && (!base || renewedAt.getTime() > base.getTime()) ? renewedAt : base;
  const promised = promisedAt(r);
  // The exact-slot booking match counts from the call's end — or a renewal,
  // whichever is LATER — never from evidenceFrom's own separately-stated
  // floor ("send it after the inspection"): booking the promised slot IS the
  // fulfillment, but a booking from before staff reopened the promise is not
  // fulfillment for the reopened one. appointmentSlot itself never returns
  // non-null without a valid promisedAt, so `slot` implies `promised`.
  const slotFloor = renewedAt && promised && renewedAt.getTime() > promised.getTime() ? renewedAt : promised;
  return { r, since, slotFloor, slot: appointmentSlot(r), phone: r.customer_id ? null : phoneKey(contactPhone(r)),
    // The number the promise was made on, for a LINKED caller too: only the
    // estimate_sent witness may match an unowned (customer_id NULL) text by it.
    callerPhone: phoneKey(contactPhone(r)) };
}

const createdAfter = (rec, since) => new Date(rec.created_at).getTime() > since.getTime();
// Whose record this is: the promise's customer, or — for a caller with no
// customer record when the promise was made — the number it was made on.
const belongsTo = (rec, x) => (x.r.customer_id ? String(rec.customer_id) === String(x.r.customer_id)
  : phoneKey(rec.to_phone) === x.phone);

// A caller with no customer record when the promise was made is usually
// linked (or created) by the very follow-up that keeps it, so their later
// calls and texts match by number whether or not they carry a customer now.
// Numbers match however they were written (9415550123, +19415550123,
// (941) 555-0123) — call-commitments' phoneWhere rule, batched.
const byContact = (qb, { customerIds, phones }) => qb.where(function contact() {
  if (customerIds.length) this.whereIn('customer_id', customerIds);
  if (phones.length) commitments.phoneWhereAny(this, 'to_phone', phones, { or: true });
});

// A booking someone made — never a visit the system generated on its own
// (the nightly series top-up, a booking's seeded follow-ups) and never one
// later cancelled (the proof's own rule). A booking made for a caller with no
// customer record lands under the customer that number belongs to by then.
async function bookedVisits(conn, scoped, { customerIds, phones }, bookedFloor) {
  const phoneCustomers = phones.length ? await commitments.phoneWhereAny(conn('customers'), 'phone', phones).select('id', 'phone') : [];
  const customersByPhone = new Map();
  for (const c of phoneCustomers) {
    const k = phoneKey(c.phone);
    customersByPhone.set(k, [...(customersByPhone.get(k) || []), String(c.id)]);
  }
  const visitCustomerIds = [...new Set([...customerIds.map(String), ...phoneCustomers.map((c) => String(c.id))])];
  const visits = visitCustomerIds.length ? await conn('scheduled_services').whereIn('customer_id', visitCustomerIds)
    .where('created_at', '>', bookedFloor).whereNull('recurring_parent_id').whereNull('parent_service_id')
    .whereNotIn('status', ['cancelled', 'canceled']).select('customer_id', 'created_at', 'scheduled_date', 'window_start') : [];
  const visitFor = (v, x) => (x.r.customer_id ? String(v.customer_id) === String(x.r.customer_id)
    : (customersByPhone.get(x.phone) || []).includes(String(v.customer_id)));
  return (x) => visits.some((v) => visitFor(v, x) && (createdAfter(v, x.since)
    || (!!x.slot && !!v.scheduled_date && !!v.window_start && createdAfter(v, x.slotFloor)
      && etCalendarDayOf(v.scheduled_date) === x.slot.day && minuteOfDay(v.window_start) === x.slot.minute)));
}

// A call a person placed that reached the customer: the proof's bar for a
// returned callback (staff-contact.js personCallBack: a staff-bridge source,
// a live conversation in the reviewed extraction, a card call's customer leg
// completed at 60 s or more), applied to every SLA kind; never an automated
// outbound call, never a voice-relay sandbox call.
async function staffCalls(conn, contact, floor) {
  return (await byContact(conn('call_log'), contact)
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b))
    .whereRaw("direction LIKE 'outbound%'").whereIn('source', STAFF_CALL_SOURCES).where('created_at', '>', floor)
    // The proof's two connected-call arms: a callback-card bridge whose
    // customer leg completed (>= 60 s, affirmatively not voicemail), or an
    // ordinary outbound call — no card link — whose own duration is >= 60 s.
    .where(function connected() {
      this.where(function cardLeg() {
        this.whereRaw("metadata->'customer_leg'->>'status' = 'completed'")
          .whereRaw("CASE WHEN metadata->'customer_leg'->>'duration_seconds' ~ '^[0-9]+$' THEN (metadata->'customer_leg'->>'duration_seconds')::numeric >= 60 ELSE FALSE END")
          .where('v2_extraction_status', 'valid')
          .whereRaw("ai_extraction_enriched->'meta'->>'is_voicemail' = 'false'");
      }).orWhere(function ordinary() {
        this.whereRaw("metadata->>'relatedCommitmentId' IS NULL AND COALESCE(metadata->>'callback_policy', '') <> 'card'")
          .whereRaw(connectedOutboundCallSql());
      });
    })
    .select('id', 'customer_id', 'to_phone', 'created_at', ...callContactSelects(conn))).filter(personCallBack);
}

// A call IN on which a person here talked with the caller, by the same bar as a returned callback's
// (callback-contact-proof.js answeredTalkSql: a minute of recorded talk; never a voicemail, a missed call or one
// the AI answered). It counts for every SLA kind, as our own call out does (Dec 27: a caller waiting on a tenant
// rang back, talked to us for eight minutes, and the bell still said we owed a time to come out). What is still
// owed after that talk is a promise of THAT call. Dated by when the call started. A caller with no customer record
// is matched by number only when the number is one person's.
async function answeredTalks(conn, { customerIds, phones }, floor) {
  const started = callStartedAtSql();
  const talks = await conn('call_log')
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b))
    .where(function caller() {
      if (customerIds.length) this.whereIn('customer_id', customerIds);
      if (phones.length) commitments.phoneWhereAny(this, 'from_phone', phones, { or: true });
    })
    .whereRaw(answeredTalkSql()).where('created_at', '>', floor)
    .select('id', 'customer_id', 'from_phone', conn.raw(`${started} as created_at`));
  const onePerson = new Set();
  for (const phone of new Set(talks.map((t) => phoneKey(t.from_phone)))) {
    if (phones.includes(phone) && await numberIsOnePerson(conn, phone)) onePerson.add(phone);
  }
  return (x) => talks.some((t) => t.id !== x.r.call_log_id && createdAfter(t, x.since)
    && (x.r.customer_id ? String(t.customer_id) === String(x.r.customer_id)
      : phoneKey(t.from_phone) === x.phone && onePerson.has(x.phone)));
}

// The delivered texts that can keep a promise, in one read: a text a person
// sent that reached the customer (the proof's rule — staff-contact.js
// operatorReply + smsDelivered: the composer's stamp, the sending admin or a
// staff-approved draft, and a delivered text; a bare 'manual' type is reused
// by automated senders and a queued text reached no one yet), plus the
// estimate's own delivery text (sms_log 'estimate_sent'), which keeps a quote
// promise only. An estimate sent while unowned (parked on a lead) logs that
// text with no customer_id (admin-estimates), so a linked quote promise would
// never select it by customer: it also matches an UNOWNED row by the number
// the promise was made on, in this same query.
async function deliveredTexts(conn, scoped, contact, floor) {
  const unownedPhones = [...new Set(scoped.filter((x) => x.r.customer_id && x.r.kind === 'send_estimate' && x.callerPhone).map((x) => x.callerPhone))];
  const smsContact = (qb) => qb.where(function smsContactClause() {
    if (contact.customerIds.length) this.whereIn('customer_id', contact.customerIds);
    if (contact.phones.length) commitments.phoneWhereAny(this, 'to_phone', contact.phones, { or: true });
    if (unownedPhones.length) {
      this.orWhere(function unownedEstimateText() {
        this.whereNull('customer_id').where('message_type', ESTIMATE_SENT_SMS_TYPE);
        commitments.phoneWhereAny(this, 'to_phone', unownedPhones);
      });
    }
  });
  const texts = (await require('./messaging/review-ask-reservation').excludeUnresolvedSendReservations(smsContact(conn('sms_log')))
    .whereRaw("direction LIKE 'out%'").where('created_at', '>', floor)
    .where(function personSent() {
      this.whereRaw(operatorSentSql('sms_log')).orWhereIn('message_type', STAFF_APPROVED_SMS_TYPES)
        .orWhere('message_type', ESTIMATE_SENT_SMS_TYPE);
    })
    .whereIn('status', ['sent', 'delivered'])
    .select('customer_id', 'to_phone', 'created_at', 'status', 'message_type', 'from_phone', ...smsContactSelects(conn)))
    .filter((t) => smsDelivered(t));
  return { personTexts: texts.filter(operatorReply), estimateTexts: texts.filter((t) => t.message_type === ESTIMATE_SENT_SMS_TYPE) };
}

// A quote delivered to the customer rather than linked to this call: the
// canonical proof records it as an association hint on the promise
// (fulfillment kind estimate_sent, status still open) — its ownership rules
// (customer FK, lead mirror, caller phone) are the Owed queue's own.
async function quoteHintIds(conn, scoped) {
  const done = new Set();
  const quoteIds = scoped.filter((x) => x.r.kind === 'send_estimate').map((x) => x.r.id);
  const hints = await conn('call_commitments').whereIn('id', quoteIds).select('id', 'fulfillment');
  const sinceById = new Map(scoped.map((x) => [String(x.r.id), x.since]));
  for (const h of hints) {
    const f = typeof h.fulfillment === 'string' ? JSON.parse(h.fulfillment) : h.fulfillment;
    // The same evidence boundary as every other kind of evidence: a quote
    // sent before a floor time ("after the inspection") does not keep it.
    const matched = new Date(f?.matched_at || 0).getTime();
    if (f?.kind === 'estimate_sent' && matched > (sinceById.get(String(h.id))?.getTime() ?? Infinity)) done.add(h.id);
  }
  return done;
}

// A quote promise staff confirmed, edited or typed has a human verdict, which
// refreshFulfillment never rewrites — so its stored hint is never populated,
// and a quote sent after the review would read as still owed. Look the
// delivery up live for those rows, read-only (the verdict stays the
// office's). A lookup that throws propagates: every caller already treats
// that as unverified, never as kept.
async function reviewedQuoteIds(conn, scoped, alreadyDone) {
  const done = new Set();
  const reviewed = scoped.filter((x) => x.r.kind === 'send_estimate' && x.r.human_state && !alreadyDone.has(x.r.id) && x.r.call_log_id);
  if (!reviewed.length) return done;
  const quoteCalls = await conn('call_log').whereIn('id', [...new Set(reviewed.map((x) => x.r.call_log_id))])
    .select('id', 'twilio_call_sid', 'customer_id', 'from_phone', 'to_phone', 'direction', 'created_at', 'bridged_at', 'duration_seconds', 'metadata');
  const callById = new Map(quoteCalls.map((c) => [String(c.id), c]));
  for (const x of reviewed) {
    const call = callById.get(String(x.r.call_log_id));
    const live = call ? await conn('call_commitments').where({ id: x.r.id }).first() : null;
    const proof = live ? await commitments.resolveFulfillment(conn, live, call) : null;
    if (proof?.kind === 'estimate_sent' && new Date(proof.matched_at || 0).getTime() > x.since.getTime()) done.add(x.r.id);
  }
  return done;
}

// The asked service line of each quote promise, read from the extraction that
// filed it (call-estimate-service-match.askedLinesForPromise), in one query.
async function quoteAsks(conn, scoped) {
  const quotes = scoped.filter((x) => x.r.kind === 'send_estimate' && x.r.call_log_id);
  const asks = new Map();
  if (!quotes.length) return asks;
  const calls = await conn('call_log').whereIn('id', [...new Set(quotes.map((x) => x.r.call_log_id))])
    .modify((b) => require('./voice-agent/relay-protocol').whereNotSandboxCall(b)).select(...ASK_CALL_COLUMNS);
  const byId = new Map(calls.map((c) => [String(c.id), c]));
  for (const x of quotes) asks.set(String(x.r.id), askedRequiredLinesForPromise(x.r, byId.get(String(x.r.call_log_id))));
  return asks;
}

// send_estimate: ANY estimate sent to the customer after the promise ("send me
// the quote" is kept by the quote arriving, linked to this call or not;
// Codex #5543 r3). A linked caller is read through the canonical ownership
// fence (whereEstimateCustomerOwnership: the customer's own rows plus live
// lead-owned ones, never one another lead claims or a deleted lead's), so an
// estimate parked on a lead and sent by email only still counts; an unlinked
// caller matches an unlinked estimate on the caller's phone, or a linked one when
// the number belongs to one person's duplicate records, as estimateSentTo does. The canonical delivery witness (handedOffWithin /
// witnessAt: a real handoff or an acceptance, never a suppressed send's bare
// sent_at) after the evidence boundary `since`.
async function quoteEstimateIds(conn, scoped, asks = new Map()) {
  const done = new Set();
  // Same multi-service coverage check as the fulfillment proof: every asked
  // line must be covered across the post-call estimates handed off to the
  // customer (fail-safe when either side is unclassifiable).
  const covered = (x, candidates) => estimatesCoverAskedLines(asks.get(String(x.r.id)) || [], candidates);
  const quotes = scoped.filter((x) => x.r.kind === 'send_estimate');
  const linked = quotes.filter((x) => x.r.customer_id);
  if (linked.length) {
    // One query for every customer (this can run under the publishing lock):
    // each customer's fence OR'd, the matched owner read back per row.
    const lowest = new Date(Math.min(...linked.map((x) => x.since.getTime())));
    const sent = await commitments.whereEstimateOwnedByAny(commitments.handedOffWithin(conn('estimates'), lowest), linked.map((x) => x.r.customer_id))
      .select(...commitments.HANDOFF_COLS(conn), 'service_interest', 'estimate_data', conn.raw(`${commitments.ESTIMATE_OWNER_SQL} AS owner_customer_id`));
    for (const x of linked) {
      const matching = sent.filter((e) => String(e.owner_customer_id) === String(x.r.customer_id) && commitments.witnessAt(e, x.since));
      if (covered(x, matching)) done.add(x.r.id);
    }
  }
  const unlinked = quotes.filter((x) => x.phone);
  if (!unlinked.length) return done;
  const lowest = new Date(Math.min(...unlinked.map((x) => x.since.getTime())));
  // An UNLINKED estimate on the caller's phone counts. A LINKED one counts only
  // when the number is not truly shared (codex #3738 P1, narrowed 2026-10-21):
  // every live customer record carrying it is one person's duplicate (same
  // name) and the estimate's owner is one of them (sameNameNumberOwners).
  const phones = [...new Set(unlinked.map((x) => x.phone))];
  const safeByPhone = await commitments.sameNameNumberOwners(conn, phones);
  const safeIds = [...new Set([...safeByPhone.values()].flat())];
  const sent = await commitments.handedOffWithin(conn('estimates'), lowest)
    .where((b) => {
      b.where((u) => { u.whereNull('customer_id'); commitments.phoneWhereAny(u, 'customer_phone', phones); });
      if (safeIds.length) b.orWhereIn('customer_id', safeIds);
    })
    .select(...commitments.HANDOFF_COLS(conn), 'customer_id', 'customer_phone', 'service_interest', 'estimate_data');
  const matches = (x, e) => (e.customer_id
    ? (safeByPhone.get(x.phone) || []).includes(String(e.customer_id))
    : phoneKey(e.customer_phone) === x.phone);
  for (const x of unlinked) {
    const matching = sent.filter((e) => matches(x, e) && commitments.witnessAt(e, x.since));
    if (covered(x, matching)) done.add(x.r.id);
  }
  return done;
}

// callback ("call back to discuss the quote"): only the promise call's OWN
// quote — an estimate stamped with that call, or on the lead that call minted
// or linked (commitments.directEstimatesSentAfter, the same direct proof the
// canonical fulfillment uses). An unrelated estimate going out never closes
// "we'll call back with availability" (Codex #5543 r3).
async function callbackOwnQuoteIds(conn, scoped) {
  const callbacks = scoped.filter((x) => x.r.kind === 'callback' && x.r.call_log_id);
  if (!callbacks.length) return new Set();
  const callRows = await conn('call_log').whereIn('id', [...new Set(callbacks.map((x) => x.r.call_log_id))])
    .select('id', 'twilio_call_sid', 'created_at', 'customer_id', 'from_phone', 'to_phone', 'direction');
  const callById = new Map(callRows.map((c) => [String(c.id), c]));
  const probes = callbacks.filter((x) => callById.has(String(x.r.call_log_id))).map((x) => {
    const call = callById.get(String(x.r.call_log_id));
    return { key: String(x.r.id), callId: call.id, twilioCallSid: call.twilio_call_sid, callStartedAt: call.created_at,
      customerId: call.customer_id || x.r.customer_id || null, phone: contactPhone(call), after: x.since };
  });
  return new Set(probes.length ? (await commitments.directEstimatesSentAfter(conn, probes)).keys() : []);
}

// The linked customers a person emailed after the promise, or whose visit moved (En route pressed, arrived, done) later
// that same day (owner 2026-12-27: any form of communication counts, "en route needs to count").
async function emailedOrVisited(conn, scoped) {
  const { personEmailsAfter, visitsMovedAfter } = require('./admin-alert-contact-witnesses');
  const items = scoped.filter((x) => x.r.customer_id).map((x) => ({ id: x.r.id, customerId: String(x.r.customer_id), anchor: x.since }));
  if (!items.length) return new Set();
  return new Set([...(await personEmailsAfter(conn, items)).keys(), ...(await visitsMovedAfter(conn, items)).keys()]);
}

// `renewed`: a caller that already loaded every row's renewal time (a
// Map of id -> Date, promise-chaser-bell) passes it to skip a second
// serial lookup per row.
async function followedUpIds(conn, rows, { renewed: preloaded } = {}) {
  const renewed = preloaded || await renewedFloors(conn, rows);
  // A caller with no customer record is matched by a USABLE number only — an
  // 'anonymous' or client: caller ID normalizes to nothing and gives the row
  // no contact to match on (never a match between two unusable values).
  const scoped = (rows || []).map((r) => scopePromise(r, renewed.get(String(r.id))))
    .filter((x) => x.since && (x.r.customer_id || x.phone));
  const done = new Set();
  if (!scoped.length) return done;
  const floor = new Date(Math.min(...scoped.map((x) => x.since.getTime())));
  // A booking for a scheduling promise's own slot counts from the call's
  // end, or its renewal (slotFloor), whichever is later.
  const bookedFloor = new Date(Math.min(...scoped.map((x) => (x.slot ? x.slotFloor : x.since).getTime())));
  const contact = {
    customerIds: [...new Set(scoped.filter((x) => x.r.customer_id).map((x) => x.r.customer_id))],
    phones: [...new Set(scoped.filter((x) => x.phone).map((x) => x.phone))],
  };
  const visitBooked = await bookedVisits(conn, scoped, contact, bookedFloor);
  const calls = await staffCalls(conn, contact, floor);
  const talkedIn = await answeredTalks(conn, contact, floor);
  const { personTexts, estimateTexts } = await deliveredTexts(conn, scoped, contact, floor);
  const reached = await emailedOrVisited(conn, scoped);
  const asks = await quoteAsks(conn, scoped);
  const hinted = await quoteHintIds(conn, scoped);
  const quoteKept = new Set([...hinted, ...await reviewedQuoteIds(conn, scoped, hinted),
    ...await quoteEstimateIds(conn, scoped, asks), ...await callbackOwnQuoteIds(conn, scoped)]);
  // An estimate text names no estimate, so it cannot be checked for a service
  // line: it counts only when the promise's ask is unknown. Its estimate row
  // (always sent beside it) is what quoteEstimateIds checks (Codex #6344 r2).
  const quoteTextKept = (x) => x.r.kind === 'send_estimate' && !(asks.get(String(x.r.id)) || []).length && estimateTexts.some((t) => (belongsTo(t, x)
    || (!t.customer_id && !!x.callerPhone && phoneKey(t.to_phone) === x.callerPhone)) && createdAfter(t, x.since));
  for (const x of scoped) {
    if (visitBooked(x) || talkedIn(x) || reached.has(x.r.id)
      || calls.some((c) => c.id !== x.r.call_log_id && belongsTo(c, x) && createdAfter(c, x.since))
      || personTexts.some((t) => belongsTo(t, x) && createdAfter(t, x.since))
      || quoteKept.has(x.r.id) || quoteTextKept(x)) done.add(x.r.id);
  }
  return done;
}

// How far back a promise can have been made and still fall due inside the
// window: the 24-hour window plus the longest span one hour of open office
// time can take — the same 60-day horizon staffedDeadline itself supports,
// so no closure run the office calendar can hold hides a current miss.
const LOOKBACK_MS = WINDOW_MS + 60 * 24 * 60 * 60 * 1000;

async function listOpenWaves(now) {
  const all = [];
  const activeSince = new Date(now.getTime() - LOOKBACK_MS);
  // Every page, however many: the list is uncapped, and the read is already
  // bounded to promises that can fall due inside the window (activeSince).
  for (let page = 0; ; page += 1) {
    const rows = await commitments.listOpenCommitments(db, { party: 'waves', limit: SCAN_LIMIT, offset: page * SCAN_LIMIT, includeHints: true, prepare: page === 0, now, activeSince });
    all.push(...commitments.pagerRows(rows));
    if (rows.length < SCAN_LIMIT) break;
  }
  return all;
}

const WHAT = { callback: 'callback', send_estimate: 'quote', schedule_visit: 'time to come out' };

// What the rolling list says (owner 2026-11-04: "bring more clarity to this
// admin notification, make it actionable, instead of numbers we should use
// their name, if available"), by the bell rule (docs/admin-notifications.md):
// a headline that says what to do and for whom, a one-sentence why, and every
// promise in `detail` with who, what to do, when it was promised and due, and
// the promise as the call recorded it.
const AREA = 'Comms';
const PROMISE_WORDS_CHARS = 180;

// A name the bell can show: not blank, not a placeholder ("Unknown",
// "Caller"), and free of anything the alert rule refuses in a headline or why
// (an emoji, a second sentence); else null.
function showableName(...parts) {
  const name = stripEmoji(tidyName(parts.filter(Boolean).join(' ')));
  return name && !commitments.isMissingName(name) && !breaksAlertRules(name) ? name : null;
}

// The name the caller gave on each call (its valid V2 extraction), with the
// organization they named, by call id.
async function spokenNames(callIds) {
  const ids = [...new Set(callIds.filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const calls = await db('call_log').whereIn('id', ids).where('v2_extraction_status', 'valid').select('id',
    db.raw("ai_extraction_enriched #>> '{caller,name_full}' AS name_full"),
    db.raw("ai_extraction_enriched #>> '{caller,first_name}' AS first_name"),
    db.raw("ai_extraction_enriched #>> '{caller,last_name}' AS last_name"),
    db.raw("ai_extraction_enriched #>> '{caller,organization_name}' AS organization_name"),
    db.raw("metadata #>> '{ai_caller_relay,detected}' AS ai_relay_detected"),
    db.raw("metadata #>> '{ai_caller_relay,homeowner_name}' AS ai_relay_homeowner_name"),
    db.raw("metadata #>> '{ai_caller_relay,partner_name}' AS partner_name"));
  const names = new Map();
  for (const c of calls) {
    // A promise to a referral partner is owed to him: he is the one to call back.
    const partner = showableName(c.partner_name);
    if (partner) { names.set(String(c.id), { name: partner, org: null }); continue; }
    if (c.ai_relay_detected === 'true') {
      const relayed = showableName(c.ai_relay_homeowner_name);
      names.set(String(c.id), relayed ? { name: relayed, org: null } : { name: null, org: null, suppressPhoneFallback: true });
      continue;
    }
    const name = showableName(c.name_full) || showableName(c.first_name, c.last_name);
    if (name) names.set(String(c.id), { name, org: showableName(c.organization_name) });
  }
  return names;
}

// Who each listed promise is owed to, by promise id: the linked customer's
// name on file; else the name the caller gave on that call; else, for a
// caller with no customer record, the one person the records on the number
// name (admin-alert-names.js nameOnFileForPhone: customers, then estimates,
// then leads). A promise none of them names keeps its masked
// number (byPerson). Best effort: a failed read names nobody new and never
// fails the tick.
async function namesFor(rows) {
  const names = new Map();
  const unnamed = [];
  for (const r of rows) {
    const onFile = showableName(r.customer_first_name, r.customer_last_name);
    if (onFile) names.set(String(r.id), { name: onFile });
    else unnamed.push(r);
  }
  if (!unnamed.length) return names;
  const spoken = await spokenNames(unnamed.map((r) => r.call_log_id)).catch((err) => {
    logger.warn(`[followup-sla] caller names not read: ${NotificationService.safeErrorSummary(err)}`);
    return new Map();
  });
  const onNumber = new Map();
  for (const r of unnamed) {
    let found = spoken.get(String(r.call_log_id));
    if (found?.suppressPhoneFallback) continue;
    const key = !found && !r.customer_id ? phoneKey(contactPhone(r)) : null;
    if (key) {
      if (!onNumber.has(key)) {
        onNumber.set(key, await nameOnFileForPhone(db, contactPhone(r)).catch((err) => {
          logger.warn(`[followup-sla] name on file not read: ${NotificationService.safeErrorSummary(err)}`);
          return null;
        }));
      }
      const name = showableName(onNumber.get(key));
      found = name ? { name } : null;
    }
    if (found) names.set(String(r.id), found);
  }
  return names;
}

// The listed promises by person, in list order (the oldest due first): one
// person per customer, or per number for a caller with no customer record.
// Each carries the name the bell shows, else the masked number, and its full
// list label, which adds the organization they named.
function byPerson(rows, names) {
  const people = new Map();
  for (const r of rows) {
    const phone = phoneKey(contactPhone(r));
    const key = r.customer_id ? `customer:${r.customer_id}` : (phone ? `phone:${phone}` : `promise:${r.id}`);
    if (!people.has(key)) {
      const known = names.get(String(r.id));
      const name = known?.name || (phone ? `caller ***${phone.slice(-4)}` : 'unknown caller');
      people.set(key, { name, label: known?.org ? `${name} (${known.org})` : name, rows: [] });
    }
    people.get(key).rows.push(r);
  }
  return [...people.values()];
}

// A time as a person says it: "4:04 PM" on the day the list is written,
// "Nov 3, 4:04 PM" before it; null when there is none.
function spokenTime(value, now) {
  const at = value ? new Date(value) : null;
  if (!at || Number.isNaN(at.getTime())) return null;
  const time = formatETTime(at).replace(/\s/g, ' ');
  return etDateString(at) === etDateString(now) ? time : `${shortDateET(at)}, ${time}`;
}

// What to do about each kind of promise: its line in the full list, and the
// headline action that names the person. A promise made for a text or an
// email says so.
const TODO = {
  callback: { line: (how) => `${how.verb} back`, headline: (who, how) => `${how.verb} ${who} back` },
  send_estimate: { line: (how) => `send the quote${how.by}`, headline: (who, how) => `send ${who} the quote${how.by}` },
  schedule_visit: { line: (how) => `send a visit time${how.by}`, headline: (who, how) => `send ${who} a visit time${how.by}` },
};
const HOW = { sms: { verb: 'text', by: ' by text' }, email: { verb: 'email', by: ' by email' } };
const howOf = (r) => HOW[r.channel] || { verb: 'call', by: '' };
const AGREED_TODO = { line: () => 'book the visit; they said yes to a time by text', headline: (who) => `book the visit ${who} agreed to` };
const todoOf = (r) => (r.agreed_at ? AGREED_TODO : TODO[r.kind]);

// The why: the one promise's call and deadline; one person's several
// promises and the first deadline; or, for several people, as many names as
// fit and the oldest deadline.
function whyOf(people, now) {
  const [first] = people;
  const oldest = first.rows[0];
  const due = spokenTime(oldest.sla_due_at, now);
  if (people.length === 1 && first.rows.length === 1) {
    if (oldest.agreed_at) return `They said yes by text at ${spokenTime(oldest.agreed_at, now)}; no visit is booked.`;
    const made = spokenTime(promisedAt(oldest), now);
    return `Promised ${made ? `on the ${made} call` : 'on a call'} and due by ${due}; no follow-up yet.`;
  }
  if (people.length === 1) return `${first.rows.length} promises from calls; the first was due by ${due}, with no follow-up yet.`;
  const names = people.map((p) => p.name);
  for (let shown = names.length; shown >= 1; shown -= 1) {
    const text = `${listWords(names.slice(0, shown), names.length - shown)}; the oldest was due by ${due}.`;
    if (text.length <= MAX_WHY_CHARS) return text;
  }
  return cutAtWord(`${listWords(names.slice(0, 1), names.length - 1)}; the oldest was due by ${due}.`, MAX_WHY_CHARS);
}

// The full list: one entry per promise, grouped by person, with what to do,
// when it was promised and due, and the promise as the call recorded it
// (masked like every bell body, cut at a word).
function detailOf(people, now) {
  const lines = ['Promises made on calls with no follow-up within an hour (8 AM–8 PM):'];
  for (const person of people) {
    for (const r of person.rows) {
      const made = spokenTime(promisedAt(r), now);
      const words = r.description ? cutAtWord(redactedWords(r.description), PROMISE_WORDS_CHARS) : '';
      lines.push(`• ${person.label}: ${todoOf(r).line(howOf(r))} (${made ? `promised ${made}, ` : ''}due ${spokenTime(r.sla_due_at, now)})${words ? `\n  ${words}` : ''}`);
    }
  }
  return lines.join('\n');
}

// The rolling list as an admin alert: composeAdminAlert's spec and the full
// list for `detail` (a fresh post), and the text exactly as a fresh post of it
// is stored (composed, then NotificationService's emoji strip and brevity
// guard) with the alert's own fields (an in-place rewrite).
function listAlert(onList, names, link, now) {
  const people = byPerson(onList, names);
  const [first] = people;
  let action;
  if (people.length === 1 && first.rows.length === 1) {
    const r = first.rows[0];
    const how = howOf(r);
    action = fitAction(AREA, first.name, [(who) => todoOf(r).headline(who, how), (who) => todoOf(r).headline(who, { ...how, by: '' })]);
  } else if (people.length === 1) {
    action = fitAction(AREA, first.name, [(who) => `follow up with ${who}`]);
  } else {
    const others = people.length - 1;
    action = fitAction(AREA, first.name, [
      (who) => `follow up with ${who} + ${others} more`,
      () => `follow up with ${people.length} people`,
    ]);
  }
  const spec = {
    area: AREA, action, why: whyOf(people, now), severity: 'needs-you', link,
    subject: { type: 'check', id: ROLLING_KEY }, doneWhen: 'count_zero', who: 'person',
  };
  const detail = detailOf(people, now);
  const alert = composeAdminAlert(spec);
  const stored = NotificationService.normalizeAdminText({ category: 'alert', title: alert.headline, body: alert.why, detail });
  return { spec, detail, stored, metadata: alert.metadata };
}

// The promises this pager owns right now: SLA kinds whose one-hour
// deadline is still ahead or passed within its 24-hour window. While the
// pager is live AND healthy (pagerHealthy), the daily overdue watchdog
// leaves exactly these alone and takes a promise over once it ages off the
// rolling list — one alert family per promise, no overdue bell before the
// SLA deadline. An undated scheduling promise (schedule_visit, no due_at)
// falls due there OVERDUE_IMPLICIT_DAYS after the call. During a pager outage the watchdog covers them instead; a
// promise it paged then may also appear on the list once the pager
// recovers — a repeat, never a silence.
const latestList = (conn) => conn('notifications').where({ recipient_type: 'admin' })
  .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${ROLLING_KEY}:%`])
  .orderBy('created_at', 'desc').first('id', 'metadata', 'read_at', 'done_at', 'done_by', 'title', 'body', 'detail', 'link');

// What the latest list shows, and whether it is still open.
function standingOf(latest) {
  const meta = (latest && (typeof latest.metadata === 'string' ? JSON.parse(latest.metadata) : latest.metadata)) || {};
  const ids = (meta.missed_commitment_ids || []).map(String);
  // A spam verdict on one callback closes the list for the rest to be posted again (call-commitments.js): they stay too.
  const reposting = latest?.done_by === 'callback:spam';
  return { meta, shown: latest && !meta.emptied ? ids : [], stays: latest && (!latest.done_at || reposting) ? ids : [] };
}

// A callback already on the open list stays on it past the rolling 24 hours, until someone reaches the person (owner
// 2026-12-27), and so does a visit we promised to schedule, until it is booked or someone follows up (owner 2026-12-30).
// It rings no more for that: staying listed is not a fresh miss. A list a person marked done keeps nothing.
const STAYING_KINDS = ['callback', 'schedule_visit'];
const staysUntilReached = (r, stays) => STAYING_KINDS.includes(r.kind) && isPagerScope(r) && r.status === 'open' && stays.includes(String(r.id));

async function slaOwnedIds(conn, rows, now = new Date()) {
  const eligible = (rows || []).filter(isPagerScope);
  if (!eligible.length) return new Set();
  const callIds = [...new Set(eligible.filter((r) => r.source !== 'human' && r.call_log_id).map((r) => r.call_log_id))];
  const calls = callIds.length
    ? await conn('call_log').whereIn('id', callIds).select('id', 'created_at', 'duration_seconds', 'bridged_at', 'direction', 'metadata')
    : [];
  const { isRealtimeV2Call } = require('./callback-cards');
  const v2Ids = new Set(calls.filter((c) => isRealtimeV2Call(c.metadata)).map((c) => c.id));
  const nonV2Callbacks = await withAgreedTimes(conn, eligible.filter((r) => !(r.kind === 'callback' && v2Ids.has(r.call_log_id))));
  const endedById = new Map(calls.map((c) => [c.id, commitments.callEndedAt(c)]));
  const floor = now.getTime() - WINDOW_MS;
  const calendar = await loadSlaCalendar(conn, new Date(now.getTime() - LOOKBACK_MS), now);
  const { stays } = standingOf(await latestList(conn));
  return new Set(nonV2Callbacks.filter((r) => {
    if (staysUntilReached(r, stays)) return true;
    const due = slaDueAt({ ...r, call_ended_at: endedById.get(r.call_log_id) || null }, calendar);
    return due && due.getTime() > floor;
  }).map((r) => r.id));
}

// The pager's most recent scheduled tick (every 15 minutes 8:00–20:45 ET,
// scheduler.js), so its health can be judged overnight too.
function lastScheduledTick(now) {
  const { etParts, parseETDateTime, addETDays } = require('../utils/datetime-et');
  const { hour, minute } = etParts(now);
  const today = etDateString(now);
  if (hour < 8) return parseETDateTime(`${etDateString(addETDays(now, -1))}T20:45`);
  if (hour > 20 || (hour === 20 && minute >= 45)) return parseETDateTime(`${today}T20:45`);
  const floored = Math.floor(minute / 15) * 15;
  return parseETDateTime(`${today}T${String(hour).padStart(2, '0')}:${String(floored).padStart(2, '0')}`);
}

// Whether the pager is actually working: its latest settled scheduled tick
// succeeded. The daily
// watchdog defers to the pager only while this holds — a pager that keeps
// failing hands its promises straight back.
async function pagerHealthy(conn, now = new Date()) {
  const row = await conn('job_health').where({ job_name: 'followup-sla-watcher' }).first('last_success_at', 'last_started_at', 'last_status');
  // The latest run must have SUCCEEDED and have STARTED on or after the
  // settled tick — a run that began before it (and finished late) says
  // nothing about that tick, and a failed or still-running one proves nothing.
  const started = row?.last_started_at ? new Date(row.last_started_at).getTime() : NaN;
  // A run in progress right now IS the pager working (its start overwrote
  // the previous success) — healthy while it is fresh, not once stuck.
  if (row?.last_status === 'running') return Number.isFinite(started) && now.getTime() - started < 15 * 60 * 1000;
  if (row?.last_status !== 'success') return false;
  const last = Number.isFinite(started) ? started : NaN;
  // Judged against the last tick that has had time to FINISH: at 8:00 AM the
  // opening tick is still running (the watchdog fires at the same minute),
  // so it is measured against last night's 8:45 PM tick, not today's.
  const settled = lastScheduledTick(new Date(now.getTime() - 10 * 60 * 1000));
  return Number.isFinite(last) && last >= settled.getTime();
}

// What an emptied list says about the promises it last showed. One that is
// still owed (open, still the pager's, not snoozed or superseded) with no
// follow-up on record left the list unkept, usually by aging past the
// rolling 24 hours, so the close never calls it followed up (call audit
// 2026-10-29: two unkept lists had closed as "followed up"). Neither does it for one the nightly age-out expired
// (promise-age-out.js, 30 days, owner 2026-11-16): that ends a callback nobody returned.
async function emptiedResolution(conn, rows, shown, now) {
  const left = (rows || []).filter((r) => shown.includes(String(r.id)) && isPagerScope(r) && r.status === 'open');
  const owed = left.length ? await commitments.stillOpenIds(conn, left.map((r) => r.id), { now }) : new Set();
  const stillOwed = left.filter((r) => owed.has(r.id));
  const kept = stillOwed.length ? await settledIds(conn, stillOwed) : new Set();
  const unkept = stillOwed.filter((r) => !kept.has(r.id)).length;
  if (unkept) return `${unkept} not followed up; still open in Owed`;
  const expired = await conn('call_commitments').whereIn('id', shown).where({ status: 'dismissed' })
    .whereRaw("fulfillment->>'kind' = 'aged_out'").select('id');
  return expired.length ? `${expired.length} expired after 30 days, never followed up` : 'Every listed promise was followed up';
}

async function runFollowUpSlaWatcher({ now = new Date() } = {}) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('followupSlaAlerts') || !isEnabled('callCommitments')) {
    // Switched off: no standing list may outlive the pager that kept it true.
    await NotificationService._private.openToCloser(db('notifications').where({ recipient_type: 'admin' }), 'followup-sla')
      .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${ROLLING_KEY}:%`])
      // Flagged emptied too, so a re-enabled pager posts its list fresh.
      .update({ ...NotificationService._private.doneColumns({ by: 'followup-sla', resolution: 'The follow-up pager was switched off', at: now, keepExisting: true, conn: db }), metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || '{\"emptied\":true,\"dedupeVersion\":\"emptied\"}'::jsonb") })
      .catch((err) => logger.warn(`[followup-sla] retiring the list while gated off failed: ${err.message}`));
    return { skipped: true, reason: 'gated_off' };
  }
  const { runExclusive } = require('../utils/cron-lock');
  return runExclusive('followup-sla-watcher', async () => {
    const result = await runInner({ now });
    // An unverified tick left the list unchanged — job health must show it,
    // or persistent lookup failures would silence the pager while it reads
    // green (the commitment watchdog's rule).
    if (result.unverified) throw new Error(`Follow-up verification incomplete for ${result.unverified} call(s)`);
    return result;
  });
}

function standingUpdatePatch(trx, meta, list, link, ids) {
  return {
    title: list.stored.title,
    body: list.stored.body,
    detail: list.stored.detail,
    link,
    metadata: NotificationService._private.quietMetadata(trx, { ...meta, ...list.metadata, missed_commitment_ids: ids }),
  };
}

function emptiedStandingPatch(meta, latest, emptiedText, now, trx) {
  const metadata = JSON.stringify({ ...meta, emptied: true, dedupeVersion: 'emptied' });
  if (latest?.done_at) return { metadata };
  return {
    ...NotificationService._private.doneColumns({ by: 'followup-sla', resolution: emptiedText, at: now, keepExisting: true, conn: trx }),
    metadata,
  };
}

function isPersonDoneBy(doneBy) {
  const value = String(doneBy || '').trim();
  return /^[0-9]+$/.test(value)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    || value === 'claude';
}

async function applyFreshDailyAlert({ trx, latest, meta, ids, freshCount, list, link, now }) {
  const key = `${ROLLING_KEY}:${etDateString(now)}`;
  // ONE daily named alert per ET day: if today's standing alert already exists
  // (not emptied, or closed by a real staff person rather than emptied by a watcher/cleanup),
  // update an open row in place without re-ringing, or stay silent if staff
  // already marked today's alert Done.
  const staffClosedToday = Boolean(latest?.done_at) && isPersonDoneBy(latest?.done_by);
  if (meta?.dedupeKey === key && (!meta.emptied || staffClosedToday)) {
    if (!latest?.done_at) {
      await trx('notifications').where({ id: latest.id }).whereNull('done_at').update(standingUpdatePatch(trx, meta, list, link, ids));
    }
    return 0;
  }
  const notif = await raiseAdminAlert('alert', list.spec, {
    dedupeKey: key,
    dedupeVersion: ids.join(','),
    refreshOnDedupe: true,
    bumpOnRefresh: true,
    bell: true,
    trx,
    detail: list.detail,
    metadata: { triggerKey: TRIGGER_KEY, missed_commitment_ids: ids, emptied: false },
  });
  if (!notif?.id || notif.suppressed) return 0;
  await NotificationService._private.openToCloser(trx('notifications').where({ recipient_type: 'admin' }), 'followup-sla')
    .whereRaw("metadata->>'dedupeKey' LIKE ?", [`${ROLLING_KEY}:%`])
    .whereRaw("metadata->>'dedupeKey' <> ?", [key])
    .update(NotificationService._private.doneColumns({ by: 'followup-sla', resolution: 'Replaced by a newer missed-follow-up list', at: now, keepExisting: true, conn: trx }));
  return freshCount;
}

function sameStandingContent(patch, latest, idsCount, shownCount) {
  return patch.title === latest.title
    && patch.body === latest.body
    && (patch.detail ?? null) === (latest.detail ?? null)
    && idsCount === shownCount
    && patch.link === latest.link;
}

async function applyRollingAlert({ trx, latest, meta, shown, ids, fresh, list, link, emptiedText, now }) {
  if (fresh.length) {
    return applyFreshDailyAlert({ trx, latest, meta, ids, freshCount: fresh.length, list, link, now });
  }
  if (!shown.length) return 0;
  if (list && latest?.done_at) return 0;
  const patch = list ? standingUpdatePatch(trx, meta, list, link, ids) : emptiedStandingPatch(meta, latest, emptiedText, now, trx);
  if (sameStandingContent(patch, latest, ids.length, shown.length)) return 0;
  const q = trx('notifications').where({ id: latest.id });
  await (list ? q.whereNull('done_at') : q).update(patch);
  return 0;
}

async function runInner({ now = new Date() } = {}) {
  const listed = await listOpenWaves(now);
  // Each promise heard on a call stands from the moment that call ended.
  const callIds = [...new Set(listed.filter((r) => r.source !== 'human' && r.call_log_id).map((r) => r.call_log_id))];
  const calls = callIds.length
    ? await db('call_log').whereIn('id', callIds).select('id', 'created_at', 'duration_seconds', 'bridged_at', 'direction', 'metadata')
    : [];
  const { isRealtimeV2Call } = require('./callback-cards');
  const v2Ids = new Set(calls.filter((c) => isRealtimeV2Call(c.metadata)).map((c) => c.id));
  const endedById = new Map(calls.map((c) => [c.id, commitments.callEndedAt(c)]));
  const rows = await withAgreedTimes(db, listed.filter((r) => !(r.kind === 'callback' && v2Ids.has(r.call_log_id)))
    .map((r) => ({ ...r, call_ended_at: endedById.get(r.call_log_id) || null })));
  const calendar = await loadSlaCalendar(db, new Date(now.getTime() - LOOKBACK_MS), now);
  const latest = await latestList(db);
  const { meta, shown, stays } = standingOf(latest);
  let candidates = selectMissed(rows, { now, calendar });
  const inWindow = new Set(candidates.map((r) => r.id));
  const lingering = rows.filter((r) => !inWindow.has(r.id) && staysUntilReached(r, stays) && !isInternalTestCustomerId(r.customer_id));
  // One whose time was moved ahead (a snooze, an edit) is not missed again yet.
  candidates = [...candidates, ...lingering.map((r) => ({ ...r, sla_due_at: slaDueAt(r, calendar) })).filter((r) => r.sla_due_at && r.sla_due_at <= now)];
  // Refresh the proof for the candidate calls first — nothing stamps
  // fulfillment until someone opens the queue — and never page on a call
  // whose proof could not be checked.
  const unverified = new Set();
  for (const id of [...new Set(candidates.map((r) => r.call_log_id))]) {
    const r = await commitments.refreshFulfillment(db, id).catch((err) => {
      logger.warn(`[followup-sla] fulfillment refresh failed for call ${id}: ${err.message}`);
      return { failed: 1 };
    });
    if (r.failed > 0) unverified.add(id);
  }
  const live = await commitments.stillOpenIds(db, candidates.map((r) => r.id), { now });
  const liveCandidates = candidates.filter((r) => live.has(r.id));
  candidates = liveCandidates.filter((r) => !unverified.has(r.call_log_id));
  let missed = [];
  const followed = await settledIds(db, candidates).catch((err) => {
    logger.warn(`[followup-sla] activity lookup failed: ${err.message}`);
    return null;
  });
  if (followed === null) candidates.forEach((r) => unverified.add(r.call_log_id));
  else missed = candidates.filter((r) => !followed.has(r.id));

  // ONE alert — the rolling list of every promise missed in the last 24
  // hours (owner ruling: a revolving 24 hours, regardless of number),
  // recomputed from live state on every tick:
  //  - a promise newly on the list → a fresh post at the top of the feed,
  //    unread (a key unique to the post);
  //  - items only dropped off → the latest post is rewritten in place, its
  //    read state kept (good news never re-rings);
  //  - nothing missed → the latest post is marked read and flagged emptied,
  //    so a miss that returns later always gets a fresh post.
  // A promise whose call could not be verified this tick is never newly
  // listed, but one ALREADY on the list stays on it — one bad lookup never
  // holds back every other miss, nor silently drops one (the tick still
  // fails job health).
  let alerted = 0;
  let changed = 0;
  // A promise held over this way still drops off when later activity
  // (booking, connected call, staff text) independently proves follow-up.
  const heldOver = liveCandidates.filter((r) => unverified.has(r.call_log_id) && shown.includes(String(r.id)));
  const heldFollowed = await settledIds(db, heldOver).catch(() => new Set());
  const carried = heldOver.filter((r) => !heldFollowed.has(r.id));
  // A promise with its own open alert is pushed again there, not listed too; one already listed stays.
  const isShown = (r) => shown.includes(String(r.id));
  const onList = [...missed.filter(isShown), ...await withoutOwnAlerts(missed.filter((r) => !isShown(r)), { now }), ...carried].sort((a, b) => a.sla_due_at - b.sla_due_at);
  // An emptied list's close is worked out before the publishing transaction
  // (a failed read there would abort it); a failed lookup leaves the list
  // for the next tick and fails job health like any unverified call.
  let emptiedText = null;
  if (!onList.length && shown.length) {
    emptiedText = await emptiedResolution(db, rows, shown, now).catch((err) => {
      logger.warn(`[followup-sla] emptied-list check failed: ${err.message}`);
      return null;
    });
    if (emptiedText === null) {
      rows.filter((r) => shown.includes(String(r.id)) && r.call_log_id).forEach((r) => unverified.add(r.call_log_id));
      return { skipped: false, scanned: rows.length, candidates: candidates.length, missed: onList.length, alerted, changed, unverified: unverified.size };
    }
  }
  // The list's words, worked out before the publishing lock. One miss opens
  // its call; several open the Owed list.
  const link = onList.length === 1 && onList[0].call_log_id
    ? `/admin/communications#tab=calls&call=${encodeURIComponent(onList[0].call_log_id)}`
    : '/admin/communications#tab=owed';
  const list = onList.length ? listAlert(onList, await namesFor(onList), link, now) : null;
  // Publish in ONE transaction that first locks and reloads every listed
  // promise: if staff changed any of them since the scan (a new deadline,
  // a dismissal, a snooze — anything that moves updated_at) or it closed,
  // this tick publishes nothing and the next one decides on fresh rows.
  // The same transaction posts the new list and retires the old posts, so
  // the single rolling alert never splits into two unread copies.
  await db.transaction(async (trx) => {
    // Every staff action on a promise (dismiss, snooze, edit, close) moves
    // its updated_at, so a status + updated_at comparison catches them all.
    const locked = await trx('call_commitments').whereIn('id', onList.map((r) => r.id)).forUpdate().select('id', 'status', 'updated_at');
    const byId = new Map(locked.map((f) => [String(f.id), f]));
    const stamp = (v) => new Date(v || 0).getTime();
    changed = onList.filter((r) => byId.get(String(r.id))?.status !== 'open'
      || stamp(byId.get(String(r.id)).updated_at) !== stamp(r.updated_at)).length;
    // Follow-up evidence lives in other tables (visits, calls, texts) that
    // this lock does not fence: re-check it now, after the lock.
    if (!changed) changed = (await settledIds(trx, onList)).size;
    if (changed) {
      logger.info(`[followup-sla] ${changed} listed promise(s) changed during the tick — list left for the next tick`);
      return;
    }
    const ids = onList.map((r) => String(r.id)).sort();
    const fresh = ids.filter((id) => !shown.includes(id));
    alerted = await applyRollingAlert({ trx, latest, meta, shown, ids, fresh, list, link, emptiedText, now });
  });
  return { skipped: false, scanned: rows.length, candidates: candidates.length, missed: onList.length, alerted, changed, unverified: unverified.size };
}

module.exports = {
  runFollowUpSlaWatcher,
  runInner,
  followUpDueAt,
  OPEN_CALENDAR,
  loadSlaCalendar,
  slaDueAt,
  selectMissed,
  slaOwnedIds,
  isPagerScope,
  pagerHealthy,
  lastScheduledTick,
  followedUpIds,
  // One decision per evidence kind, each testable on its own.
  scopePromise,
  quoteHintIds,
  quoteEstimateIds,
  callbackOwnQuoteIds,
  SLA_KINDS,
  ROLLING_KEY,
  WHAT,
};
