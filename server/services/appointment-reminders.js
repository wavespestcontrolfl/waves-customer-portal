/**
 * Appointment Reminder Service v2
 *
 * Manages SMS reminders for scheduled services:
 *   - Confirmation SMS (on booking, for booking_new / admin_manual sources)
 *   - 72-hour reminder
 *   - 24-hour reminder
 *   - Reschedule / cancellation notices
 *
 * Landline detection via Twilio Lookup API — skips SMS for landlines.
 * All dates displayed in America/New_York timezone.
 *
 * Booking confirmations for a NEW client (no completed visit) go by text AND
 * email: resolveConfirmationChannel
 * promotes the default 'sms' channel to 'both' and the existing 'both' path
 * delivers it. An explicit portal choice, an unreadable prefs row, an email
 * opt-out or no usable email keeps today's SMS-led behavior (see
 * resolve72hChannel for the sibling 72h reminder rule).
 */

const db = require('../models/db');
const logger = require('./logger');
const { heldVisitSubquery, isStreetLevelHoldVisit } = require('./street-level-hold');
// Boundary-rotation generation guard (codex #3233 r37).
const PROCESS_BOOT_AT = new Date();
const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
const { readCachedLineType, cacheLineType, NON_SMS_LINE_TYPES } = require('./messaging/validators/line-type');
const { getAppointmentContacts, isServiceContactRole, firstNameFrom, PREFS_UNAVAILABLE } = require('./customer-contact');
const smsTemplatesRouter = require('../routes/admin-sms-templates');
const { TZ, parseETDateTime, formatETDay, formatETDate, formatETTime, etDateString, addETDays, etParts } = require('../utils/datetime-et');

// Fallback parts for resolveCommittedVisitTime from a caller's appointment
// time: the 'YYYY-MM-DDTHH:MM' strings every registration path builds, or
// a Date (ET wall clock).
function appointmentTimeParts(value) {
  if (typeof value === 'string') {
    return { date: value.slice(0, 10), windowStart: value.slice(11, 16) || null };
  }
  const dt = value instanceof Date ? value : new Date(value);
  if (isNaN(dt.getTime())) return {};
  const hhmm = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false })
    .format(dt).replace(/^24/, '00');
  return { date: etDateString(dt), windowStart: hhmm };
}
const AppointmentEmail = require('./appointment-email');
const { resolve24hChannel, resolve24hChannelForPrefs, resolveHasAccountEmail } = require('./reminder-24h-channel');
const NotificationService = require('./notification-service');
const { buildRescheduleLink, rescheduledTextLine } = require('./reschedule-link');
const { buildAppointmentLink } = require('./appointment-link');
const { sameReminderBucketExpr } = require('./same-slot-visits');
const { distinctNames, shortNames, servicesPhrase, agreeWithServices } = require('./service-phrase');
// Canonical service_type normalization — the estimate-backed label recovery
// compares stored fall-through values against this exact transform; reusing
// the writer's implementation keeps the two from drifting.
const { cappedServiceType } = require('./slot-reservation');

// Service states for which a reminder must never fire. A reminder row can be
// armed (cancelled=false) while its underlying scheduled_service moved into one
// of these states through a path that didn't flip the row's cancelled flag —
// recurring-series cancels, bulk status edits, the customer-portal
// reschedule-request flow, day-of skip/no-show, etc. The cron re-checks the
// live service status at send time so no phantom reminder goes out. Statuses
// match scheduled_services_status_check; lowercased before lookup, with the
// 'canceled' spelling tolerated defensively.
//
// Two tiers:
//  - SELF_HEAL: genuinely terminal — the row will never produce a future visit,
//    so mark it cancelled and never re-check it.
//  - 'rescheduled': a pending-rebook marker, NOT terminal. The customer-portal
//    request flow sets it before staff pick the new slot; the rebook reuses the
//    same row via handleReschedule (which re-arms it). So skip the stale-slot
//    text but leave the row armed — never self-cancel it, or the rebooked
//    appointment loses its reminders.
const SELF_HEAL_TERMINAL_STATUSES = new Set(['cancelled', 'canceled', 'completed', 'skipped', 'no_show']);
const REMINDER_BLOCKING_STATUSES = new Set([...SELF_HEAL_TERMINAL_STATUSES, 'rescheduled']);

// Per-run cap for the registration self-heal sweep (selfHealMissingReminderRows).
// Bounds each 15-min cron run; a large backlog drains within a few hours.
const SELF_HEAL_REGISTRATION_LIMIT = 25;

// Rollout cutoff for the 2026-08-17 owner ruling ("reminder texts apply
// automatically… I don't want the OLD reminders to go out"). Visits BOOKED
// before this fixed instant are the pre-ruling unarmed backlog: the sweep
// arms them silently, pre-closing any reminder window that already started.
// Visits booked after it always keep the booking-path window boundaries,
// however late their registration heals (codex #3429 r4 P1: a relative
// lateness test would also silence future bookings delayed by an outage).
// Set BEFORE this change's own commit instant (r5 P2), so no booking
// created after any possible deployment of this code can classify as
// backlog; the residual pre-deploy sliver misclassifies in the safe
// direction (normal boundaries — a reminder may send).
const NO_CATCHUP_BACKLOG_CUTOFF = new Date('2026-08-17T02:59:00Z');

// ── SMS → email fallback ──
// Appointment texts are SMS-first. When the SMS cannot be delivered (landline /
// carrier-undeliverable / no mobile / blocked) we send the same information by
// email instead so the customer still gets the notice. Only confirmation, 72h,
// 24h, and en-route messages are covered (en-route email lives in services/twilio.js
// for the live send; the async-delivery path here only learns the landline for it),
// plus reschedule and cancellation notices under GATE_MOVE_NOTICE_EMAIL
// (deliverMoveNoticeEmail).
const FALLBACK_KIND_LABEL = {
  confirmation: 'appointment confirmation',
  '72h': '72-hour appointment reminder',
  '24h': '24-hour appointment reminder',
  en_route: 'technician en-route notice',
  tech_arrived: 'technician arrival notice',
  rescheduled: 'appointment reschedule notice',
  cancelled: 'appointment cancellation notice',
};

// messaging_audit_log purpose / original_message_type → fallback kind.
const PURPOSE_TO_KIND = {
  appointment_confirmation: 'confirmation',
  appointment_reminder_72h: '72h',
  appointment_reminder_24h: '24h',
  tech_en_route: 'en_route',
};
const MTYPE_TO_KIND = {
  confirmation: 'confirmation',
  appointment_confirmation: 'confirmation',
  reminder_72h: '72h',
  reminder_24h: '24h',
  tech_en_route: 'en_route',
};

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim().toLowerCase());
}

// True when at least one of the appointment's SMS recipients (the same set
// getAppointmentContacts routes sends to) has a delivered SMS in the last 60
// days AND could still receive one today: SMS not disabled at the customer
// level and no active suppression (STOP / wrong number / DNC / carrier
// landline) on that number. Checking the recipient set — not just the primary
// phone — matters when the notice routes to a distinct service contact; the
// owner's phone being reachable doesn't reach the person the appointment
// notifies. Best-effort — DB misses fail open per leg but never throw.
// `prefsRow` (app property scope, PR 3): the row the send actually used —
// the visit-resolved one — so the recipient set judged here is the one the
// reminder notified, never the customer row's answer under enforcement.
async function hasTextReachableApptRecipient(customer, prefsRow = undefined) {
  const prefs = prefsRow !== undefined ? prefsRow : await db('notification_prefs').where({ customer_id: customer.id }).first().catch(() => PREFS_UNAVAILABLE);
  // sms_enabled=false blocks every SMS to this customer at send time, so a
  // past delivery can't make them text-reachable today.
  if (prefs?.sms_enabled === false) return false;

  // Same opt-in hold as the send path: a held (unconfirmed) recipient can't
  // count as text-reachable, or the no-reachable-channel human alert gets
  // suppressed by a phone we deliberately are not texting (#2956 r4).
  const { filterRecipientsByOptin } = require('./recipient-optin');
  const optedIn = await filterRecipientsByOptin(
    getAppointmentContacts(customer, prefs || {}), customer.id
  ).catch(() => getAppointmentContacts(customer, prefs || {}));
  // A contact who switched their own texts off (contact login,
  // GATE_CONTACT_LOGIN) is not text-reachable either, whatever the SMS log
  // says about last month (codex #6363 r3 P2). Fails closed like the send
  // path: an unreadable table holds the contact, so the alert still fires.
  const reachableContacts = await require('./contact-notification-prefs')
    .filterContactsByOwnPrefs(optedIn, customer.id, null, { channel: 'sms' });
  for (const contact of reachableContacts) {
    const digits = lastTenDigits(contact.phone);
    if (!digits) continue;
    const delivered = await db('sms_log')
      .whereRaw("right(regexp_replace(coalesce(to_phone, ''), '\\D', '', 'g'), 10) = ?", [digits])
      .where('status', 'delivered')
      .where('created_at', '>=', db.raw("now() - interval '60 days'"))
      .first('id')
      .catch(() => null);
    if (!delivered) continue;
    // An active suppression blocks every send now, regardless of history.
    const suppressed = await db('messaging_suppression')
      .whereRaw("right(regexp_replace(coalesce(phone, ''), '\\D', '', 'g'), 10) = ?", [digits])
      .where('active', true)
      .first('phone')
      .catch(() => null);
    if (!suppressed) return true;
  }
  return false;
}

// Raise a single admin alert when an appointment notice can reach the customer
// by neither SMS nor email, so a human can call them or add an email. Deduped to
// one bell entry per customer+occurrence per 24h.
async function alertNoReachableChannel({ customerId, kind, scheduledServiceId = null, emailReason = 'missing' }) {
  try {
    if (!customerId) return;
    const dedupeKey = `appt-no-channel:${customerId}:${scheduledServiceId || kind}`;
    const existing = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
      .where('created_at', '>=', db.raw("now() - interval '24 hours'"))
      .first('id')
      .catch(() => null);
    if (existing) return;

    const customer = await db('customers').where({ id: customerId }).first().catch(() => null);

    // False-positive guard: this alert claims the customer is reachable by
    // "neither text nor email". But a one-off Twilio 30006 permanently caches the
    // primary phone as landline, and a suppressed email (hard bounce / spam
    // complaint) blocks the email leg — so a customer whose mobile actually
    // DELIVERS texts can wrongly trip this bell. Before ringing it, confirm there
    // is genuinely no working text channel — judged against the numbers this
    // appointment actually notifies AND their current eligibility, so an old
    // delivery to an opted-out number (or to the owner when the notice routes
    // to a service contact) doesn't swallow a real alert.
    if (customer && await hasTextReachableApptRecipient(customer, await visitPrefsRow(customerId, scheduledServiceId))) {
      logger.info(`[appt-remind] Suppressed no-channel alert for customer ${customerId} (${kind}) — recent delivered SMS to an appointment recipient proves text-reachable`);
      return;
    }

    const name = customer
      ? ([customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || customer.company_name || 'Customer')
      : 'Customer';
    const label = FALLBACK_KIND_LABEL[kind] || 'appointment notice';
    // State the ACTUAL email failure. The old copy hardcoded "(landline / no
    // mobile) and there is no email on file", which misreported suppressed
    // addresses as missing ones (prod 2026-07-07: customer HAD an email on
    // file — it was hard-bounced) and asserted a landline diagnosis this
    // code never made. SMS failure detail isn't available here; don't guess.
    const emailClause = emailReason === 'suppressed'
      ? 'the email address on file is suppressed (hard bounce / do-not-email) — collect a working address'
      : 'there is no email on file';
    await NotificationService.notifyAdmin(
      'alert',
      'Appointment notice undeliverable — no text or email',
      `${name}: the ${label} could not be delivered by text, and ${emailClause}. Call the customer.`,
      {
        // Nobody was told, so it rings (owner 2026-12-24).
        bell: true,
        link: customerId ? `/admin/customers?customerId=${customerId}` : '/admin/communications',
        metadata: { dedupeKey, customer_id: customerId, scheduled_service_id: scheduledServiceId, kind },
      },
    );
    logger.warn(`[appt-remind] No reachable channel for customer ${customerId} (${kind})`);
  } catch (err) {
    logger.warn(`[appt-remind] no-channel alert failed for ${customerId}: ${err.message}`);
  }
}

// Reminder readers retain App provenance for consented rollback backups.
// Other notification families keep their existing gate-off normalization.
function apptChannel(value, { preserveAppChoice = false } = {}) {
  if (value === 'push' && (preserveAppChoice || require('../config/feature-gates').gateEnvValue('GATE_CUSTOMER_APP_NOTIFICATIONS'))) return 'push';
  return value === 'email' || value === 'both' ? value : 'sms';
}

// Effective channel for the 72h reminder leg. Email-first 72h reminders
// (owner ruling 2026-08-29, GATE_REMINDER_72H_EMAIL_FIRST, scoped to
// ONE-TIME visits by the follow-up ruling the same day): under the gate a
// one-time visit's DEFAULT 'sms' resolution is promoted to 'email' — the
// appointment.reminder_72h template with the self-serve reschedule CTA and
// the card-hold fee-policy note — and deliverAppointmentNotice's 'email'
// path already falls back to SMS when there's no usable address. An
// explicit 'email'/'both' preference is returned untouched, and the 24h
// leg never routes through this (day-of nudges stay SMS-led).
//
// Why one-time only: inspections and estimate-accept one-offs (termite/WDO,
// rodent, one-time treatments) are the visits that get rescheduled — no
// habit, often a third party (realtor/buyer) who the email can be forwarded
// to — and card holds exist ONLY on one-time accepts (owner ruling
// 2026-06-24), so the durable fee-policy email doubles as dispute evidence.
// Recurring customers keep their established SMS rhythm.
//
// One-time = NOT (is_recurring OR recurring_parent_id OR recurring_pattern)
// — the canonical lineage test (routes/pay-v2.js; a series "booster" visit
// carries is_recurring=false WITH recurring_parent_id set, so a bare
// is_recurring check under-matches). Fail-safe: a missing row, a reminder
// with no scheduled_service_id, or a thrown lookup promotes NOTHING —
// today's SMS-led behavior. Kill switch = unset the gate.
async function isOneTimeVisit(scheduledServiceId, conn = db) {
  if (!scheduledServiceId) return false;
  try {
    const ss = await conn('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('id', 'is_recurring', 'recurring_parent_id', 'recurring_pattern');
    if (!ss) return false;
    return !(ss.is_recurring || ss.recurring_parent_id || ss.recurring_pattern);
  } catch (err) {
    logger.warn(`[appt-remind] one-time lineage lookup failed for ${scheduledServiceId}: ${err.message} — keeping SMS-led channel`);
    return false;
  }
}

// `conn`: the caller's transaction (the make-room proof reads inside a reserve or extend); default the pool.
async function resolve72hChannel(prefChannel, scheduledServiceId, { prefsUnavailable = false, explicitChoice = false, emailEnabled = true, conn = db } = {}) {
  const ch = apptChannel(prefChannel, { preserveAppChoice: true });
  if (ch !== 'sms') return ch;
  // Fail closed on an unreadable prefs row (pre-push hook P1): the 'sms'
  // in hand is a fail-open default, not a stored choice, and the email leg
  // bypasses sendCustomerMessage's consent validator — promotion could mail
  // past an opt-out the lookup never read. SMS-led keeps the validator in
  // the path.
  if (prefsUnavailable) return 'sms';
  // A customer who deliberately picked Text in the portal's delivery-method
  // control keeps Text (Codex #3588 P1) — the stamp is written by the
  // notifications route on every explicit channel write.
  if (explicitChoice) return 'sms';
  // Portal-wide email opt-out (pre-push #3588 P1): promotion must not route
  // a reminder onto a channel the customer disabled — AppointmentEmail's
  // transactional_required stream does not enforce the toggle itself.
  if (emailEnabled === false) return 'sms';
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('reminder72hEmailFirst')) return 'sms';
  return (await isOneTimeVisit(scheduledServiceId, conn)) ? 'email' : 'sms';
}

// Effective channel for a booking CONFIRMATION (owner ruling 2026-10-24):
// a NEW client gets the text AND the email.
// A confirmation whose channel resolves to the default 'sms'
// is promoted to 'both' — the existing text + email path (Codex #3361,
// #3588, #3609 hardening), never a parallel send. Same fail-closed order as
// resolve72hChannel; anything that is not a provable "new client with a
// usable email, no explicit Text choice" keeps today's SMS-led behavior.
//   - non-'sms' (an explicit email / both / push choice): returned untouched;
//   - prefs unreadable: 'sms' (the email leg bypasses sendCustomerMessage's
//     consent validator, so it must never ride on a fail-open default);
//   - customer picked the channel in the portal (explicit stamp): 'sms'; every
//     row that predates the stamp counts as picked (20261024230000), so only a
//     customer created after it can be promoted;
//   - portal-wide email off, or the confirmation toggle off: 'sms';
//   - new client = no scheduled_services row with status 'completed' for this
//     customer, AND member_since (the became-a-customer date) unset or within
//     NEW_CLIENT_DAYS, both read at send time. Either test failing keeps
//     SMS-led: the April 2026 import brought ~500 active customers whose
//     visits predate the portal, so they have no completed row but an old
//     member_since;
//   - usable email = the SAME recipient resolution the confirmation email
//     itself uses (AppointmentEmail resolveRecipients), so a promotion is
//     only made when the email leg has somewhere to go;
//   - any thrown lookup: 'sms' with a warn log.
const NEW_CLIENT_DAYS = 90;
async function resolveConfirmationChannel(prefs, { customerId, scheduledServiceId = null } = {}) {
  const ch = apptChannel(prefs?.confirmationChannel);
  if (ch !== 'sms') return ch;
  if (!prefs || prefs.unavailable) return 'sms';
  if (prefs.confirmationChannelExplicit) return 'sms';
  if (prefs.emailEnabled === false || prefs.appointmentConfirmation === false) return 'sms';
  if (!customerId) return 'sms';
  try {
    const completed = await db('scheduled_services')
      .where({ customer_id: customerId, status: 'completed' })
      .first('id');
    if (completed) return 'sms';
    // A DATE column compared in SQL to an ET date string (no JS Date round-trip).
    const longStanding = await db('customers')
      .where({ id: customerId })
      .where('member_since', '<', etDateString(addETDays(new Date(), -NEW_CLIENT_DAYS)))
      .first('id');
    if (longStanding) return 'sms';
    const emailCustomer = await AppointmentEmail._private.loadCustomer(customerId);
    if (!emailCustomer) return 'sms';
    const recipients = await AppointmentEmail._private.resolveRecipients(emailCustomer, {
      scheduledServiceId,
      eventType: 'appointment.confirmation',
    });
    return Array.isArray(recipients) && recipients.length > 0 ? 'both' : 'sms';
  } catch (err) {
    logger.warn(`[appt-remind] new-client confirmation channel lookup failed for ${customerId}: ${err.message} — keeping SMS-led channel`);
    return 'sms';
  }
}

// Send-window pre-check for the 72h/24h reminder legs (GATE_SMS_SEND_WINDOW,
// owner ruling 2026-08-07). Checked BEFORE the send attempt because a
// canonical-path block inside safeSendAppointment would cascade into the
// email fallback + the no-reachable-channel alert and still mark the
// reminder sent — a night email plus a burned reminder is exactly the
// behavior the window exists to stop. Pure-email reminders are untouched;
// 'both' holds the whole notice so one deferral covers both legs.
function reminderSendWindowHold(channel, { smsEnabled = true } = {}) {
  const ch = apptChannel(channel, { preserveAppChoice: true });
  if (ch === 'email') return false;
  // SMS opt-out: the SMS leg can never send, so holding "for the window"
  // would only starve the email fallback (and for a pre-8AM visit, kill
  // the notice entirely) — proceed and let deliverAppointmentNotice's
  // normal opt-out block route to email immediately.
  if (smsEnabled === false && ch !== 'push') return false;
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('smsSendWindow')) return false;
  const { isWithinSendWindowET } = require('./messaging/send-window');
  return !isWithinSendWindowET();
}

// The confirmation's hold: someone it is addressed to who was just in touch gets it at any hour (owner 2026-12-26).
// The shared sender judges each number again, and safeSendAppointment queues the others for the window's open.
async function confirmationHeldForMorning(customerId, channel, prefs) {
  if (!reminderSendWindowHold(channel, { smsEnabled: prefs.smsEnabled })) return false;
  const customer = await db('customers').where({ id: customerId }).first();
  if (!customer) return true;
  const { customerJustEngaged } = require('./messaging/recent-engagement');
  const { allowedContacts } = await resolveNoticeContacts(customer, prefs.raw, 'confirmation', 'appointment_confirmation');
  const inTouch = await Promise.all(allowedContacts.map((contact) => customerJustEngaged({ customerId, phone: contact.phone })));
  return !inTouch.includes(true);
}

// Office-lane hand-off with a VERIFIED result (codex on-merge round):
// notification-service catches persistence errors and resolves null, so a
// bare call can log a successful hand-off while no notification exists —
// silently losing the only durable record of the obligation. One retry,
// then a loud error naming the lost manual action.
async function handOffToOffice(title, message, options = {}) {
  // bell: true — lifecycle-critical manual-send obligations always ring
  // (codex on-merge r2: GATE_ADMIN_BELL_POLICY would otherwise silence an
  // unallowlisted 'comms' bell with a truthy suppressed sentinel and the
  // only durable record of the obligation would be discarded). Success
  // requires a PERSISTED id, never a sentinel.
  const notify = () => require('./notification-service').notifyAdmin('comms', title, message, { ...options, bell: true });
  try {
    let res = await notify();
    if (!res || !res.id) res = await notify();
    if (!res || !res.id) {
      logger.error(`[appt-remind] OFFICE HAND-OFF LOST (notification could not be persisted): ${title} — ${message}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.error(`[appt-remind] OFFICE HAND-OFF LOST (${err.message}): ${title} — ${message}`);
    return false;
  }
}

// The notice kinds a grouped unit move's durable send hold governs — the
// same set deliverAppointmentNotice's entry check covers.
const MOVE_HOLD_KINDS = new Set(['confirmation', '72h', '24h']);

// Is the visit's reminder row under a grouped unit-move hold RIGHT NOW?
// Read fresh at every provider handoff (codex #3609 r30 P1: the entry-point
// check alone races the template/link/contact awaits — a mover stamping
// mid-flight still let the in-flight send deliver the old time). FAIL
// CLOSED: an unverifiable hold must not send; the unmarked notice retries.
async function moveHoldActive(scheduledServiceId) {
  if (!scheduledServiceId) return false;
  try {
    const row = await db('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId })
      .first('move_hold_until');
    return !!(row && row.move_hold_until && new Date(row.move_hold_until).getTime() > Date.now());
  } catch (err) {
    logger.warn(`[appt-remind] move-hold check failed for ${scheduledServiceId} — send held: ${err.message}`);
    return true;
  }
}

// callback_number_needed hold — visit-level PRE-check (P1-C + owner ruling
// 2026-09-25). Since codex round 6 on PR #4807 the hold is keyed on the
// disclaimed NUMBER (disclaimed_number_holds), not on scheduled_services.
// callback_number_hold_at: sendCustomerMessage (and twilio.js's sendSMS
// dispatch) check every SMS `to` against that table, so the invariant no
// longer depends on a sender carrying visit metadata. These two readers
// remain for the senders that decide UP FRONT to carry a visit's notice by
// email instead of attempting SMS at all (safeSendAppointment, twilio.js's
// en-route/arrival, appointment-card-request's email-only path): a visit is
// "held" iff the phone on file for its customer is an actively held number
// — the SAME rows the send boundary reads (disclaimed-number-holds.js's
// disclaimedNumberHeldForVisit), so pre-check and boundary cannot disagree.
// (callback_number_hold_at is still stamped by the processor as an audit
// trail of which visits were booked under a disclaimed-number call; no
// send decision reads it.)
//
// Accepts either a bare scheduledServiceId (a string/uuid) or
// { scheduledServiceId, visitId } for a grouped occurrence.
// FAILS CLOSED (round-2 finding #3): this gates whether we have CONSENT to
// text a number, not whether the visit is merely available — an unreadable
// result must never read as "safe to text". Every caller already has an
// email fallback for the true-held case, so failing closed here costs a
// held text, never a lost customer contact.
async function callbackNumberHoldActiveForVisit(idsOrScheduledServiceId) {
  try {
    return await require('./disclaimed-number-holds').disclaimedNumberHeldForVisit(idsOrScheduledServiceId);
  } catch (err) {
    // Code/name only (codex round 8 P1): a Knex err.message can render the
    // SQL with the bound phone_e164.
    logger.warn(`[appt-remind] callback-number hold read failed — failing CLOSED (treating as held): ${err.code || err.name || 'db_error'}`);
    return true;
  }
}

// TRI-STATE reader (finding #1, round 4): callbackNumberHoldActiveForVisit's
// fail-CLOSED boolean is right for an SMS leg (an email fallback exists for
// a truly-held visit), but it is WRONG for appointment-card-request's
// delivery:'none' path — there, "held" mints a /secure bearer token and
// sends the card-enrollment EMAIL, the last channel left. That path must
// authorize the email only on a CONFIRMED persisted hold, never on "we
// couldn't tell": an ordinary TCPA/do-not-contact suppression plus a
// transient read error must never be read as a proven callback-number hold.
// Returns true (confirmed held), false (confirmed not held — including "no
// visit context"), or null (read failed — treat as NOT authorized).
//
// Round 8 P1 (codex, PR #4807): the global number hold alone no longer
// proves THIS visit was booked under callback_number_needed — the number
// can be held by another call/customer while this visit's delivery:'none'
// came from something else (no SMS consent). "Confirmed" now also requires
// the visit's own evidence (disclaimedNumberHoldEvidenceForVisit: the
// uncleared callback_number_hold_at stamp AND an active hold row from the
// visit's own source call on the phone we would text).
async function callbackNumberHoldConfirmedForVisit(idsOrScheduledServiceId) {
  try {
    const holds = require('./disclaimed-number-holds');
    if (!(await holds.disclaimedNumberHeldForVisit(idsOrScheduledServiceId))) return false;
    return (await holds.disclaimedNumberHoldEvidenceForVisit(idsOrScheduledServiceId)) === true;
  } catch (err) {
    logger.warn(`[appt-remind] callback-number hold read failed — returning UNKNOWN (not authorizing the email-only path): ${err.code || err.name || 'db_error'}`);
    return null;
  }
}

// Send the email version of an appointment notice. Returns the raw send result
// ({ ok, skipped, blocked, reason, ... }). Idempotent via AppointmentEmail's
// per-occurrence keys, so calling it as both a fallback and a primary send for
// the same occurrence will not double-deliver. Best-effort — never throws.
// A held: true result means a grouped unit move holds the visit — a
// deferral, not a delivery failure: no fallback, no no-channel alert.
// `emailIdempotencyKey` (grouped reminders): the visit-scoped key the
// claim owner sends under — see visitReminderEmailKey. Null keeps the
// per-service key.
async function sendAppointmentNoticeEmail({ kind, customerId, scheduledServiceId = null, apptTime = null, serviceLabel = 'service', rescheduleUrl = null, cardHoldNote = null, emailIdempotencyKey = null, requestedChannel = 'sms', dayOnly, dayOnlyStrict, skipOptedOutHolderFallback }) {
  try {
    if (!customerId) return { ok: false, reason: 'no_customer' };
    // App backups, including the terminal quiet-hour email, share one
    // current-consent check before the transactional email provider.
    if (requestedChannel === 'push') {
      const prefs = await getReminderPrefs(customerId, { scheduledServiceId }).catch(() => ({ unavailable: true }));
      if (prefs.unavailable) return { ok: false, held: true, reason: 'preferences_unavailable' };
      const categoryEnabled = kind === '72h' ? prefs.serviceReminder72h
        : kind === '24h' ? prefs.serviceReminder24h : prefs.appointmentConfirmation;
      if (!prefs.emailEnabled || !categoryEnabled) return { ok: false, skipped: true, reason: 'preference_disabled' };
    }
    // Callers that already minted the reschedule link for their SMS leg pass
    // it through; paths that reach email directly (undelivered-SMS fallback,
    // booking's channel-aware confirmation) mint it here so the email's
    // "Reschedule appointment" CTA still renders. Best-effort — null just
    // hides the CTA block.
    let resolvedRescheduleUrl = rescheduleUrl;
    if (!resolvedRescheduleUrl && scheduledServiceId && (kind === 'confirmation' || kind === '72h' || kind === '24h')) {
      resolvedRescheduleUrl = (await buildRescheduleLink(scheduledServiceId, { customerId })).url;
    }
    // Move-hold recheck at the EMAIL handoff (codex #3609 r30 P1): every
    // email leg passes here — deliverAppointmentNotice's branches, the
    // quiet-hours direct sends, the undelivered-SMS fallback — and the
    // link mint above is exactly the await a mid-flight hold stamp races.
    if (MOVE_HOLD_KINDS.has(kind) && scheduledServiceId && await moveHoldActive(scheduledServiceId)) {
      logger.info(`[appt-remind] ${kind} email for ${scheduledServiceId} held at the provider handoff — grouped move in progress`);
      return { ok: false, held: true, reason: 'move_hold' };
    }
    if (kind === 'confirmation') {
      return await AppointmentEmail.sendAppointmentConfirmationEmail({ customerId, scheduledServiceId, appointmentTime: apptTime, serviceLabel, rescheduleUrl: resolvedRescheduleUrl, idempotencyKey: emailIdempotencyKey || undefined, ...dayOnlyArg(dayOnly, dayOnlyStrict) });
    }
    if (kind === '72h' || kind === '24h') {
      return await AppointmentEmail.sendAppointmentReminderEmail({ customerId, scheduledServiceId, appointmentTime: apptTime, serviceLabel, kind, rescheduleUrl: resolvedRescheduleUrl, cardHoldPolicyNote: cardHoldNote, idempotencyKey: emailIdempotencyKey || undefined, ...optedOutHolderFallbackArg(skipOptedOutHolderFallback), ...dayOnlyArg(dayOnly, dayOnlyStrict) });
    }
    return { ok: false, reason: 'unsupported_kind' };
  } catch (err) {
    logger.error(`[appt-remind] ${kind} email send error for ${customerId}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// Send the email version of an appointment notice after the SMS could not be
// delivered. Returns true if the email was sent. On no-email-on-file, raises the
// no-channel admin alert. Best-effort — never throws.
// `smsOutcome` (optional): the caller's out-param — a grouped-move hold at
// the email handoff is recorded there as MOVE_HOLD so the notice defers
// (row unmarked, visit claim released) instead of reading as suppressed.
async function deliverAppointmentEmailFallback({ kind, customerId, scheduledServiceId = null, apptTime = null, serviceLabel = 'service', cardHoldNote = null, smsOutcome = null, emailIdempotencyKey = null, requestedChannel = 'sms', dayOnly }) {
  if (!customerId) return false;
  const res = await sendAppointmentNoticeEmail({ kind, customerId, scheduledServiceId, apptTime, serviceLabel, cardHoldNote, emailIdempotencyKey, requestedChannel, ...dayOnlyArg(dayOnly) });
  if (res?.reason === 'preferences_unavailable') {
    if (smsOutcome) {
      smsOutcome.retryable = true;
      smsOutcome.blockedCode = 'REMINDER_PREFERENCES_HOLD';
    } else {
      // The status callback has no open reminder claim to retry. Preserve
      // its owed fallback on the existing durable office exception rail.
      await handOffToOffice(
        'Appointment fallback needs a consent check',
        `App and backup text delivery failed for the ${kind} notice. Verify current email consent and appointment details before sending its email fallback${scheduledServiceId ? ` (service ${scheduledServiceId})` : ''}.`,
        { link: `/admin/customers?customerId=${customerId}`, dedupeKey: `appointment-app-fallback:${emailIdempotencyKey || `${customerId}:${scheduledServiceId}:${kind}:${apptTime ? new Date(apptTime).getTime() : 'unknown'}`}`, metadata: { customerId, scheduledServiceId, kind, reason: 'reminder_preferences_unavailable' } },
      );
    }
    return false;
  }
  if (res?.ok) {
    logger.info(`[appt-remind] ${kind} email fallback sent for customer ${customerId} (SMS undeliverable)`);
    return true;
  }
  // Grouped-move hold at the handoff: a deferral, not an unreachable
  // customer — no alert; the caller's unmarked row retries after release.
  // Surfaced as MOVE_HOLD (GH codex r5 P1): a bare false here read as
  // "neither channel reached them" to the reminder cron, which finalized
  // the visit effect as suppressed and closed the row — every member's
  // only reminder lost instead of retried after the move.
  if (res?.held) {
    if (smsOutcome) smsOutcome.blockedCode = 'MOVE_HOLD';
    return false;
  }
  if ((res?.skipped && res.reason === 'missing_email') || res?.blocked) {
    // No usable channel: the SMS failed and email is either unavailable (no
    // address on file) or suppressed (hard bounce / spam complaint / do-not-email,
    // which block even transactional sends). Alert a human to reach the customer.
    await alertNoReachableChannel({
      customerId,
      kind,
      scheduledServiceId,
      emailReason: res?.blocked ? 'suppressed' : 'missing',
    });
  } else if (res?.reason !== 'unsupported_kind') {
    logger.warn(`[appt-remind] ${kind} email fallback not sent for customer ${customerId}: ${res?.reason || res?.error || 'unknown'}`);
  }
  return false;
}

// ── Reschedule / cancellation email (GATE_MOVE_NOTICE_EMAIL) ──
// Owner 2026-10-24 "reschedule email": a customer whose line cannot take texts
// (a landline, a number a carrier bounced) heard nothing when a visit moved or
// was cancelled, because those two notices had no email version. With the gate
// on, a reschedule or cancellation text that reached nobody, or that a carrier
// later bounced (handleUndeliveredSms), is followed by the same notice by
// email. A held text (send window, visit move, unreadable settings) is a
// deferral, never a reason to email. No usable email raises the same
// no-channel alert the other appointment notices use.
const NOTICE_HOLD_CODES = ['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'];
// The texts' message types (a bounced text's original_message_type) → the email kind.
const MOVE_NOTICE_KINDS = new Map([['appointment_rescheduled', 'rescheduled'], ['appointment_cancelled', 'cancelled']]);
const MOVE_NOTICE_SENDERS = {
  rescheduled: (args) => AppointmentEmail.sendAppointmentRescheduledEmail(args),
  cancelled: (args) => AppointmentEmail.sendAppointmentCancelledEmail(args),
};
// The reschedule text's own stale statuses (admin-schedule sendRescheduleNoticeForVisit).
const MOVE_NOTICE_TERMINAL = new Set(['cancelled', 'completed', 'skipped', 'no_show']);
// A text its own pre-dispatch check refused is no delivery failure either: the
// notice is no longer this sender's (a reclaimed cancellation lease, a restored
// visit, a fence read that failed) or no longer true (the reschedule check: the
// visit moved again, ended or is gone). No email for those, nor for a hold.
const MOVE_NOTICE_REFUSALS = new Set([...NOTICE_HOLD_CODES, 'PRE_DISPATCH_CHECK_FAILED', 'notice_claim_lost',
  'appointment_restored', 'appointment_moved', 'appointment_terminal', 'appointment_missing']);

// Is the notice still true, and still this sender's? A cancellation: the
// visit is still cancelled, the reminder row still carries the notice's claim
// token (a newer cancellation, or the sweep, re-claims with its own), and the
// restoration count is the one stamped when the text went out (a cancel →
// restore → cancel again belongs to the newer notice, which may have asked
// for none). A reschedule: the visit is live, its slot is ahead, and the
// shared send guard finds that slot unchanged and no grouped move holding it.
// Read fresh: deliverMoveNoticeEmail runs it first, and the email sender runs
// it again at its dispatch boundary. A read error, or a cancellation with no
// stamp, means no.
async function moveNoticeStillCurrent({ kind, scheduledServiceId, apptTime, cancellation }) {
  const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('status');
  if (!svc) return false;
  if (kind === 'cancelled') return cancellationStillOwned(svc, scheduledServiceId, cancellation);
  // 'rescheduled' waits for a new time and still holds its old one.
  if (MOVE_NOTICE_TERMINAL.has(String(svc.status)) || svc.status === 'rescheduled' || apptTime.getTime() <= Date.now()) return false;
  return !(await require('./visit-groups').appointmentSendHeld(scheduledServiceId, apptTime.getTime()));
}

// The customer's own choices, read as the text read them (visit-aware, so a
// quiet rental's toggles apply): portal-wide email off means no email, and a
// reschedule follows the appointment confirmation switch, as its text does
// (purpose appointment_confirmation). A cancellation has no switch of its own.
// An unreadable row means no email.
async function moveNoticeEmailAllowed(kind, customerId, scheduledServiceId) {
  const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
  if (prefs.unavailable || !prefs.emailEnabled) return false;
  return kind === 'cancelled' || prefs.appointmentConfirmation;
}

async function cancellationStillOwned(svc, scheduledServiceId, { token, restorations } = {}) {
  if (String(svc.status) !== 'cancelled' || !token) return false;
  const owned = await db('appointment_reminders')
    .where({ scheduled_service_id: scheduledServiceId })
    .where('cancellation_notice_at', token)
    .first('id');
  return Boolean(owned) && await require('./cancel-generation-fence').countRestorations(db, scheduledServiceId) === restorations;
}

// One email per notice. A reschedule:
// `appointment.rescheduled:<visit>:<slot ms, or 'na' for no known window>:<notice stamp>[:stop]`.
// The slot segment is where every appointment email key keeps the promised
// slot ('na' as apptStamp writes it), and the no-show detector reads it there
// (its email recovery and recall); the notice's own stamp (the sender's write
// time, carried on the text's audit rows as move_notice_at, so a carrier
// bounce of any recipient's text rebuilds the same key) keeps an A → B → A
// move from deduping into the first A notice. `:stop` marks a notice that
// spoke for a grouped stop (its text's notificationEventKey), which the
// detector's recovery reads when the attempt row is missing. A cancellation:
// its restoration count (cancellationNoticeStamp), so a retried cancellation
// text (the sweep re-claims with a new token) keeps its key and a cancel
// after a restore gets a new one.
function moveNoticeEmailKey(kind, scheduledServiceId, { apptTime, windowUnknown, notificationEventKey, noticeAt, cancellation }) {
  if (kind === 'cancelled') return `appointment.cancelled:${scheduledServiceId}:r${cancellation?.restorations}`;
  const slot = windowUnknown ? 'na' : apptTime.getTime();
  return `appointment.rescheduled:${scheduledServiceId}:${slot}:${new Date(noticeAt).getTime()}${notificationEventKey ? ':stop' : ''}`;
}

// The cancellation a cancellation text belongs to, stamped on its audit rows:
// the notice's claim token (cancel_notice_at) and the visit's restoration
// count (cancel_restorations) when the text went out. Read only with the gate
// on; a failed read stamps nothing, which keeps the email off
// (moveNoticeStillCurrent) and never touches the text.
async function cancellationNoticeStamp(scheduledServiceId, noticeToken) {
  if (!require('../config/feature-gates').moveNoticeEmailLive()) return {};
  const { countRestorations } = require('./cancel-generation-fence');
  return countRestorations(db, scheduledServiceId).then(
    (n) => ({ cancel_notice_at: new Date(noticeToken).toISOString(), cancel_restorations: n }),
    () => ({}),
  );
}

// The stamp, as the email's binding (moveNoticeStillCurrent, moveNoticeEmailKey).
function cancellationBinding(stamp) {
  return { token: stamp.cancel_notice_at, restorations: stamp.cancel_restorations };
}

// The email version of a reschedule or cancellation text that reached nobody.
// `sendOutcome` is the text's out-param: a hold or a pre-dispatch refusal there
// means the text was deferred or no longer this sender's, not lost
// (MOVE_NOTICE_REFUSALS). `cancellation` binds a cancellation email to its own
// notice (cancellationNoticeStamp). Returns true when the email went out.
// Never throws.
async function deliverMoveNoticeEmail({ kind, customerId, scheduledServiceId, apptTime, serviceLabel, arrivalWindow, windowUnknown, notificationEventKey, noticeAt, cancellation, sendOutcome, dayOnly }) {
  try {
    if (!require('../config/feature-gates').moveNoticeEmailLive() || !customerId || !scheduledServiceId) return false;
    if (MOVE_NOTICE_REFUSALS.has(sendOutcome?.blockedCode)) return false;
    if (!(await moveNoticeEmailAllowed(kind, customerId, scheduledServiceId))) return false;
    const stillCurrent = () => moveNoticeStillCurrent({ kind, scheduledServiceId, apptTime, cancellation });
    if (!(await stillCurrent())) {
      logger.info(`[appt-remind] ${kind} email for ${scheduledServiceId} not sent: the notice is no longer current`);
      return false;
    }
    const res = await MOVE_NOTICE_SENDERS[kind]({
      customerId, scheduledServiceId, appointmentTime: apptTime, serviceLabel, arrivalWindow, windowUnknown, notificationEventKey, stillCurrent,
      idempotencyKey: moveNoticeEmailKey(kind, scheduledServiceId, { apptTime, windowUnknown, notificationEventKey, noticeAt, cancellation }),
      // GATE_DAY_ONLY_PROMISE part B2: a day-only reschedule text is followed by the day-only email (kind 'rescheduled' only).
      ...require('./day-only-move-notice').moveEmailDayArg(dayOnly, kind),
    });
    if (res?.ok) {
      logger.info(`[appt-remind] ${kind} email sent for ${scheduledServiceId} (the text reached nobody)`);
      return true;
    }
    // No address on file, or every address suppressed: a person must reach them.
    if (res?.blocked || res?.reason === 'missing_email') {
      await alertNoReachableChannel({ customerId, kind, scheduledServiceId, emailReason: res.blocked ? 'suppressed' : 'missing' });
    } else {
      logger.warn(`[appt-remind] ${kind} email for ${scheduledServiceId} not sent: ${res?.reason || res?.error}`);
    }
    return false;
  } catch (err) {
    logger.error(`[appt-remind] ${kind} email for ${scheduledServiceId} failed: ${err.message}`);
    return false;
  }
}

// handleUndeliveredSms: the email a bounced appointment text owes. With the
// gate on, a reschedule or cancellation text owes its own. Off, a reschedule
// text (purpose appointment_confirmation) keeps today's confirmation email and
// a cancellation text owes nothing.
async function handleCustomerlessBounce(kind, audit) {
  if (kind === 'multihour_hold') await require('./estimate-multihour-sms').recoverBouncedHoldSms({ audit, customerId: null, logger });
}
async function handleTerminalBouncedNotice({ kind, audit, customer, customerId, scheduledServiceId }) {
  if (kind === 'multihour_hold') {
    await require('./estimate-multihour-sms').recoverBouncedHoldSms({ audit, customerId, logger });
    return;
  }
  if (!looksLikeEmail(customer.email)) {
    await alertNoReachableChannel({ customerId, kind, scheduledServiceId });
  }
}

function bouncedNoticeKind(audit) {
  const mtype = audit.metadata?.original_message_type || '';
  if (mtype === 'estimate_accepted_multihour_hold') return 'multihour_hold';
  if (MOVE_NOTICE_KINDS.has(mtype) && require('../config/feature-gates').moveNoticeEmailLive()) return MOVE_NOTICE_KINDS.get(mtype);
  return PURPOSE_TO_KIND[audit.purpose] || MTYPE_TO_KIND[mtype];
}

// A carrier bounced a reschedule or cancellation text: email the notice that
// text carried, from the visit's reminder row and the text's own audit row
// (the slot it quoted, its move stamp, an unknown-window note).
// The time a bounced notice's email quotes. A reschedule: the slot its text
// quoted, as the text's audit row records it (rendered_slot_ms, or
// move_notice_slot_ms for a windowless notice, whose promised slot safeSend
// leaves out). With neither, no email: the reminder row's current time may
// belong to a later move that sent no notice, and the freshness check would
// pass it against itself. A cancellation quotes no slot; its date is the
// reminder row's, which its claim binding (cancellationStillOwned) proves is
// still the same cancellation.
function bouncedNoticeTime(kind, meta, row) {
  // A day-only text records no rendered slot; its queued-and-replayed twin keeps only B1's promise fields, so the guard slot
  // (guard_slot_ms) is the last place the quoted slot survives.
  const quoted = [meta.rendered_slot_ms, meta.move_notice_slot_ms, meta.guard_slot_ms]
    .filter((ms) => ms != null).map(Number).find(Number.isFinite);
  if (quoted !== undefined) return new Date(quoted);
  return kind === 'cancelled' && row?.appointment_time ? new Date(row.appointment_time) : null;
}

// The visit's service, or every job of a combined cancellation that is still cancelled.
async function bouncedServiceLabel(meta, row) {
  const together = meta.cancel_visit_ids && await require('./linked-visits-cancel').linkedServices(meta.cancel_visit_ids, visitServiceNames);
  return together ? `visit for ${together}` : meta.service_label || smsServiceLabelStored(row.service_type);
}

// A bounced moved text that stood for several linked jobs (linked-visits-move.js): each job gets its own email, by what the text
// said about it, checked on its own: its home, its hour, moved again since. A text about one job is that job's.
async function deliverBouncedMoveNoticeEmail({ kind, audit, customerId, scheduledServiceId }) {
  const { digest_members: members = [], digest_service_ids: _ids, linked_scheduled_service_ids: _linked, ...meta } = audit.metadata || {};
  if (kind !== 'rescheduled' || members.length < 2) {
    await emailBouncedJob({ kind, audit, customerId, scheduledServiceId });
    return;
  }
  const { PROMISE_META_KEYS } = require('./time-promise');
  for (const key of [...PROMISE_META_KEYS, 'rendered_slot_ms', 'move_notice_slot_ms']) delete meta[key];
  for (const member of members) {
    await emailBouncedJob({ kind, audit: { ...audit, metadata: { ...meta, ...member } }, customerId, scheduledServiceId: member.scheduled_service_id });
  }
}

async function emailBouncedJob({ kind, audit, customerId, scheduledServiceId }) {
  const meta = audit.metadata || {};
  const row = scheduledServiceId
    ? await db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId }).first('appointment_time', 'service_type').catch(() => null)
    : null;
  const apptTime = row ? bouncedNoticeTime(kind, meta, row) : null;
  if (!apptTime) {
    logger.info(`[appt-remind] bounced ${kind} notice for ${scheduledServiceId}: no quoted time on record, no email`);
    return;
  }
  // GATE_DAY_ONLY_PROMISE part B2: a bounced DAY-ONLY reschedule text (window_unknown only because it quoted no window) goes
  // through B1's delayed-send chokepoint (revalidateDelayedDaySend) before its recovery email: 'day' -> the day-only email;
  // 'window' (inside the cutoff, the 24-hour reminder off) -> today's window email; 'suppress' (a later
  // promise already stands, or none can be read) -> no email.
  const dayText = kind === 'rescheduled' && isDayPromise(meta);
  let dayOnly = false;
  if (dayText) {
    const verdict = await revalidateDelayedDaySend({ customerId, scheduledServiceId, apptTime, noticeAt: meta.move_notice_at || audit.created_at });
    if (verdict === 'suppress') {
      logger.info(`[appt-remind] bounced day-only ${kind} text for ${scheduledServiceId}: a later promise already stands (or none can be read) - recovery email suppressed as stale`);
      return;
    }
    dayOnly = verdict === 'day';
  }
  const windowUnknown = meta.window_unknown === true && !dayText;
  await deliverMoveNoticeEmail({
    kind, customerId, scheduledServiceId, apptTime,
    serviceLabel: await bouncedServiceLabel(meta, row),
    arrivalWindow: windowUnknown ? require('../utils/sms-time-format').UNKNOWN_ARRIVAL_WINDOW : formatArrivalWindow(apptTime),
    windowUnknown,
    notificationEventKey: meta.notificationEventKey,
    noticeAt: meta.move_notice_at || audit.created_at,
    cancellation: cancellationBinding(meta),
    ...dayOnlyArg(dayOnly),
  });
}

// The {window} phrase of a reschedule notice: the 2-hour arrival window, same
// phrase as the reminders. A windowless visit resolves to a bookkeeping 08:00
// slot, so it gets the reminders' unknown-window phrase, never a window nobody
// chose.
function rescheduleWindowPhrase(resolved, apptTime) {
  return resolved?.windowless ? require('../utils/sms-time-format').UNKNOWN_ARRIVAL_WINDOW : formatArrivalWindow(apptTime);
}

// The window of a reschedule notice's email version: the phrase its text
// quotes, and whether that is the unknown-window phrase (a windowless visit's
// notice promises no slot).
function rescheduleEmailWindow(resolved, apptTime) {
  return { arrivalWindow: rescheduleWindowPhrase(resolved, apptTime), windowUnknown: resolved?.windowless === true };
}

// The operator's line for a cancellation text (handleCancellation's outcome):
// [notified, message]. An email that went out in its place counts as notified.
// `ids` whose cancellation text still goes to the same people as `id`'s. Contacts can change between the cancel and a later
// send: a job that no longer matches is left out of this text rather than named to somebody else.
async function sameRecipients(ids, id) {
  const keyOf = (one) => AppointmentReminders.cancellationRecipientKey(one);
  const key = await keyOf(id);
  const kept = [];
  for (const one of ids) if (String(one) === String(id) || await keyOf(one) === key) kept.push(one);
  if (kept.length < ids.length) logger.error(`[appt-remind] cancelled with ${id} but its contacts changed since, not in the text: ${ids.filter((one) => !kept.includes(one)).join(', ')}`);
  return kept;
}

// A stale claim held by jobs cancelled together: those whose text goes to other people by now get a claim of their own, already
// due, so the next sweep sends them theirs. Returns the rest. A plan's visits stay one group.
async function splitByRecipient(group, token) {
  const ids = group.map((g) => g.scheduled_service_id);
  if (ids.length < 2 || !(await require('./linked-visits-cancel').cancelledWith(ids)).length) return group;
  const kept = await sameRecipients(ids, ids[0]);
  const apart = group.filter((g) => !kept.includes(g.scheduled_service_id)).map((g) => g.reminder_id);
  if (apart.length) {
    await db('appointment_reminders').whereIn('id', apart).where('cancellation_notice_at', token)
      .update({ cancellation_notice_at: new Date(token.getTime() - 16 * 60000), updated_at: new Date() });
  }
  return group.filter((g) => kept.includes(g.scheduled_service_id));
}

// What one text about several cancelled visits says. Jobs cancelled together (linked-visits-cancel.js), also when the sweep
// recovers their text, are named with their day and fall back to email as a single cancel does (sendCancellationNotice).
// A plan's visits are named by the plan and have no email version.
async function combinedCancelNotice(targetIds, record, options, noticeToken) {
  const { cancelledWith, linkedServices } = require('./linked-visits-cancel');
  const ids = await sameRecipients(await cancelledWith(targetIds), record.scheduled_service_id);
  const services = ids.length ? await linkedServices(ids, visitServiceNames) : null;
  if (!services) {
    const scope = options.scope === 'series' ? 'recurring series' : 'future recurring appointments';
    const key = 'appointment_series_cancelled';
    return { templateKey: key, messageType: key, stamp: {}, email: async () => false, words: { service_type: smsServiceLabelStored(options.serviceType || record.service_type), scope } };
  }
  const apptTime = new Date(record.appointment_time);
  // `cancel_visit_ids`: a text that bounces later still names them in its email (bouncedServiceLabel).
  const stamp = { ...await cancellationNoticeStamp(record.scheduled_service_id, noticeToken), cancel_visit_ids: ids };
  return {
    templateKey: 'appointment_linked_cancelled', messageType: 'appointment_cancelled', stamp,
    words: { services, day: formatDay(apptTime), date: formatDate(apptTime) },
    email: (sendOutcome) => deliverMoveNoticeEmail({
      kind: 'cancelled', customerId: record.customer_id, scheduledServiceId: record.scheduled_service_id, apptTime,
      serviceLabel: `visit for ${services}`, cancellation: cancellationBinding(stamp), sendOutcome,
    }),
  };
}

function cancellationNoticeReport(noticeSent, emailed) {
  if (noticeSent) return [true, null];
  if (emailed) return [true, 'The text could not be delivered, so the customer got the cancellation notice by email.'];
  return [false, 'customer was not notified (no eligible recipient, opted out, or the text was blocked)'];
}

// Deliver an appointment notice honoring the customer's channel preference
// (sms | email | both). `smsAttempt` is an async closure that performs the
// real SMS send and resolves true when the customer was reached by text.
//   'sms'   → SMS first; on delivery failure fall back to email (legacy default)
//   'email' → email only; if there is no usable email, fall back to SMS so the
//             customer is still reached (no admin alert unless BOTH fail)
//   'both'  → send SMS and email
// Returns true if the customer was reached on any channel. Best-effort.
//
// `smsOutcome` (optional): the same out-param object the caller passed into
// safeSendAppointment. When the SMS leg was refused by the send-window
// boundary re-check at the provider handoff (blockedCode QUIET_HOURS_HOLD —
// the reminderSendWindowHold pre-check passed at 19:59 but the clock crossed
// 20:00 during the template/link/lookup awaits), the notice is DEFERRED, not
// failed: no email fallback, no no-channel alert. Callers see false + the
// blockedCode and leave their row unmarked so the next cron tick re-decides
// (72h/confirmation re-send at 8:00 AM; the 24h branch's own pre-check
// applies the same-day skip ruling).
// GATE_CALL_GIVEN_VISIT_TEXTS (owner 2026-11-24, "yes, visit only"): a person the caller named on the call that booked THIS
// visit gets this visit's confirmation and 72 h / 24 h reminders, and nothing else, whatever channel the account holder
// chose (a holder on email still has the person texted). Dispatched ONCE per notice from here, after the holder's own
// delivery, with its own entry checks and its own outcome: the holder's result below is never changed by it. Entry rule
// as for the account contacts: no account contact at all, or a callback-number hold on the visit, sends nothing.
// call-visit-recipient.js decides who is owed the text, writes its informational copy (no reschedule or tracker link,
// the same day-only promise as the holder's), honors their existing declines and the send window, and persists a held
// text; no customer, slot, consent stamp or opt-in row is written. Never throws.
async function closePreferenceSkippedConfirmation(record, { scheduledServiceId, customerId, apptTime, prefs, recheckBeforeSend }) {
  if (require('./call-visit-recipient').onsiteAutoTextsGateLive() && scheduledServiceId) {
    if (recheckBeforeSend) {
      const fresh = await db('appointment_reminders').where({ id: record.id }).first('appointment_time', 'cancelled', 'confirmation_sent', 'move_hold_until');
      const freshAt = fresh?.appointment_time ? new Date(fresh.appointment_time).getTime() : null;
      if (!fresh || fresh.cancelled || fresh.confirmation_sent || (fresh.move_hold_until && new Date(fresh.move_hold_until).getTime() > Date.now()) || (freshAt != null && freshAt !== apptTime.getTime())) return false;
    }
    await dispatchAdminOnSiteOnlyLeg({ kind: 'confirmation', customerId, scheduledServiceId, dayOnly: await confirmationDayOnly(record, { scheduledServiceId, apptTime, prefs }) });
  }
  await db('appointment_reminders').where({ id: record.id }).update({ confirmation_sent: true, confirmation_sent_at: new Date() });
  logger.info(`[appt-remind] Confirmation skipped by preference for customer ${customerId}`);
  return false;
}
async function acquireGroupedAdminReminderClaim(svcVisitId, scheduledServiceId, tierKey) {
  if (!svcVisitId) return { status: 'send', owns: false };
  const vg = require('./visit-groups');
  const claim = await vg.claimVisitNotification({ id: scheduledServiceId, visit_id: svcVisitId }, tierKey);
  if (claim?.state === 'taken') return { status: 'taken', owns: false };
  if (claim && (claim.state === 'in_flight' || claim.state === 'error')) return { status: 'defer', owns: false };
  return { status: 'send', owns: claim?.state === 'owner', vg, claim };
}
async function runFencedAdminOnSiteReminder({ r, svcVisitId, tier, apptTime, prefs }) {
  const tierKey = tier === '72h' ? 'reminder_72h' : 'reminder_24h';
  const lease = await acquireGroupedAdminReminderClaim(svcVisitId, r.scheduled_service_id, tierKey);
  if (lease.status !== 'send') return lease.status === 'taken';
  const startAt = lease.owns ? ((await visitReminderCopyInputs(svcVisitId, r))?.apptTime || apptTime) : apptTime;
  const dayOnly = tier === '72h' ? await dayOnlyForSend({ id: r.scheduled_service_id, startAt, reminder24hEnabled: reminder24hWillSend(prefs) }) : false;
  const stillOwnsClaim = lease.owns ? () => lease.vg.renewNotificationLease(svcVisitId, tierKey, lease.claim.token, { dedupeKey: lease.claim.dedupeKey }) : undefined;
  if (stillOwnsClaim && !(await stillOwnsClaim())) return false;
  const sibs = lease.owns ? await db('scheduled_services').where({ visit_id: svcVisitId }).whereNotIn('status', ['cancelled', 'skipped', 'completed']).pluck('id') : [];
  const ran = await withReminderSendFence(r, tier, async () => {
    const seen = new Set();
    for (const sid of [...new Set([r.scheduled_service_id, ...sibs])]) await dispatchAdminOnSiteOnlyLeg({ kind: tier, customerId: r.customer_id, scheduledServiceId: sid, dayOnly, stillOwnsClaim, seenPhones: seen });
    return true;
  });
  if (lease.owns) await lease.vg.finalizeVisitNotification(svcVisitId, tierKey, ran === null ? 'retry' : 'sent', new Date(), lease.claim.token, { dedupeKey: lease.claim.dedupeKey });
  return ran !== null;
}
async function handlePreferenceSkippedReminder({ r, svcVisitId, tier, apptTime, now, prefs, hoursFromBookingToAppt, results }) {
  const vr = require('./call-visit-recipient');
  const tierKey = tier === '72h' ? 'reminder_72h' : 'reminder_24h';
  const eligible = tier === '72h' ? hoursFromBookingToAppt >= 72 : etDateString(apptTime) === etDateString(addETDays(now, 1));
  if (vr.onsiteAutoTextsGateLive() && r.scheduled_service_id && eligible) {
    let owed;
    try { owed = await vr.contactsForVisit(r.scheduled_service_id, tierKey, { adminOnSiteOnly: true, readOnly: true, enforceRowGate: true, throwOnError: true }); } catch (err) {
      logger.warn(`[appt-remind] ${tier} admin on-site lookup unreadable for ${r.scheduled_service_id} (${err.code || err.name || 'error'}) — leaving unmarked`);
      return;
    }
    if (owed.length > 0 && !(await runFencedAdminOnSiteReminder({ r, svcVisitId, tier, apptTime, prefs }))) return;
  }
  const patch = tier === '72h' ? { reminder_72h_sent: true, reminder_72h_sent_at: new Date() } : { reminder_24h_sent: true, reminder_24h_sent_at: new Date() };
  const closed = await db('appointment_reminders').where({ id: r.id }).where('appointment_time', r.appointment_time).update(patch);
  if (closed === 0) logger.info(`[appt-remind] ${tier} preference-skip close skipped for ${r.scheduled_service_id} — appointment moved during scan; leaving re-armed row`);
  else { logger.info(`[appt-remind] Skipping ${tier} reminder for ${r.scheduled_service_id} — disabled by customer preference`); results.skipped++; }
}
async function dispatchAdminOnSiteOnlyLeg({ kind, customerId, scheduledServiceId, dayOnly = false, stillOwnsClaim, seenPhones }) {
  const vr = require('./call-visit-recipient');
  const recipientKind = vr.onsiteAutoTextsGateLive() && scheduledServiceId ? vr.kindForNotice(kind) : null;
  if (!recipientKind) return;
  try {
    if ((stillOwnsClaim && !(await stillOwnsClaim())) || await callbackNumberHoldActiveForVisit({ scheduledServiceId })) return;
    const gate = recipientKind === 'confirmation' ? async (c) => ((await confirmationLoggedForVisitPhone({ scheduledServiceId, phone: c.phone }).catch(() => false)) ? 'skip' : 'send') : null;
    await vr.notifyVisitRecipients({ scheduledServiceId, kind: recipientKind, customerId, excludePhones: seenPhones ? [...seenPhones] : [], dayOnly: dayOnly === true, adminOnSiteOnly: true, gate, coveredPhones: seenPhones });
  } catch (err) { logger.warn(`[appt-remind] admin on-site ${kind} for visit ${scheduledServiceId} skipped: ${err.code || err.name || 'error'}`); }
}

async function dispatchVisitOnlyLeg({ kind, customerId, scheduledServiceId, dayOnly, stillOwnsClaim, servedPhones = [] }) {
  const visitRecipients = require('./call-visit-recipient');
  const recipientKind = visitRecipients.anyGateLive() && scheduledServiceId ? visitRecipients.kindForNotice(kind) : null;
  if (!recipientKind) return;
  try {
    if (stillOwnsClaim && !(await stillOwnsClaim())) return;
    const { customer } = await getCustomerAndTech(customerId, null);
    // A customer with no preferences row is on the defaults, as for every other transactional sender; only an UNREADABLE row holds.
    const prefs = (await visitPrefsRow(customerId, scheduledServiceId)) ?? {};
    if (!customer || prefs === PREFS_UNAVAILABLE || prefs.__prefsUnavailable === true) return;
    if (await callbackNumberHoldActiveForVisit({ scheduledServiceId })) return;
    const { contacts } = await resolveNoticeContacts(customer, prefs, visitRecipients.messageTypeFor(recipientKind), visitRecipients.purposeFor(recipientKind));
    const mode = visitRecipients.dispatchModeForContacts(contacts.length);
    if (!mode) return;
    const coveredPhones = new Set(servedPhones);
    const confGate = (sid) => (recipientKind === 'confirmation' ? async (contact) => ((await confirmationLoggedForVisitPhone({ scheduledServiceId: sid, phone: contact.phone }).catch(() => false)) ? 'skip' : 'send') : undefined);
    await visitRecipients.notifyVisitRecipients({
      scheduledServiceId,
      kind: recipientKind,
      customerId,
      // Only the numbers the notice really TEXTED: a holder on email, or a contact whose text was held or failed, is not covered.
      excludePhones: servedPhones,
      dayOnly: dayOnly === true,
      ...visitRecipients.adminOnlyOpt(mode, coveredPhones),
      // A confirmation another sender already logged to this number (the call pipeline's own contact fan-out) is not sent twice.
      ...(recipientKind === 'confirmation' ? { gate: confGate(scheduledServiceId) } : {}),
    });
    await visitRecipients.notifyGroupedSiblingAdminOnSite({ scheduledServiceId, kind: recipientKind, customerId, coveredPhones, dayOnly: dayOnly === true, stillOwnsClaim, gateFor: confGate });
  } catch (err) {
    logger.warn(`[appt-remind] visit-only ${kind} for visit ${scheduledServiceId} skipped: ${err.code || err.name || 'error'}`);
  }
}

async function deliverAppointmentNotice(args) {
  const reached = await deliverHolderNotice(args);
  // A quiet home that speaks for the holder's day: its on-site people keep the quiet home's own path.
  if (args.lentHome) {
    await dispatchAdminOnSiteOnlyLeg({ ...args, dayOnly: args.dayState?.dayOnly, seenPhones: new Set(args.smsOutcome?.servedPhones) });
    return reached;
  }
  await dispatchVisitOnlyLeg({
    kind: args.kind,
    customerId: args.customerId,
    scheduledServiceId: args.scheduledServiceId,
    dayOnly: args.dayState?.dayOnly,
    stillOwnsClaim: args.stillOwnsClaim,
    servedPhones: args.smsOutcome?.servedPhones,
  });
  return reached;
}

async function deliverHolderNotice({ channel, kind, customerId, scheduledServiceId = null, apptTime = null, serviceLabel = 'service', rescheduleUrl = null, smsAttempt, smsOutcome = null, cardHoldNote = null, emailIdempotencyKey = null, stillOwnsClaim = null, dayState, skipOptedOutHolderFallback, lentHome }) {
  // LAST-moment unit-move hold check, at the one chokepoint every
  // confirmation/72h/24h leg passes — inline creation confirmations
  // included (codex #3609 r30 P1): a grouped move stamped after a caller's
  // earlier recheck must still win. Read fresh, fail open on a read error
  // (the hold is an availability guard, not a correctness gate — the
  // sweep-side checks stay authoritative). Returning false leaves the
  // caller's sent flags unmarked, so the send retries once the hold
  // clears or expires.
  // (The handoff-level rechecks — safeSend's pre-dispatch hold and
  // sendAppointmentNoticeEmail's pre-send hold — are the authority for
  // holds stamped DURING the awaits below; this entry check is the cheap
  // early exit. moveHoldActive fails closed — codex r28 P1.)
  if (scheduledServiceId && MOVE_HOLD_KINDS.has(kind) && await moveHoldActive(scheduledServiceId)) {
    logger.info(`[appt-remind] ${kind} for ${scheduledServiceId} held — grouped move in progress (move_hold_until)`);
    // Distinct hold code (codex r30 P1): a bare false reads as a
    // completed-but-undelivered send to the callers, which mark their
    // sent flags and suppress the message forever. MOVE_HOLD, like
    // QUIET_HOURS_HOLD, means "leave the flags, retry later".
    if (smsOutcome) smsOutcome.blockedCode = 'MOVE_HOLD';
    return false;
  }
  const ch = apptChannel(channel, { preserveAppChoice: kind === '72h' || kind === '24h' });
  // dayState (GATE_DAY_ONLY_PROMISE): { dayOnly } the caller decided; its SMS closure sets dayOnly false when the text
  // fell back to the window copy, so the email leg that follows never tells a different story than the text did.
  // Read when each email leg runs, not when this function starts. No dayState (every other caller) adds no key.
  const emailArgsNow = (allowSkip) => ({
    kind, customerId, scheduledServiceId, apptTime, serviceLabel, rescheduleUrl, cardHoldNote, emailIdempotencyKey,
    ...optedOutHolderFallbackArg(skipOptedOutHolderFallback, allowSkip),
    ...dayOnlyArg(dayState?.dayOnly, dayState?.smsDelivered),
  });
  // Both hold codes are deferrals with the same contract: no fallback
  // that would deliver the notice anyway, no alert, row left unmarked.
  const smsHeld = () => !!smsOutcome && NOTICE_HOLD_CODES.includes(smsOutcome.blockedCode);

  // Run the caller's SMS closure defensively. Some callers (e.g. the estimate
  // accept flow) throw on a blocked/undeliverable send; for email/both that must
  // not abort the email leg or bubble out of the booking/accept flow — treat a
  // throw as "not reached" so the email still goes out and the alert logic runs.
  // `stillOwnsClaim` — optional predicate from a caller that holds a
  // processing claim (the call-recording pass). Checked immediately before
  // EVERY leg: the caller's SMS closure cannot abandon the pass from inside
  // this helper — its return only leaves the closure — so once the claim
  // has moved, no later leg (the 'both' email) may go out on the
  // superseded pass's behalf (codex #3677 P1). Null = unconditional.
  const legPermitted = async () => !stillOwnsClaim || !!(await stillOwnsClaim());
  // A quiet home speaks for the holder's day only by a text that was accepted (reminder-day.js): without one, no email either.
  const sendEmailLeg = async (allowSkip) => ((!lentHome || smsOutcome?.textAccepted) && await legPermitted()) ? sendAppointmentNoticeEmail(emailArgsNow(allowSkip)) : { ok: false, reason: 'claim_lost' };
  const sendEmailFallback = async () => !lentHome && deliverAppointmentEmailFallback({ ...emailArgsNow(), smsOutcome, requestedChannel: ch });
  const runSms = async () => {
    if (!(await legPermitted())) return false;
    try {
      return await smsAttempt();
    } catch (err) {
      logger.warn(`[appt-remind] ${kind} SMS attempt threw for ${customerId}: ${err.message}`);
      return false;
    }
  };

  // The no-channel alert copy states the ACTUAL email failure — carry it
  // from whichever email result this path saw (suppressed vs missing).
  const emailReasonOf = (res) => (res?.blocked ? 'suppressed' : 'missing');

  if (ch === 'email') {
    const res = await sendEmailLeg();
    if (res?.ok) return true;
    // Claim moved: not an unreachable customer — no SMS fallback, no alert.
    if (res?.reason === 'claim_lost') return false;
    // Held at the handoff by a grouped move — defer the whole notice: no
    // SMS fallback (it would carry the same stale time), no alert.
    if (res?.held) {
      if (smsOutcome) smsOutcome.blockedCode = 'MOVE_HOLD';
      return false;
    }
    // No usable email (none on file / suppressed) — reach them by text instead.
    logger.info(`[appt-remind] ${kind} email channel unavailable for ${customerId} (${res?.reason || res?.error || 'unknown'}) — falling back to SMS`);
    const smsOk = await runSms();
    if (!smsOk && smsHeld()) {
      // Transient window hold, not an unreachable customer — no alert; the
      // caller leaves its row unmarked and the next tick retries (the email
      // leg is idempotent per occurrence, so re-running it is safe).
      logger.info(`[appt-remind] ${kind} SMS fallback for ${customerId} held at the send-window boundary — notice deferred`);
      return false;
    }
    if (!smsOk) await alertNoReachableChannel({ customerId, kind, scheduledServiceId, emailReason: emailReasonOf(res) });
    return smsOk;
  }

  if (ch === 'both') {
    const smsOk = await runSms();
    noteSmsDelivered(dayState, smsOk);
    if (!smsOk && smsHeld()) {
      // The SMS leg defers to the window; the EMAIL leg is not subject to
      // it and goes out NOW. Returning false still leaves the caller's row
      // unmarked, so the sweep/next tick re-runs this notice for the SMS
      // leg alone — the email send is idempotent per occurrence, so the
      // replay cannot double-deliver it. Holding the email with the SMS
      // (the old shape) lost BOTH legs for a night booking of a pre-8AM
      // visit: at 08:00 the past-appointment guard closes the row before
      // the sweep can deliver anything.
      const heldEmailRes = await sendEmailLeg(true);
      logger.info(`[appt-remind] ${kind} SMS leg for ${customerId} held at the send-window boundary — SMS deferred, email leg ${heldEmailRes?.ok ? 'sent now' : `not sent (${heldEmailRes?.reason || heldEmailRes?.error || 'unknown'})`}`);
      return false;
    }
    const emailRes = await sendEmailLeg(smsOk);
    const emailOk = !!emailRes?.ok;
    // Claim moved between the legs: the superseded pass sent nothing more,
    // and the replacement pass owns the notice — no alert.
    if (!smsOk && emailRes?.reason === 'claim_lost') return false;
    // Email leg held by a grouped move mid-flight and no SMS went out —
    // a whole-notice deferral, not an unreachable customer.
    if (!smsOk && emailRes?.held) {
      if (smsOutcome) smsOutcome.blockedCode = 'MOVE_HOLD';
      return false;
    }
    // SMS delivered, THEN the email leg was held (codex r44 uncapped): the
    // caller will close the row on this success, so the requested email
    // would silently drop. Re-arming would duplicate the accepted SMS —
    // hand the email leg durably to the office lane instead (the same
    // exception rail every other partial hold uses).
    if (smsOk && emailRes?.held) {
      const handedOff = await handOffToOffice(
        'Held appointment email needs a manual send',
        `The ${kind} email leg of a 'both'-channel notice was held by an in-progress visit move after the text was already delivered — send it from the composer once the stop settles${scheduledServiceId ? ` (service ${scheduledServiceId})` : ''}.`,
      );
      if (handedOff) logger.info(`[appt-remind] ${kind} email leg held after a delivered SMS — handed to the office lane`);
      return smsOk;
    }
    // Neither channel reached the customer — raise the same human-follow-up
    // alert the SMS-only path uses.
    if (!smsOk && !emailOk) await alertNoReachableChannel({ customerId, kind, scheduledServiceId, emailReason: emailReasonOf(emailRes) });
    return smsOk || emailOk;
  }

  // 'sms' default — unchanged behavior (except the boundary hold: a hold is
  // a deferral, and the night email fallback plus a marked row is exactly
  // what the send window exists to stop).
  const smsOk = await runSms();
  if (!smsOk && smsHeld()) {
    logger.info(`[appt-remind] ${kind} SMS for ${customerId} held at the send-window boundary — notice deferred`);
    return false;
  }
  if (!smsOk) {
    // A successful fallback email IS a real delivery (GH codex r2 P1):
    // callers that ledger the visit effect must see it, or a failed
    // finalize would skip the durable close and a sibling could resend.
    const fallbackOk = await sendEmailFallback();
    if (fallbackOk && smsOutcome) smsOutcome.fallbackEmailOk = true;
  }
  return smsOk;
}

// Serialize the reminder's delivery with recurring-series deferral. The
// existing customer-comms lock spans EVERY channel, including fallback and
// multi-contact sends. Take it after visit claims/copy preparation (their
// scheduling locks precede comms), then reject any stale scan under the lock.
// null means defer without closing flags or finalizing a visit claim as sent.
async function withReminderSendFence(row, tier, send, { extraLockCustomerId = null } = {}) {
  const { withCustomerCommsLock, lockCustomerComms } = require('../utils/customer-comms-lock');
  const { getHeldConnection } = require('../utils/cron-lock');
  const runFence = async (trx) => {
    const current = await trx('appointment_reminders')
      .where({
        id: row.id,
        customer_id: row.customer_id,
        appointment_time: row.appointment_time,
        cancelled: false,
        confirmation_sent: true,
        windows_preclosed: false,
        [`reminder_${tier}_sent`]: false,
      })
      .first('id');
    if (!current) return null;
    return send();
  };
  const lockIds = [...new Set([row.customer_id, extraLockCustomerId].filter(Boolean).map(String))].sort();
  if (lockIds.length > 1) {
    return db.transaction(async (trx) => {
      for (const id of lockIds) await lockCustomerComms(trx, id);
      return runFence(trx);
    }, { connection: getHeldConnection() });
  }
  return withCustomerCommsLock(db, row.customer_id, runFence, { connection: getHeldConnection() });
}

// Reconstruct an appointment's ET instant from its scheduled_services row —
// scheduled_date (DATE) + window_start (TIME) composed into the naive shape
// parseETDateTime expects. Returns null when the row or fields are missing.
// throwOnError (Codex #3153 r16 P1): fee-rail callers must distinguish "the
// visit genuinely has no time" (null — fee-free is correct) from "the
// lookup FAILED" (unresolved — a fee may still apply); the default
// fail-soft null is unchanged for every existing caller.
// Pure composer for the row shape above ({ scheduled_date, window_start }):
// null when either part is missing.
function composeScheduledApptTime(svc) {
  if (!svc) return null;
  const datePart = svc.scheduled_date instanceof Date
    ? svc.scheduled_date.toISOString().slice(0, 10)
    : String(svc.scheduled_date || '').slice(0, 10);
  const timePart = svc.window_start ? String(svc.window_start).slice(0, 8) : null;
  return (datePart && timePart) ? parseETDateTime(`${datePart}T${timePart}`) : null;
}

async function scheduledServiceApptTime(scheduledServiceId, { throwOnError = false } = {}) {
  try {
    const svc = await db('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('id', 'reservation_service_mix', 'scheduled_date', 'window_start');
    if (!svc) return null;
    svc.window_start = await require('./reservation-arrival').arrivalStartForService(db, svc);
    return composeScheduledApptTime(svc);
  } catch (err) {
    logger.warn(`[appt-remind] appt-time lookup failed for service ${scheduledServiceId}: ${err.message}`);
    if (throwOnError) throw err;
    return null;
  }
}

// Deliver a booking confirmation honoring the customer's account-level
// confirmation channel (sms | email | both). Self-service booking paths (portal
// self-book, estimate acceptance, call-created) send their own confirmation SMS
// instead of going through deliverConfirmation, so without this they would
// ignore an Email/Both preference. `smsAttempt` runs the caller's existing SMS
// send and resolves true when the customer was reached.
//
// The default 'sms' path is deliberately unchanged — it just runs smsAttempt, so
// existing customers see identical behavior. Only an explicit email/both
// preference routes through the channel-aware deliverAppointmentNotice (which
// adds the email send and the both-failed admin alert). Best-effort: a
// prefs-lookup failure falls back to the plain SMS send.
//
// `smsPermanentlyBlocked`: the caller already knows its SMS leg CANNOT deliver
// — not a transient failure or a send-window deferral some sweep will retry,
// but a consent gate that suppresses the text outright (the call pipeline's v2
// TCPA gate). On the default 'sms' channel that would otherwise leave the
// customer with no confirmation at all despite a usable email on file, so the
// blocked text falls back to the confirmation email (Codex #3361 r21 P1).
// Never for an opted-out account — the email path bypasses the
// sendCustomerMessage validator that suppresses their SMS. The email/both
// branches ignore the flag: deliverAppointmentNotice already runs its own
// email leg, and a second send here would double-deliver.
//
// `requireLiveVisitStatus`: repair/replay callers set this — their visit
// snapshot can be arbitrarily stale by the time this send runs, and a
// cancellation committed in that gap must win: a booking confirmation
// after a cancellation reads as a re-booking (Codex #3361 r27 P2). The
// status is re-read immediately before each delivery leg and the send is
// skipped (false) unless the visit is still pre-visit live; a failed read
// also skips — fail closed, the caller's repair rail retries. Booking-time
// callers omit it: they just created/confirmed the row in-flow.
async function deliverConfirmationByChannel({ customerId, scheduledServiceId = null, apptTime = null, serviceLabel = 'service', smsAttempt, smsPermanentlyBlocked = false, stillOwnsClaim = null, requireLiveVisitStatus = false }) {
  const visitStillLive = async () => {
    // A caller holding a processing claim whose claim has moved must not
    // send any leg — same per-leg gate deliverAppointmentNotice applies
    // (codex #3677 P1).
    if (stillOwnsClaim && !(await stillOwnsClaim())) return false;
    if (!requireLiveVisitStatus || !scheduledServiceId) return true;
    try {
      const row = await db('scheduled_services')
        .where({ id: scheduledServiceId })
        .first('status');
      return !!row && ['pending', 'confirmed', 'rescheduled'].includes(String(row.status || ''));
    } catch (liveErr) {
      logger.warn(`[appt-remind] confirmation live-status recheck failed for ${scheduledServiceId} — skipping send: ${liveErr.message}`);
      return false;
    }
  };
  let channel = 'sms';
  let confirmationOn = true;
  // Fail-closed marker for the email fallback below: getReminderPrefs
  // swallows a failed prefs LOOKUP into open defaults (confirmationOn=true),
  // so a transient DB error would otherwise read as "not opted out" and the
  // fallback would email a customer whose stored toggle may be false — the
  // email path bypasses the sendCustomerMessage validator that suppresses
  // the SMS for them (Codex #3361 r22 P1). The SMS legs stay fail-open as
  // before: their sends re-check the opt-out at the validator.
  let prefsKnown = false;
  try {
    const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
    channel = await resolveConfirmationChannel(prefs, { customerId, scheduledServiceId });
    confirmationOn = prefs.appointmentConfirmation;
    prefsKnown = !prefs.unavailable;
  } catch (err) {
    logger.warn(`[appt-remind] confirmation channel lookup failed for ${customerId}: ${err.message} — sending SMS`);
  }
  // Default 'sms', OR the customer opted out of New Appointment Confirmation:
  // run the caller's SMS send only. That send goes through sendCustomerMessage,
  // which already enforces the appointment_confirmation opt-out (suppressing it
  // for opted-out customers) — and we must NOT email them, because the email
  // path bypasses that validator.
  if (channel === 'sms' || channel === 'push' || !confirmationOn) {
    if (!(await visitStillLive())) return false;
    const smsOk = await smsAttempt();
    // The default-channel booking confirmation (the call pipeline's) does not pass deliverAppointmentNotice: the
    // visit-only leg is dispatched here, once, after the holder's own send. The call pipeline's own texts to the
    // account contacts are not tracked here, so the confirmation log (dispatchVisitOnlyLeg) keeps it from a repeat.
    await dispatchVisitOnlyLeg({ kind: 'confirmation', customerId, scheduledServiceId, dayOnly: false, stillOwnsClaim });
    if (smsOk || !smsPermanentlyBlocked || !confirmationOn || !prefsKnown) return smsOk;
    // Consent-blocked text on the default channel: reach them by email.
    // deliverAppointmentEmailFallback raises the no-channel human alert
    // itself when the email is missing/suppressed.
    let resolvedApptTime = apptTime;
    if (!resolvedApptTime && scheduledServiceId) {
      resolvedApptTime = await scheduledServiceApptTime(scheduledServiceId);
    }
    // Re-checked HERE, immediately before the email leg — the apptTime
    // resolution above widens the gap after the pre-SMS check.
    if (!(await visitStillLive())) return false;
    return deliverAppointmentEmailFallback({
      kind: 'confirmation',
      requestedChannel: channel,
      customerId,
      scheduledServiceId,
      apptTime: resolvedApptTime,
      serviceLabel,
    });
  }

  // email / both — resolve the appointment time for the email body when the
  // caller didn't pass one, so the confirmation email shows the right ET slot.
  let resolvedApptTime = apptTime;
  if (!resolvedApptTime && scheduledServiceId) {
    resolvedApptTime = await scheduledServiceApptTime(scheduledServiceId);
  }
  if (!(await visitStillLive())) return false;
  // Own outcome object so a MOVE_HOLD is visible here (uncapped codex
  // audit P1): without it, the hold returned a bare false and the
  // booking-time callers — who own the confirmation and registered it
  // sendConfirmation:false — never retried; the only confirmation was
  // permanently dropped. Held ⇒ re-arm the reminder row so the
  // stranded-confirmation sweep delivers (through this same channel
  // logic) once the move completes.
  const holdOutcome = {};
  const reached = await deliverAppointmentNotice({
    channel,
    kind: 'confirmation',
    customerId,
    scheduledServiceId,
    apptTime: resolvedApptTime,
    serviceLabel,
    smsAttempt,
    smsOutcome: holdOutcome,
    stillOwnsClaim,
  });
  if (!reached && holdOutcome.blockedCode === 'MOVE_HOLD' && scheduledServiceId) {
    try {
      // NEVER re-open a sibling-suppressed row (codex on-merge round): it
      // normally never delivers — re-arming it would send its own pristine-
      // label confirmation beside the slot owner's. When nothing re-armed
      // (suppressed or no row), the obligation goes to the office lane.
      const rearmed = await db('appointment_reminders')
        .where({ scheduled_service_id: scheduledServiceId, cancelled: false, suppressed_by_sibling: false })
        .update({ confirmation_sent: false, confirmation_sent_at: null, updated_at: new Date() });
      if (rearmed > 0) {
        logger.info(`[appt-remind] confirmation for ${scheduledServiceId} held (grouped move) — re-armed for the stranded-confirmation sweep`);
      } else {
        await handOffToOffice(
          'Held confirmation needs a manual send',
          `A confirmation for service ${scheduledServiceId} was held by an in-progress visit move and its reminder row cannot be re-armed (sibling-suppressed or missing) — send it from the composer once the stop settles.`,
        );
      }
    } catch (rearmErr) {
      // A transient failure here would otherwise drop the ONLY retry path
      // for a booking-owned confirmation (codex on-merge r2) — same
      // durable hand-off as the zero-row branch.
      logger.error(`[appt-remind] held confirmation re-arm failed for ${scheduledServiceId}: ${rearmErr.message}`);
      await handOffToOffice(
        'Held confirmation needs a manual send',
        `A confirmation for service ${scheduledServiceId} was held by an in-progress visit move and its reminder row could not be re-armed (${rearmErr.message}) — send it from the composer once the stop settles.`,
      );
    }
  }
  return reached;
}

function lastTenDigits(value) {
  return String(value || '').replace(/\D/g, '').slice(-10);
}

/**
 * Render an SMS body from sms_templates. If the template is missing/disabled,
 * callers skip the SMS rather than sending hardcoded customer copy.
 */
async function renderTemplate(templateKey, vars, context = {}, opts = undefined) {
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = opts
        ? await smsTemplatesRouter.getTemplate(templateKey, vars, context, opts)
        : await smsTemplatesRouter.getTemplate(templateKey, vars, context);
      if (body) return agreeWithServices(body, vars?.service_type);
    }
  } catch { /* fall through */ }
  logger.warn(`[appt-remind] SMS template ${templateKey} is missing or inactive`);
  return null;
}

// Quick Move "let the customer pick a day": the customer did not pick, so
// Auto-Dispatch booked the visit. The 72-hour reminder then says so. The
// hand-off stamps customer_pick_by (24 hours after its text) and the booking
// keeps it; Auto-Dispatch stamps last_auto_dispatch_at when it places the
// visit. A customer or staff move clears customer_pick_by, so only a visit
// Auto-Dispatch booked AFTER the deadline still matches. The visit needs a
// window: the text names the arrival window. Dark until a hand-off creates
// such a row.
const NO_PICK_REMINDER_KEY = 'reminder_72h_no_reply_v1';
// Goes in front of the reschedule link only, so a visit with no link never
// reads "Want a different time?" followed by nothing.
const NO_PICK_RESCHEDULE_ASK = 'Want a different time? ';

function isBookedAfterNoPick(svc) {
  if (!svc || !svc.customer_pick_by || !svc.last_auto_dispatch_at || !svc.window_start) return false;
  const pickBy = new Date(svc.customer_pick_by).getTime();
  const placedAt = new Date(svc.last_auto_dispatch_at).getTime();
  return Number.isFinite(pickBy) && Number.isFinite(placedAt) && placedAt > pickBy;
}

// GATE_DAY_ONLY_PROMISE part B1 (owner 2026-11-05 "D2 a", 2026-11-06 "office"): until the 24-hour reminder a customer is
// promised only the DAY. The booking confirmation and the 72-hour reminder of an office-booked first visit or a
// system-placed recurring visit then use the day rows below and record DAY_PROMISE_META (no slot, promise_level 'day').
// Customer picks, visits inside the 24.25 h cutoff and customers with the 24-hour reminder off keep today's window copy.
// The decision is services/time-promise.js dayOnlySendDecision; any failure answers false (window copy, the safe side).
const DAY_72H_KEY = 'reminder_72h_day_v1';
const DAY_72H_NO_PICK_KEY = 'reminder_72h_no_reply_day_v1';
const DAY_CONFIRMATION_KEYS = Object.freeze({ v2: 'appointment_confirmation_day_v2', v1: 'appointment_confirmation_day_v1' });

const optedOutHolderFallbackArg = (skip, allowSkip = true) => (skip && allowSkip ? { skipOptedOutHolderFallback: true } : {});

// Revalidate a promoted or App-routed 24h channel inside withReminderSendFence
// after acquiring customer-comms so a concurrent portal opt-out (selecting Text
// or turning email/SMS/reminder off) is honored before either send path runs.
async function recheckFenced24hChannel(r, prefs, channel24, { nightSkip = false, lend = null } = {}) {
  const promoted = prefs.reminder24hChannel === 'sms' && channel24 === 'both';
  if (!promoted && !(nightSkip && channel24 === 'push')) return { channel: channel24, rawPrefs: prefs.raw, promoted: false };
  const livePrefs = await getReminderPrefs(r.customer_id, { scheduledServiceId: r.scheduled_service_id, lend });
  if (livePrefs.unavailable) return { held: true, reason: 'preferences_unavailable' };
  const liveChannel = resolve24hChannelForPrefs(livePrefs);
  const livePromoted = livePrefs.reminder24hChannel === 'sms' && liveChannel === 'both';
  if (nightSkip) {
    const stillValid = livePrefs.serviceReminder24h && liveChannel === channel24;
    return stillValid ? { channel: liveChannel, rawPrefs: livePrefs.raw, promoted: livePromoted } : { held: true, reason: 'preferences_changed' };
  }
  if (!reminder24hWillSend(livePrefs)) return { held: true, reason: 'preferences_changed' };
  return { channel: liveChannel, rawPrefs: livePrefs.raw, promoted: livePromoted };
}

/** Will the 24-hour reminder actually go out for this customer? The ONE predicate the 24-hour branch of the reminder scan
 *  skips-and-closes on (the reminder is on, and a text-only effective channel is not paired with texts being off), shared
 *  with the day-only decision so the two cannot drift: a day-only promise ("we'll send your arrival window the day before")
 *  is made only when that reminder will really be sent. Unreadable or missing preferences: false (window copy). */
function reminder24hWillSend(prefs) {
  if (!prefs || prefs.unavailable) return false;
  if (!prefs.serviceReminder24h) return false;
  return !(resolve24hChannelForPrefs(prefs) === 'sms' && !prefs.smsEnabled);
}

/** True when this send may promise only the day. Any error: false. */
async function dayOnlyForSend({ id, startAt, reminder24hEnabled, ignoreLevel = false }) {
  try {
    const timePromise = require('./time-promise');
    const decision = await timePromise.dayOnlySendDecision(db, { id, startAt, reminder24hEnabled, ...(ignoreLevel ? { ignoreLevel: true } : {}) });
    return decision.dayOnly === true;
  } catch (err) {
    logger.warn(`[appt-remind] day-only decision failed for ${id} (${err.message}) - sending the window copy`);
    return false;
  }
}

/** May this booking confirmation promise only the day? A windowless placeholder (its reminder windows are pre-closed, so
 *  no 24-hour text will ever follow) is never day-only. */
async function confirmationDayOnly(record, { scheduledServiceId, apptTime, prefs }) {
  if (!scheduledServiceId || record?.windows_preclosed === true) return false;
  const args = { id: scheduledServiceId, startAt: apptTime, reminder24hEnabled: reminder24hWillSend(prefs) };
  return (await dayOnlyForSend(args)) || moveReplayDayOnly(args);
}

/** A held or merged MOVE notice re-sent as a confirmation (GATE_DAY_ONLY_PROMISE part B2) keeps the recorded intent: a day
 *  intent (customer_asked_time false) re-sends the day row even though the old promise was an hour (the move replaced it); a
 *  set time (true) stays a window. Any error: false. */
async function moveReplayDayOnly({ id, startAt, reminder24hEnabled }) {
  try {
    const timePromise = require('./time-promise');
    return await timePromise.dayOnlyReplayDecision(db, { id, startAt, reminder24hEnabled });
  } catch (err) {
    logger.warn(`[appt-remind] day-only replay decision failed for ${id} (${err.message}) - sending the window copy`);
    return false;
  }
}

/** The `dayOnly: true` argument of an email leg, or nothing: the window email's call keeps its exact shape. */
function isDayPromise(metadata) {
  return metadata?.promise_level === 'day';
}

function dayOnlyArg(dayOnly, strict) {
  if (dayOnly !== true) return {};
  return strict === true ? { dayOnly: true, dayOnlyStrict: true } : { dayOnly: true };
}

/** Records that the day TEXT of a send was delivered, so its email leg never falls back to a window email (that would
 *  contradict the text: appointment-email.js windowFallbackAllowed). */
function noteSmsDelivered(dayState, smsOk) {
  if (dayState && smsOk) dayState.smsDelivered = true;
}

/** Does this delivered confirmation stand in for the 24-hour text? A visit that is already tomorrow (or today) yes, unless
 *  the confirmation was day-only: it gave no window, so the 24-hour text still owes the window the customer was promised. */
function confirmationCoversDayBefore({ sent, dayOnly, apptTime }) {
  return Boolean(sent) && dayOnly !== true && etDateString(apptTime) <= etDateString(addETDays(new Date(), 1));
}

// How long the 24-hour pass leaves a call-booked reminder row alone after it was
// registered. Longer than the call pipeline's registration-to-close time (it registers the row, sends its own confirmation
// text and closes the 24-hour flag within seconds), shorter than one 15-minute tick, so by the next tick the flag is closed
// (text delivered) or still armed (text not delivered, and the reminder goes then).
const FRESH_CALL_BOOKED_ROW_MS = 10 * 60 * 1000;

/** True when the 24-hour pass must leave this reminder row alone this tick: the row was registered by the
 *  call pipeline (source 'call_recording') less than FRESH_CALL_BOOKED_ROW_MS ago, so the pipeline's own booking text may
 *  still be in flight and about to close the 24-hour flag. A missing or unreadable created_at is not "fresh" (the reminder is never held on unknowns).
 *  created_at is set once at the row's insert; no path bumps it, so a reschedule never makes an old row young. */
function holdFreshCallBookedRow(row, now = new Date()) {
  if (!row || row.source !== 'call_recording') return false;
  const createdMs = new Date(row.created_at).getTime();
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - createdMs < FRESH_CALL_BOOKED_ROW_MS;
}

/** The number the 24-hour reminder texts FIRST for a visit: the same recipient set the cron send resolves
 *  (getReminderPrefs -> resolveNoticeContacts), account holder first, as safeSendAppointment orders it. The 24-hour flag is
 *  one flag for the whole visit, so this primary recipient decides whether a booking text covers it. Null when it cannot be
 *  determined (customer or preferences unreadable, no contact): callers fail closed and leave the reminder armed. */
async function reminderPrimaryRecipientPhone(customerId, scheduledServiceId) {
  if (!customerId) return null;
  const { customer } = await getCustomerAndTech(customerId, null);
  if (!customer) return null;
  const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
  if (prefs.unavailable) return null;
  const { allowedContacts } = await resolveNoticeContacts(customer, prefs.raw, 'appointment_reminder', 'appointment_reminder_24h');
  const holder = lastTenDigits(customer.phone);
  const first = [...allowedContacts].sort((a, b) => Number(lastTenDigits(b.phone) === holder) - Number(lastTenDigits(a.phone) === holder))[0];
  return lastTenDigits(first?.phone) ? first.phone : null;
}

/** (Owner 2026-11-09.) A booking path that sends its own confirmation text after the
 *  reminder row was registered with the confirmation already marked (the call pipeline) cannot stamp the 24-hour flag in
 *  the confirmation's own write, so it calls this once the text is known delivered. The SAME rule as deliverConfirmation
 *  (confirmationCoversDayBefore), one fenced write: the row must still hold the time the text quoted, still be live, and
 *  still have the 24-hour text unsent. A failed, blocked or held send passes sent false and leaves the reminder armed.
 *  The text must also have reached the number the 24-hour reminder would text (reminderPrimaryRecipientPhone): an
 *  implied-consent text redirected to the caller's number, when that is not the reminder's recipient, leaves the saved
 *  number without any notice, so the reminder stays armed. An unknown recipient (either side) never closes.
 *  The 24-hour pass leaves a call-booked reminder row alone for its first 10 minutes
 *  (holdFreshCallBookedRow), so it cannot send while the booking text is in flight.
 *  Returns true when a row was closed. */
async function closeDayBeforeForBookingText({ scheduledServiceId, apptTime, sent, dayOnly = false, customerId = null, recipientPhone = null }) {
  if (!scheduledServiceId || !(apptTime instanceof Date) || Number.isNaN(apptTime.getTime())) return false;
  if (!confirmationCoversDayBefore({ sent, dayOnly, apptTime })) return false;
  const reached = lastTenDigits(recipientPhone);
  if (!reached) return false;
  const reminderPhone = lastTenDigits(await reminderPrimaryRecipientPhone(customerId, scheduledServiceId));
  if (!reminderPhone || reminderPhone !== reached) {
    logger.info(`[appt-remind] Booking text for ${scheduledServiceId} did not reach the 24h reminder's recipient - 24h reminder stays armed`);
    return false;
  }
  const closed = await db('appointment_reminders')
    .where({ scheduled_service_id: scheduledServiceId, appointment_time: apptTime, cancelled: false, reminder_24h_sent: false })
    .update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date(), updated_at: new Date() });
  if (Number(closed) > 0) {
    logger.info(`[appt-remind] Booking text for ${scheduledServiceId} covers the day-before notice - 24h reminder closed`);
  }
  return Number(closed) > 0;
}

/** After a render: when the send was decided day-only, keep the day marker only if the day row actually rendered. The
 *  state is also what the email leg reads, so a text that fell back to the window copy is never followed by a day email. */
function noteDayRender(meta, state, rendered) {
  if (!state.dayOnly) return;
  state.dayOnly = rendered?.dayOnly === true;
  applyPromiseMeta(meta, state.dayOnly);
}

/** The non-promise occurrence fields a day-only send adds beside DAY_PROMISE_META: the slot the send was guarded on
 *  (guard_slot_ms) and the ET date it promised (promised_date). The audit drops rendered_slot_ms for a day-only send, and
 *  the no-show reader reads ONLY rendered_slot_ms, so these identify the occurrence (a bounced grouped text, a move
 *  since) without restoring an hour promise. */
function dayGuardMeta(slotMs) {
  return Number.isFinite(slotMs) ? { guard_slot_ms: slotMs, promised_date: etDateString(new Date(slotMs)) } : {};
}

/** The ET date a bounced text was about: its rendered slot, or (a day-only text) its promised date / guard slot. Null
 *  when the audit row carries neither (an ungrouped legacy send). */
function bouncedOccurrenceDate(metadata) {
  const rendered = Number(metadata?.rendered_slot_ms);
  if (metadata?.rendered_slot_ms != null && Number.isFinite(rendered)) return etDateString(new Date(rendered));
  if (!isDayPromise(metadata)) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(metadata.promised_date || ''))) return metadata.promised_date;
  const guard = Number(metadata.guard_slot_ms);
  return metadata.guard_slot_ms != null && Number.isFinite(guard) ? etDateString(new Date(guard)) : null;
}

/** Does this promise stand AFTER the notice being recovered, for the notice's own visit date? Only then does it supersede the
 *  notice. A promise at or before the notice's time (the confirmation sent before a move) is the OLD slot's; so is a known
 *  hour on a different date than the notice's. An unreadable time, or an unknown window newer than the notice, supersedes
 *  (fail closed), as does a promise that cannot be resolved at all. */
function promiseSupersedesNotice(promise, notice) {
  if (!promise) return true; // the level read said 'hour' but no promise resolves now: unprovable, so it stands
  const at = new Date(promise.communicated_at).getTime();
  if (!Number.isFinite(at)) return true;
  if (at <= notice.at.getTime()) return false;
  if (promise.start_at == null) return true;
  return !notice.visitDate || etDateString(new Date(promise.start_at)) === notice.visitDate;
}

/** Is a delayed day-only send stale? True when the visit's latest promise is already an hour (the 24-hour text went, or
 *  anything newer than the original send), or the promise cannot be read: a delayed send must never become a newer day
 *  promise over a known window. This is the ONE rule in front of the shared send decision.
 *  `notice` ({ at, visitDate }) is given by a MOVE notice's recovery: an hour promise only counts when it supersedes that
 *  notice (promiseSupersedesNotice). One that does not (the old date's confirmation, which the bounced move text had
 *  replaced) is set aside, and notice.setAsideOld is set so the day decision ignores that old level too. */
async function delayedSendIsStale(scheduledServiceId, notice = null) {
  if (!scheduledServiceId) return false;
  try {
    const timePromise = require('./time-promise');
    // The RAW rule (sameDateOnly: false): a delayed body may be for an older date, so an hour told for any date still blocks
    // it (owner 11-24 *narrow*: only fresh decisions drop an off-date hour; told-visits loadPromiseFacts header).
    const levels = await timePromise.loadPromiseLevels(db, [scheduledServiceId], new Date(), { sameDateOnly: false });
    if (levels.get(scheduledServiceId) !== 'hour') return false;
    if (!notice) return true;
    const promise = (await require('./auto-dispatch/told-visits').resolvePromises(db, [scheduledServiceId], new Date())).get(scheduledServiceId);
    if (promiseSupersedesNotice(promise, notice)) return true;
    notice.setAsideOld = true;
    return false;
  } catch (err) {
    logger.warn(`[appt-remind] day-only bounce recovery for ${scheduledServiceId}: promise unreadable (${err.message})`);
    return true;
  }
}

/**
 * THE chokepoint for every DELAYED day-only send: a bounced text's email recovery, and the morning replay of a queued
 * contact's stored body (messaging/deferred-replay-registry.js appointment_notice_contact_deferred). Anything that sends a
 * stored day-only body later must ask this first (day-only-promise-b1-persisted-paths.test.js scans for it).
 *   'suppress'  a promise newer than the original send stands (the latest promise is already an hour, e.g. the 24-hour text
 *               delivered the window) or the promise cannot be read: send nothing.
 *   'day'       the SAME shared decision a fresh send uses (dayOnlyNow: the cutoff, reminder24hWillSend on the
 *               customer's CURRENT preferences, full eligibility) still says day: the day-only body may go.
 *   'window'    it no longer does (the 24-hour reminder switched off, inside the cutoff): the day-only
 *               body must not go. The caller sends window copy if it can render it, else suppresses.
 * `apptTime` is the visit's start the caller already knows; absent, it is read from the visit.
 * `noticeAt` (a MOVE notice's recovery, with `apptTime` the slot that notice quoted, or `noticeDate` its ET date): only a promise
 * made AFTER that notice, for that notice's date, supersedes it. Every delayed move recovery (a bounced text, a queued contact
 * text, a stored move email) passes it; a non-move send passes neither and keeps the plain rule. The old date's confirmation does not: the move replaced it, and its level is ignored.
 */
async function revalidateDelayedDaySend({ customerId, scheduledServiceId, apptTime, noticeAt, noticeDate }) {
  const noticeTime = noticeAt ? new Date(noticeAt) : null;
  const visitDate = noticeDate || (apptTime ? etDateString(new Date(apptTime)) : null);
  const notice = noticeTime && !Number.isNaN(noticeTime.getTime()) && visitDate
    ? { at: noticeTime, visitDate, setAsideOld: false } : null;
  if (await delayedSendIsStale(scheduledServiceId, notice)) return 'suppress';
  const startAt = apptTime || (scheduledServiceId ? await scheduledServiceApptTime(scheduledServiceId) : null);
  return (await dayOnlyNow({ customerId, scheduledServiceId, apptTime: startAt, ignoreLevel: notice?.setAsideOld === true })) ? 'day' : 'window';
}

/** The email recovery of a bounced appointment text. A window text recovers as before. A day-only text goes through the
 *  delayed-send chokepoint: suppress -> nothing; day -> a day-only email; window -> today's window copy (the email path
 *  renders it fresh). */
async function recoverBouncedNotice({ audit, kind, customerId, scheduledServiceId, apptTime, serviceLabel, cardHoldNote, emailIdempotencyKey }) {
  let dayOnly = false;
  if (isDayPromise(audit.metadata)) {
    const verdict = await revalidateDelayedDaySend({ customerId, scheduledServiceId, apptTime });
    if (verdict === 'suppress') {
      logger.info(`[appt-remind] bounced day-only ${kind} text for ${scheduledServiceId}: a later promise already stands (or none can be read) - recovery email suppressed as stale`);
      return;
    }
    dayOnly = verdict === 'day';
  }
  await deliverAppointmentEmailFallback({ kind, customerId, scheduledServiceId, apptTime, serviceLabel, cardHoldNote, emailIdempotencyKey, requestedChannel: audit.metadata?.requestedChannel, ...dayOnlyArg(dayOnly) });
}

/** Puts the day-only marker (and the occurrence guard fields) on a send's metadata, or takes them off when the window copy
 *  went out instead. */
function applyPromiseMeta(meta, dayOnly) {
  if (dayOnly) {
    Object.assign(meta, require('./time-promise').DAY_PROMISE_META, dayGuardMeta(meta.rendered_slot_ms));
  } else {
    delete meta.window_unknown;
    delete meta.promise_level;
    delete meta.guard_slot_ms;
    delete meta.promised_date;
  }
  return meta;
}

// Renders one day row. The vars carry no {window} or {time}. A missing, disabled or unrenderable row answers null.
async function renderDayRow(templateKey, vars, context) {
  const { window: _window, time: _time, ...dayVars } = vars;
  const required = smsTemplatesRouter.REQUIRED_TEMPLATE_PLACEHOLDERS?.[templateKey];
  const body = await renderTemplate(templateKey, dayVars, context, required ? { requiredVars: required } : {});
  if (!body) logger.warn(`[appt-remind] ${templateKey} is missing, disabled or did not render - sending the window copy`);
  return body;
}

// The day version of the 72h reminder: the no-pick row first when it applies, then the base day row. null = both
// failed, so the caller sends today's window rows.
async function renderDay72hReminder({ noPick, vars, rescheduleUrl, context, pageLine }) {
  const dayVars = { ...vars, reschedule_line: pageLine || require('./reschedule-link').dayOnlyLineFor(rescheduleUrl) };
  for (const key of noPick ? [DAY_72H_NO_PICK_KEY, DAY_72H_KEY] : [DAY_72H_KEY]) {
    const body = await renderDayRow(key, dayVars, context);
    if (body) return { body, templateKey: key, dayOnly: true };
  }
  return null;
}

// Renders the 72h reminder body. The "we booked it" row is used only when
// noPick is true; a missing, disabled or unrenderable row falls back to the
// base reminder_72h row (same vars), so the customer always gets a text.
// Returns { body, templateKey } - body is null when even the base row fails.
// dayOnly (GATE_DAY_ONLY_PROMISE): the day rows first (see above), then today's window rows if both day rows fail;
// a day result also carries dayOnly: true so the caller records the day marker.
// pageLine (reminder-day.js): the appointment-page link, in the reschedule link's place, when the text speaks for the
// customer's whole day (the page lists it and has its own "See open times").
async function render72hReminder({ noPick = false, vars: baseVars, rescheduleUrl = null, context = {}, dayOnly = false, pageLine = null }) {
  const vars = pageLine ? { ...baseVars, reschedule_line: pageLine } : baseVars;
  if (dayOnly) {
    const day = await renderDay72hReminder({ noPick, vars, rescheduleUrl, context, pageLine });
    if (day) return day;
  }
  if (noPick) {
    const noPickVars = rescheduleUrl
      ? { ...vars, reschedule_line: `${NO_PICK_RESCHEDULE_ASK}${vars.reschedule_line}` }
      : vars;
    const required = smsTemplatesRouter.REQUIRED_TEMPLATE_PLACEHOLDERS?.[NO_PICK_REMINDER_KEY];
    const body = await renderTemplate(NO_PICK_REMINDER_KEY, noPickVars, context, required ? { requiredVars: required } : {});
    if (body) return { body, templateKey: NO_PICK_REMINDER_KEY };
    logger.warn(`[appt-remind] ${NO_PICK_REMINDER_KEY} is missing, disabled or did not render - sending the base 72h reminder`);
  }
  return { body: await renderTemplate('reminder_72h', vars, context), templateKey: 'reminder_72h' };
}

// Appointment-page copy ladder (GATE_APPOINTMENT_PAGE). The _v2 rows are
// the short link-first bodies that point at /appointment/:token — the same
// gate that makes that page reachable, so copy and destination can never
// go live apart. Semantics mirror the rain-out v3 ladder:
//   - gate off            -> render the original row, unchanged;
//   - _v2 renders         -> use it;
//   - _v2 row ABSENT      -> rolled-back migration, fall back to the
//                            original so the customer still gets a text;
//   - _v2 row DISABLED    -> that is the ops kill switch: return null so
//                            the send stops rather than silently reverting
//                            to long copy the operator just turned off.
// v2Vars is a lazy async FACTORY, not an object: building the v2 vars mints
// a never-expiring appointment short link, so it must run only when the v2
// body will actually render — gate on AND the row present and active. An
// eager build minted an unreachable short_codes row on every legacy send
// and every email-only delivery (codex r2).
// out (optional): receives out.templateKey = the row that rendered the body
// (v2 or base), so a caller can record it; the return stays a string.
async function renderAppointmentPageTemplate(baseKey, v2VarsFactory, legacyVars, context = {}, out = null, renderOpts = undefined) {
  if (process.env.GATE_APPOINTMENT_PAGE === 'true') {
    const v2Key = `${baseKey}_v2`;
    // Fail-soft like renderTemplate: a transient DB error here must not
    // escape — the confirmation path would mark the reminder sent without
    // delivering, and the call-booking path would skip its card-request
    // funnel. Unknowable v2 state = stop this send (same direction as the
    // kill switch: never guess between v2 and legacy copy).
    let row;
    try {
      row = await db('sms_templates').where({ template_key: v2Key }).first('id', 'is_active');
    } catch (err) {
      logger.warn(`[appt-remind] ${v2Key} state lookup failed (${err.message}) - skipping send rather than guessing`);
      return null;
    }
    if (row) {
      if (row.is_active === false) {
        logger.warn(`[appt-remind] ${v2Key} disabled - skipping send rather than reverting to legacy copy`);
        return null;
      }
      const body = await renderTemplate(v2Key, await v2VarsFactory(), context, renderOpts);
      if (body) {
        if (out) out.templateKey = v2Key;
        return body;
      }
      // Active row that failed to render (audited upstream) keeps the same
      // stop-don't-revert semantics as the kill switch.
      logger.warn(`[appt-remind] ${v2Key} did not render - skipping send rather than reverting to legacy copy`);
      return null;
    }
    // Row absent = rolled-back migration; fall back so the customer still
    // gets a text.
  }
  const legacyBody = await renderTemplate(baseKey, legacyVars, context, renderOpts);
  if (legacyBody && out) out.templateKey = baseKey;
  return legacyBody;
}

// The lawn version of the 24h reminder (GATE_LAWN_PREVISIT_LINE): the reminder_24h_lawn ladder with the same vars plus {lawn_prep_line}.
// null = no lawn row rendered (missing, disabled, unrenderable, or an edited body that lost {lawn_prep_line}), so the caller sends today's
// reminder_24h rows exactly as before. ladder.templateKey names the row that rendered.
async function renderLawn24hReminder({ lawnLine, firstName, serviceLabel, time, window, appointmentLink, rescheduleLine, cardHoldPolicyLine, scheduledServiceId, ladder }) {
  const base = { first_name: firstName, service_type: serviceLabel, time, window, card_hold_policy_line: cardHoldPolicyLine, lawn_prep_line: lawnLine };
  const lawnLadder = {};
  const body = await renderAppointmentPageTemplate(
    'reminder_24h_lawn',
    async () => ({ ...base, appointment_line: (await appointmentLink()).line }),
    { ...base, reschedule_line: rescheduleLine },
    { workflow: 'appointment_reminder_24h', entity_type: 'scheduled_service', entity_id: scheduledServiceId },
    lawnLadder,
  );
  if (!body || !body.includes(lawnLine)) return null;
  ladder.templateKey = lawnLadder.templateKey;
  return body;
}

async function renderRequiredTemplate(templateKey, vars, context = {}, opts = {}) {
  try {
    if (typeof smsTemplatesRouter.getTemplate === 'function') {
      const body = await smsTemplatesRouter.getTemplate(templateKey, vars, context, opts);
      if (body) return body;
    }
  } catch (err) {
    throw new Error(`SMS template ${templateKey} could not be rendered: ${err.message}`);
  }
  throw new Error(`SMS template ${templateKey} is missing or inactive`);
}

// Date formatting helpers live in utils/datetime-et.js — re-aliased here to
// keep the existing call sites below unchanged.
const formatDay = formatETDay;
const formatDate = formatETDate;
const formatTime = formatETTime;

// The customer-facing arrival phrase ("between 8:00 AM and 10:00 AM") for the
// {window} placeholder in the 72h/24h reminders. Delegates to
// spokenArrivalWindow so this and TwilioService.sendServiceReminder cannot
// drift — getTemplate suppresses the whole SMS on an unresolved placeholder,
// so every reminder sender must supply {window} the same way.
// Pure ET clock math (never wall-clock arithmetic on the Date), so a DST
// boundary can't stretch or shrink the quoted window.
function formatArrivalWindow(apptTime) {
  const { spokenArrivalWindow, UNKNOWN_ARRIVAL_WINDOW } = require('../utils/sms-time-format');
  try {
    const { hour, minute } = etParts(apptTime);
    return spokenArrivalWindow(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
  } catch {
    return UNKNOWN_ARRIVAL_WINDOW;
  }
}

// The {window} value for appointment_confirmation_v2. All THREE confirmation
// senders (this file, call-recording-processor, estimate-public) resolve it
// here so they cannot drift the way {time} did: estimate acceptance was
// passing an arrival RANGE into {time} while the other two passed an exact
// start, so the same placeholder meant two different things (codex r9).
// window_start off the booked row is the canonical source — the call
// pipeline's EXTRACTED preferred time can differ from what was actually
// booked, and the row exists at render time on every path (codex r4/r5).
// Fail-soft by construction: spokenArrivalWindow returns the UNKNOWN phrase
// rather than null, so a missing or unreadable window degrades the sentence
// instead of leaving {window} unresolved — an unresolved placeholder makes
// getTemplate suppress the ENTIRE message.
async function confirmationArrivalWindow({ scheduledServiceId = null, windowStart = null } = {}) {
  const { spokenArrivalWindow, UNKNOWN_ARRIVAL_WINDOW } = require('../utils/sms-time-format');
  try {
    let start = windowStart;
    if (scheduledServiceId) {
      const row = await db('scheduled_services').where({ id: scheduledServiceId }).first('id', 'reservation_service_mix', 'window_start');
      if (row) start = await require('./reservation-arrival').arrivalStartForService(db, row);
    }
    return spokenArrivalWindow(String(start || '').slice(0, 5));
  } catch {
    return UNKNOWN_ARRIVAL_WINDOW;
  }
}

// Admin-disambiguation parentheticals only — frequency words ("Monthly",
// "Bi-Monthly", "Semiannual"), interval phrases ("Every 6 Weeks"), and
// term phrases ("10-Year Term"). Parens with semantic customer-facing
// content like "(Termite Letter)" on WDO Inspection do NOT match and
// stay intact in customer SMS.
const ADMIN_PAREN_RE = /\s*\((?:[A-Z][a-z]+(?:-[A-Z][a-z]+)?|Every \d+ \w+|\d+-Year Term)\)/g;

function maskPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-4)}` : 'unknown';
}

function sanitizeLookupError(value) {
  return String(value || '')
    .replace(/https:\/\/lookups\.twilio\.com\/v2\/PhoneNumbers\/[^?\s)]+/gi, 'https://lookups.twilio.com/v2/PhoneNumbers/[phone]')
    .replace(/%2B\d{10,15}/g, '[phone]')
    .replace(/\+\d{10,15}\b/g, '[phone]')
    .replace(/\b\d{10,15}\b/g, '[phone]');
}

// Per-component cleanup: strips trailing admin-paren and em/en-dash
// suffixes from a single service name. Only safe on one component at a
// time (e.g. a single services.name value). Returns empty string on
// falsy input so callers can filter empties out of joined output.
// Do NOT apply to already-joined multi-service strings — the em-dash
// regex is anchored to end-of-string and would greedily eat any
// "& second service" tail past the first em-dash.
function smsServiceLabel(name) {
  if (!name) return '';
  return String(name)
    .replace(ADMIN_PAREN_RE, '')
    .replace(/\s+[—–]\s+.+$/, '')
    .trim();
}

// Defensive cleanup for already-stored appointment_reminders.service_type
// values, which may be joined multi-service strings ("A & B", Oxford
// "A, B, and C") from the newer multi-service flow OR legacy single-
// service strings from before. Strips admin parens globally and em/en-
// dash suffixes only at component boundaries (immediately before " & ",
// ", ", or end-of-string), so joined strings like "Rodent Sanitation
// — Heavy & Mosquito Control" become "Rodent Sanitation & Mosquito
// Control" without dropping the trailing component.
function smsServiceLabelStored(name) {
  if (!name) return 'service';
  const cleaned = String(name)
    .replace(ADMIN_PAREN_RE, '')
    .replace(/\s+[—–]\s+[^&,]+?(?=\s+&\s+|,\s+|\s*$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || String(name);
}

// The estimate-accept path keeps scheduled_services.service_type canonical
// for protocol/default lookups; when the accepted service has no canonical
// mapping it falls back to the estimate's raw service_interest category
// ("Termite" for a Pre-Slab Termiticide Treatment). That category is wrong
// as customer-facing SMS copy — the accepted label survives in the
// "Accepted service mix: X." notes line, so recover it from there. Only
// single-service mixes qualify: multi-service visits are labeled by the
// addon join in buildServiceLabel, and substituting a joined mix here
// would list the same services twice. Visit-count prefixes ("6x Lawn
// Care") are stripped — counts belong in estimates, not reminders.
const SERVICE_MIX_NOTE_RE = /(?:^|\n)Accepted service mix:[ \t]*([^\n]+?)\.?[ \t]*(?:\n|$)/;

function acceptedMixServiceName(notes) {
  const match = SERVICE_MIX_NOTE_RE.exec(String(notes || ''));
  if (!match) return null;
  const cleaned = match[1]
    .replace(/\b\d+x\s+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Multi-service detection keys on the producer's literal ' + ' join
  // (formatServiceProfileLabel in estimate-slot-availability.js) — '&' and
  // commas appear in legitimate single-service names ("Tree & Shrub") and
  // must not disqualify recovery.
  if (!cleaned || cleaned.includes(' + ')) return null;
  // No length cap: appointment_reminders.service_type is text
  // (20260428000010 widened it precisely so joined labels never truncate).
  return cleaned;
}


// Returns the accepted-estimate service name when the stored parent label is
// just the estimate's raw category (the canonical-mapping fall-through
// signature: service_type === estimates.service_interest, or the 'Estimate
// service' default). Mapped canonical labels ("Quarterly Pest Control") and
// anything without a usable mix line pass through unchanged.
async function estimateBackedServiceName(scheduledServiceId, parentName, conn = db, { strict = false } = {}) {
  const stored = String(parentName || '').trim();
  if (!stored) return parentName;
  try {
    const svc = await conn('scheduled_services as s')
      .leftJoin('estimates as e', 'e.id', 's.source_estimate_id')
      .where('s.id', scheduledServiceId)
      .first('s.notes', 'e.service_interest');
    if (!svc) return parentName;
    const interest = cappedServiceType(svc.service_interest, '');
    if (stored !== interest && stored !== 'Estimate service') return parentName;
    const mixName = acceptedMixServiceName(svc.notes);
    if (!mixName || mixName === stored) return parentName;
    return mixName;
  } catch (err) {
    // strict: the caller replaces a COMPLETE persisted label with this
    // merge, so a failed component read must surface (send-time live
    // resolution falls back to the stored label) instead of silently
    // degrading to the raw category. Default keeps the historical
    // best-effort shape for registration-time callers.
    if (strict) throw err;
    return parentName;
  }
}

// Joined service label for multi-service appointments. Returns the parent name
// alone for single-service visits, "A & B" for two, and Oxford-comma style
// "A, B, and C" for three or more. The result is persisted into
// appointment_reminders.service_type so the cron / reschedule / cancel paths
// inherit it automatically without re-querying addons.
// `conn` (optional) keeps every read on the caller's connection (codex
// #3504 r27): the self-heal already holds a pool connection and the visit
// row lock, and a pool read here could wait on a second connection at the
// pool limit and time the healing transaction out.
async function buildServiceLabel(scheduledServiceId, parentName, conn = db) {
  const all = await visitServiceNames(scheduledServiceId, parentName, conn);
  if (all.length <= 1) return all[0] || 'service';
  if (all.length === 2) return `${all[0]} & ${all[1]}`;
  return `${all.slice(0, -1).join(', ')}, and ${all[all.length - 1]}`;
}

// One visit's services as the customer reads them: its own, then its add-ons.
async function visitServiceNames(scheduledServiceId, parentName, conn = db) {
  const own = await estimateBackedServiceName(scheduledServiceId, parentName, conn);
  let addons = [];
  try {
    addons = await conn('scheduled_service_addons').where({ scheduled_service_id: scheduledServiceId }).pluck('service_name');
  } catch { /* its own name still stands */ }
  return [own, ...addons].map(smsServiceLabel).filter(Boolean);
}

// Every service of a stop, each on its own line of the appointment page.
async function stopServiceNames(visits) {
  const names = await Promise.all(visits.map((visit) => visitServiceNames(visit.id, visit.service_type)));
  return shortNames(names.flat());
}

// `visitId` (spec §4: the grouped reminder lists both services): widens the
// sibling selection from exact-slot to same-visit membership — grouped
// members with overlapping-but-different windows still merge into one
// label. Absent ⇒ the historical exact-slot selection, unchanged.
function sameReminderBucketSubquerySql(otherAlias, allowUnlinked = false) {
  const prefix = allowUnlinked ? `${otherAlias}.id IS NULL OR ` : '';
  return `(${prefix}NOT EXISTS (SELECT 1 FROM scheduled_services target_ss WHERE target_ss.id = ?) `
    + `OR EXISTS (SELECT 1 FROM scheduled_services target_ss WHERE target_ss.id = ? AND ${sameReminderBucketExpr('target_ss', otherAlias)}))`;
}

function queryMergedLabelRows(conn, { customerId, apptTime, visitId, scheduledServiceId }) {
  if (visitId) {
    return require('./visit-hold').excludeHeld(conn('scheduled_services as ss')
      .where('ss.visit_id', visitId), 'ss')
      .whereIn('ss.status', ['pending', 'confirmed', 'en_route', 'on_site'])
      .whereNotNull('ss.window_start')
      .orderBy('ss.window_start', 'asc')
      .orderBy('ss.id', 'asc')
      .select('ss.id as scheduled_service_id', 'ss.service_type as label');
  }
  const q = conn('appointment_reminders as ar')
    .leftJoin('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
    .where({ 'ar.customer_id': customerId, 'ar.cancelled': false, 'ar.windows_preclosed': false })
    .where('ar.appointment_time', apptTime)
    .andWhere(function liveServiceSendableOrLegacy() {
      this.whereNull('ss.id').orWhere(function sendableAndNotHeld() {
        this.whereIn('ss.status', ['pending', 'confirmed', 'en_route', 'on_site']);
        require('./visit-hold').excludeHeld(this, 'ss');
      });
    });
  if (scheduledServiceId) {
    q.andWhere(conn.raw(sameReminderBucketSubquerySql('ss', true), [scheduledServiceId, scheduledServiceId]));
  }
  return q
    .orderBy('ar.created_at', 'asc')
    .select('ar.scheduled_service_id', conn.raw('coalesce(ss.service_type, ar.service_type) as label'));
}

async function buildMergedServiceLabel(conn, { customerId, apptTime, nextLabel, strict = false, visitId = null, scheduledServiceId = null, phrase = false }) {
  // Rebuild the merged label from the PRISTINE service names of every
  // reminder sharing this customer+slot — never parse a merged label back
  // apart. Real service names contain both list delimiters (e.g. "Rodent
  // Trapping, Exclusion & Sanitation Service", "Tree & Shrub Care"), so any
  // string split corrupts them. Suppressed sibling rows keep their
  // scheduled_service_id, which joins to the untouched source name;
  // ar.service_type is only the fallback for legacy rows with no link.
  // Only services the customer will actually receive at this slot belong in
  // the label: a 'rescheduled' pending-rebook placeholder or terminal row
  // parked on the slot must not be advertised in confirmations/reminders.
  // Suppressed-but-sendable siblings stay — the owner texts on their behalf.
  // EXCEPT windowless pre-closed placeholders (windows_preclosed): those
  // services only share the 08:00 slot by convention, not by clock time, so
  // an 8 AM owner's texts must never advertise them.
  // Legacy rows with no linked service keep their fallback label.
  // Visit present ⇒ MEMBERS ONLY (GH codex r4 P2), sourced from the
  // visit's own membership on scheduled_services (pre-push codex r8 P1):
  // a live sibling whose reminder registration failed must still be
  // advertised by the one grouped notice — the visit effect suppresses
  // its own reminder. A same-timestamp non-member (another property, a
  // non-groupable service) never rides the grouped notice: it keeps its
  // own reminder, unprotected by the visit effect. Sendable + windowed,
  // the same member predicate visitReminderCopyInputs uses. No visit ⇒
  // the historical exact-slot merge over reminder rows, unchanged.
  const rows = await queryMergedLabelRows(conn, { customerId, apptTime, visitId, scheduledServiceId });

  // Each part must be the same customer-facing label registration stored:
  // parent + add-ons + smsServiceLabel cleanup (buildServiceLabel semantics,
  // but through the caller's connection so in-transaction addon rows are
  // visible). Raw ss.service_type would silently drop add-ons.
  const candidateLabels = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    let label = String(r.label || '').trim();
    if (r.scheduled_service_id) {
      // coalesce() above re-reads the raw canonical ss.service_type, so the
      // estimate fall-through category would resurface in merged labels
      // without the same recovery registration applies.
      label = await estimateBackedServiceName(r.scheduled_service_id, label, conn, { strict });
      try {
        const addons = await conn('scheduled_service_addons')
          .where({ scheduled_service_id: r.scheduled_service_id })
          .pluck('service_name');
        const all = [label, ...(Array.isArray(addons) ? addons : [])].map(smsServiceLabel).filter(Boolean);
        if (phrase) {
          candidateLabels.push(...all);
          continue;
        }
        if (all.length === 2) label = `${all[0]} & ${all[1]}`;
        else if (all.length > 2) label = `${all.slice(0, -1).join(', ')}, and ${all[all.length - 1]}`;
        else if (all.length === 1) label = all[0];
      } catch (addonErr) {
        // strict: an add-on read failure means this merge may be MISSING a
        // component the persisted label already carries — surface it so the
        // send-time caller keeps the stored label (codex #3430 r1 P2).
        if (strict) throw addonErr;
        /* keep the base label */
      }
    }
    candidateLabels.push(label);
  }
  candidateLabels.push(String(nextLabel || '').trim());

  const parts = distinctNames(candidateLabels);
  if (parts.length === 0) return String(nextLabel || '').trim() || 'service';
  if (parts.length === 1) return parts[0];
  if (phrase) return servicesPhrase(parts);
  // List-style join (owner call 07-06): "A, B & C".
  return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

// Send-time label for the 72h/24h reminder legs. appointment_reminders.
// service_type is FROZEN at registration (a recurring child inherits its
// parent's label at spawn, and no later relabel re-syncs the row — the
// 20260716150000 trigger covers time/flags only), so a visit whose
// service_type changed after arming would text the stale name ("Quarterly
// Pest Control" for a relabeled Termite Bond visit, 08-14 incident).
// Re-resolve from the live scheduled_services row via buildMergedServiceLabel
// (coalesces ss.service_type, re-applies add-ons + the estimate-backed name
// recovery, merges sendable same-slot siblings). Fall back to the stored
// label for legacy unlinked rows, for a merged result with no live
// component ('service' = its no-real-label placeholder — e.g. the
// appointment moved out from under this scan), and on any error: a
// reminder with yesterday's label beats no reminder.
/**
 * Close every live member row of the claimed occurrence after the visit's
 * ONE send. Two resend paths this removes: a finalize that FAILED after a
 * real send leaves the effect `claimed` and reclaimable once the lease
 * expires (pre-push codex P1); and an armed sibling row split off the
 * visit before its own loop iteration (canSplit permits splits after
 * reminder effects) bypasses the claim entirely and texts the same tier
 * again (GH codex r6 P2). No armed row, no claim, no duplicate. Each
 * close is appointment_time-guarded like every other flag write, so a
 * concurrent move's re-arm is never stomped.
 */
async function closeVisitTierRows(visitId, tierCol, tierAtCol, { occurrenceDate = null } = {}) {
  try {
    const rows = await db('appointment_reminders as ar')
      .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
      .where('ss.visit_id', visitId)
      .where(`ar.${tierCol}`, false)
      .where('ar.cancelled', false)
      // Scope to the OCCURRENCE the claim covered (its date rides in the
      // dedupe key): a visit moved while the send was in flight re-arms
      // rows for the NEW date, and those must stay armed — this fallback
      // closes only the occurrence that was actually texted (codex P1).
      .modify((q) => { if (occurrenceDate) q.whereRaw('ss.scheduled_date::text = ?', [occurrenceDate]); })
      .select('ar.id', 'ar.appointment_time');
    for (const row of rows) {
      await db('appointment_reminders')
        .where({ id: row.id })
        .where('appointment_time', row.appointment_time)
        .update({ [tierCol]: true, [tierAtCol]: new Date() });
    }
    logger.info(`[appt-remind] visit ${visitId}: closed ${rows.length} member row(s) for ${tierCol} after the grouped send`);
  } catch (err) {
    logger.error(`[appt-remind] visit ${visitId}: durable ${tierCol} close failed after finalize failure — manual check needed: ${err.message}`);
  }
}

/**
 * Copy inputs for the ONE grouped reminder (GH codex r1, two P1s): the
 * visit owner texts on behalf of every member, so the notice must
 * advertise the stop's EARLIEST arrival time — whichever member happens to
 * win the claim — and must carry the card-hold fee disclosure of EVERY
 * held member (the disclosure is retained as dispute evidence; a non-held
 * owner must not drop a held sibling's clause). Falls back to the owner
 * row's own time/line on any read failure — a reminder with the owner's
 * window beats no reminder.
 */
/**
 * Email idempotency key for the ONE grouped reminder email (GH codex r7
 * P1): the claim owner's email leg can go out while its SMS leg is held
 * (quiet hours / move), the claim is then released as retryable, and a
 * DIFFERENT sibling may own the retry — under the per-service key
 * (appointment-email's default) that sibling would email the same stop
 * again. Keyed by the visit-effect dedupe key (visit + tier + occurrence
 * date) so every member's email leg for the occurrence dedupes together.
 */
function visitReminderEmailKey(kind, claimDedupeKey) {
  return `appointment.reminder_${kind}:visit:${claimDedupeKey}`;
}

async function visitReminderCopyInputs(visitId, row) {
  const ownLine = () => require('./estimate-card-holds')
    .cardHoldReminderLine(row.scheduled_service_id).catch(() => '');
  const fallback = async () => ({ apptTime: new Date(row.appointment_time), holdLine: await ownLine(), holdNote: null });
  if (!visitId) return fallback();
  try {
    // Member set from scheduled_services — the visit's own membership —
    // with the reminder row OPTIONAL (GH codex r8 P1): a live sibling whose
    // reminder registration failed (or is still in the self-heal backlog)
    // must not vanish from the grouped copy; its time composes from its
    // own date + window instead, exactly as the recovery paths do.
    // Sendable members only, mirroring buildMergedServiceLabel (GH codex
    // r5 P1): a 'rescheduled' pending-rebook sibling keeps its visit_id
    // and its uncancelled reminder until a new stop is chosen, so its
    // withdrawn appointment_time must not become the stop's advertised
    // earliest arrival — the visit effect would then bar the live
    // sibling from correcting it. Windowless pre-closed placeholders stay
    // out (they share 08:00 by convention only).
    // GATE_VISIT_HOLD: a held member is never advertised, never sets the earliest arrival, never adds a fee line.
    const rows = await require('./visit-hold').excludeHeld(db('scheduled_services as ss')
      .leftJoin('appointment_reminders as ar', function reminderRow() {
        this.on('ar.scheduled_service_id', 'ss.id').andOn('ar.cancelled', db.raw('false'));
      })
      .where('ss.visit_id', visitId), 'ss')
      .whereIn('ss.status', ['pending', 'confirmed', 'en_route', 'on_site'])
      .whereNotNull('ss.window_start')
      .select('ss.id as scheduled_service_id', 'ss.scheduled_date', 'ss.window_start', 'ar.appointment_time', 'ar.windows_preclosed');
    const members = [];
    for (const m of Array.isArray(rows) ? rows : []) {
      if (m.windows_preclosed === true) continue;
      const t = m.appointment_time ? new Date(m.appointment_time) : composeScheduledApptTime(m);
      if (!(t instanceof Date) || Number.isNaN(t.getTime())) continue;
      members.push({ scheduled_service_id: m.scheduled_service_id, apptTime: t });
    }
    if (!members.length) return fallback();
    let earliest = members[0].apptTime;
    for (const m of members) {
      if (m.apptTime < earliest) earliest = m.apptTime;
    }
    const lines = [];
    const notes = [];
    for (const m of members) {
      const line = await require('./estimate-card-holds')
        .cardHoldReminderLine(m.scheduled_service_id).catch(() => '');
      if (line && !lines.includes(line)) lines.push(line);
      // The EMAIL leg renders its own note copy (cardHoldReminderNote) —
      // aggregated here too, or the grouped email would drop a held
      // sibling's disclosure (GH codex r2 P1).
      const note = await require('./estimate-card-holds')
        .cardHoldReminderNote(m.scheduled_service_id).catch(() => '');
      if (note && !notes.includes(note)) notes.push(note);
    }
    return { apptTime: earliest, holdLine: lines.join(' '), holdNote: notes.join(' ') };
  } catch {
    return fallback();
  }
}

async function liveReminderServiceLabel(row, { visitId = null, phrase = false } = {}) {
  const stored = smsServiceLabelStored(row.service_type);
  if (!row.scheduled_service_id) return stored;
  try {
    const live = await buildMergedServiceLabel(db, {
      customerId: row.customer_id,
      apptTime: row.appointment_time,
      nextLabel: null,
      visitId,
      scheduledServiceId: row.scheduled_service_id,
      // A partially-failed merge (add-on or estimate-name read down) must
      // not replace a complete persisted label — throw to the stored
      // fallback below instead (codex #3430 r1 P2).
      strict: true,
      phrase,
    });
    const cleaned = String(live || '').trim();
    return cleaned && cleaned !== 'service' ? cleaned : stored;
  } catch {
    return stored;
  }
}

function reminderFlagsCoveredByNotice(appointmentTime, now = new Date()) {
  const apptTime = appointmentTime instanceof Date ? appointmentTime : new Date(appointmentTime);
  const msUntil = apptTime.getTime() - now.getTime();
  const hoursUntil = msUntil / 3600000;
  const apptDateET = etDateString(apptTime);
  const tomorrowET = etDateString(addETDays(now, 1));

  return {
    alreadyInside72hWindow: hoursUntil > 0 && hoursUntil <= 72.25,
    alreadyInside24hWindow: hoursUntil > 0 && hoursUntil <= 24.25 && apptDateET === tomorrowET,
  };
}

// The reminder cron's 72h branch only delivers while the appointment is more
// than 24.25 hours out (checkAndSendReminders: `hoursUntil > 24.25` — the
// boundary where the 24h reminder takes over, plus the 15-minute cron slack).
// Every compensating re-arm — handleReschedule's failed-notice path below,
// the dispatch route's rearmRescheduleReminderWindows, reschedule-sms's
// blocked-confirmation re-arm — must consult this before clearing
// reminder_72h_sent: an armed 72h flag on a closer appointment can never
// fire, so the cron would just re-select the row every 15 minutes until the
// appointment is cancelled or the row is otherwise closed, while the covered
// flag the caller's own sync stamped was already the correct terminal state
// (the re-armed 24h window carries the fallback notice for those). Exported
// on the service object so those callers reuse this exact boundary instead
// of hardcoding their own copy of 24.25.
function reminder72hStillReachable(appointmentTime, now = new Date()) {
  const apptTime = appointmentTime instanceof Date ? appointmentTime : new Date(appointmentTime);
  if (isNaN(apptTime.getTime())) return false;
  return (apptTime.getTime() - now.getTime()) / 3600000 > 24.25;
}

// The 24h twin: the cron's 24h branch only delivers while the appointment
// START is still in the future (checkAndSendReminders: `hoursUntil > 0`).
// That band matters because a same-day reschedule can be VALID with a past
// start — the slot is judged by its window END, which hasn't elapsed — so a
// compensating re-arm that clears reminder_24h_sent after the start passed
// leaves an armed flag the cron can never fire, and the row re-enters every
// 15-minute scan until something else closes it. Same contract as the 72h
// helper above: every compensating re-arm consults this before clearing
// reminder_24h_sent, never a local copy of the boundary.
function reminder24hStillReachable(appointmentTime, now = new Date()) {
  const apptTime = appointmentTime instanceof Date ? appointmentTime : new Date(appointmentTime);
  if (isNaN(apptTime.getTime())) return false;
  return apptTime.getTime() > now.getTime();
}

// ── Landline detection ──

async function isLandline(customerId, phone) {
  try {
    const customer = await db('customers').where({ id: customerId }).first();
    if (!customer) return false;
    const primaryDigits = String(customer.phone || '').replace(/\D/g, '').slice(-10);
    const checkedDigits = String(phone || '').replace(/\D/g, '').slice(-10);
    const isPrimaryPhone = primaryDigits && checkedDigits && primaryDigits === checkedDigits;

    // Shared phone-keyed cache first — the SAME phone_line_types cache the send
    // pipeline's check_line_type validator uses. Covers primary AND service-
    // contact numbers, so a number is looked up at most once across both paths
    // (a 'hit' here means no second Twilio Lookup, even for service contacts that
    // the legacy customers.line_type primary cache never covered).
    const cached = await readCachedLineType(phone);
    if (cached.state === 'hit') {
      if (NON_SMS_LINE_TYPES.has(cached.lineType)) {
        logger.info(`[appt-remind] Skipping SMS — cached ${cached.lineType} for ${maskPhone(phone)}`);
        return true;
      }
      return false;
    }

    // Legacy customers.line_type primary-phone cache (other readers still use it).
    // Deliberately NOT promoted into the shared phone_line_types cache: the admin
    // phone-edit path changes customers.phone WITHOUT clearing line_type, so this
    // value can describe a PREVIOUS number — seeding it could brand a newly-entered
    // mobile (and anyone sharing it) as a landline and block it globally once the
    // gate is on. Only fresh Twilio lookups (below) seed the shared cache, which
    // also re-validates a stale legacy entry on the next send.
    if (isPrimaryPhone && customer.line_type) {
      if (NON_SMS_LINE_TYPES.has(customer.line_type)) {
        logger.info(`[appt-remind] Skipping SMS — cached ${customer.line_type} for customer ${customerId}`);
        return true;
      }
      return false; // cached as mobile/voip/etc
    }

    // Lookup via Twilio
    try {
      const twilio = require('twilio');
      const config = require('../config');
      if (!config.twilio.accountSid || !config.twilio.authToken) return false;

      const client = twilio(config.twilio.accountSid, config.twilio.authToken);
      const lookup = await client.lookups.v2.phoneNumbers(phone).fetch({ fields: 'line_type_intelligence' });
      const lineType = lookup.lineTypeIntelligence?.type || 'unknown';

      // Seed the shared phone-keyed cache (all phones) so neither path looks this
      // number up again, then keep the legacy primary-phone cache for its readers.
      await cacheLineType(phone, lineType);
      if (isPrimaryPhone) {
        await db('customers').where({ id: customerId }).update({ line_type: lineType });
      }

      if (NON_SMS_LINE_TYPES.has(lineType)) {
        logger.info(`[appt-remind] ${lineType} detected for customer ${customerId}, skipping SMS`);
        return true;
      }
      return false;
    } catch (lookupErr) {
      logger.warn(`[appt-remind] Twilio Lookup failed for ${maskPhone(phone)}: ${sanitizeLookupError(lookupErr.message)} - sending anyway`);
      return false; // Don't block on lookup failures
    }
  } catch (err) {
    logger.warn(`[appt-remind] Landline check error: ${err.message} — sending anyway`);
    return false;
  }
}

// Restrict the live-reply overnight exemption strictly to validated US NANP (+1)
// numbers matching in full E.164 format (Waves operates in SW Florida and SMS
// scheduling offers are recorded strictly for US numbers), so a 10-digit
// international number can never collide or be rewritten to a +1 destination.
function sameCanonicalUsE164(a, b) {
  const { toE164, isValidNanpNumber } = require('../utils/phone');
  const ea = toE164(String(a || ''));
  const eb = toE164(String(b || ''));
  return Boolean(ea && eb && ea.startsWith('+1') && eb.startsWith('+1') && isValidNanpNumber(ea) && isValidNanpNumber(eb) && ea === eb);
}

// Per-contact quiet-hours exemption: when a caller supplies customerInitiatedPhone
// (live SMS reply path), bind the exemption strictly to the CURRENT primary phone
// and actual recipient via validated US E.164 equality so a mid-flight primary
// change or international/NANP rewrite can never bypass quiet hours.
function contactIsCustomerInitiated(sendOptions, contactPhone, primaryPhoneRaw, primaryLast10) {
  if (sendOptions.customerInitiatedPhone) {
    return sameCanonicalUsE164(contactPhone, primaryPhoneRaw)
      && sameCanonicalUsE164(contactPhone, sendOptions.customerInitiatedPhone);
  }
  return sendOptions.customerInitiated === true && lastTenDigits(contactPhone) === primaryLast10;
}

async function safeSend(customerId, phone, body, messageType = 'appointment_reminder', purpose = 'appointment', identityTrustLevel = 'phone_matches_customer', metaExtra = {}, preDispatchCheck = null, sendOutcome = null, operatorInitiated = false, customerInitiated = false) {
  // Per-contact phase state (codex r19): dispatchStarted must reflect THIS
  // attempt only — a prior contact's handoff must not classify a later
  // contact's pre-dispatch throw as uncertain. (retryable/dispatchUncertain
  // stay sticky across the loop by design.)
  if (sendOutcome && typeof sendOutcome === 'object') sendOutcome.dispatchStarted = false;
  if (!body) {
    // A null render is a transient failure (template lookup catch returns
    // null) — callers with a durable claim must keep it for the sweep
    // rather than clearing the obligation (codex #3233 r12).
    if (sendOutcome && typeof sendOutcome === 'object') sendOutcome.retryable = true;
    logger.warn(`[appt-remind] Empty SMS body for customer ${customerId}, skipping ${messageType}`);
    return false;
  }
  if (!phone) {
    logger.warn(`[appt-remind] No phone for customer ${customerId}, skipping SMS`);
    return false;
  }
  // window_unknown: the body quotes no arrival window (a windowless
  // reschedule: "at a time we'll confirm"). Its rendered_slot_ms still feeds
  // the move guard, but is never recorded as the promised window — the
  // no-show detector reads that key as the window the customer was told.
  const windowUnknown = metaExtra.window_unknown === true;
  const recordedMeta = { ...metaExtra };
  if (windowUnknown) delete recordedMeta.rendered_slot_ms;

  const appSelected = await require('./messaging/push-channel-routing').wantsAppFirst({
    to: phone, channel: 'sms', audience: 'customer', customerId, purpose, operatorInitiated,
    metadata: { original_message_type: messageType, ...recordedMeta, useCustomerChannel: true },
  });
  if (!appSelected && await isLandline(customerId, phone)) {
    return false;
  }
  // The canonical sender resolves App again and may fall back to SMS. Run
  // the appointment landline guard on that actual SMS leg, even when the
  // optional proactive lookup gate is off or the channel changed mid-send.
  const dispatchCheckBase = appSelected ? async ({ channel } = {}) => {
    if (channel === 'sms' && await isLandline(customerId, phone)) {
      return { ok: false, code: 'NON_MOBILE_SMS_RECIPIENT', reason: 'Appointment recipient cannot receive SMS' };
    }
    return typeof preDispatchCheck === 'function' ? preDispatchCheck() : { ok: true };
  } : preDispatchCheck;

  // Finding #2 (round-4 P1) used to recheck the callback-number hold here,
  // composed into dispatchCheck ahead of any caller preDispatchCheck, to
  // close a race between safeSendAppointment's one-time entry read and this
  // contact's provider handoff. Round 5 found the SAME race shape in
  // twilio.js's en-route/arrival senders (which never went through here at
  // all) — a structural signal that per-sender rechecks would keep needing
  // chasing. The recheck now lives ONCE, inside sendCustomerMessage itself
  // (the actual provider chokepoint every one of these sends passes),
  // keyed since round 6 on the send's own destination number (so it no
  // longer depends on the appointmentId threaded below). This
  // dispatchCheckBase (the landline recheck) is passed straight through —
  // sendCustomerMessage's own boundary covers the callback hold.

  // (The grouped-move hold for appointment notices is enforced inside
  // sendCustomerMessage itself — the canonical path every SMS leg passes,
  // direct callers included — keyed on purpose + appointmentId. Its
  // MOVE_HOLD block reaches callers via sendOutcome.blockedCode below.)

  let result;
  try {
    result = await sendCustomerMessage({
    to: phone,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose,
    customerId,
    identityTrustLevel,
    // Send-window exemption for AUTHENTICATED operator actions only (the
    // rain-out/quick-move contract): a dispatcher marking a visit no-show
    // at 20:30 and explicitly asking to notify is acting live, and the
    // window exists to stop AUTOMATED night sends. Threaded from the
    // route through the handler — never defaulted true, and cron/
    // customer-driven callers leave it false so they stay fenced.
    ...(operatorInitiated === true ? { operatorInitiated: true } : {}),
    // The customer side of the same exemption: this text answers the
    // account holder's own action this request (an online self-booking's
    // confirmation). Threaded per contact by safeSendAppointment, never
    // defaulted true, never persisted on a replay.
    ...(customerInitiated === true ? { customerInitiated: true } : {}),
    metadata: { original_message_type: messageType, ...recordedMeta, useCustomerChannel: true },
    // Canonical visit linkage for the audit row (messaging_audit_log.
    // appointment_id) — sms_log metadata does NOT survive the provider
    // handoff (twilio-sms.js forwards an allowlist), so the audit record is
    // the only queryable delivery evidence per visit (codex #3233 r2).
    ...(metaExtra.scheduled_service_id ? { appointmentId: String(metaExtra.scheduled_service_id) } : {}),
    // ABA guard input (codex r39): the slot this body was rendered against,
    // verified live at both canonical move-hold checkpoints.
    ...(Number.isFinite(metaExtra.rendered_slot_ms) ? { renderedSlotMs: metaExtra.rendered_slot_ms } : {}),
    ...(windowUnknown ? { promisedWindowUnknown: true } : {}),
    // Optional caller-supplied final recheck at the provider handoff —
    // race-sensitive senders (the admin reschedule notice) abort here if
    // the appointment moved or went terminal while validators ran. (The
    // callback-number-hold recheck this used to also carry — round-4
    // finding #2 — now lives inside sendCustomerMessage itself, keyed on
    // the destination number; see the comment near dispatchCheckBase.)
    ...(typeof dispatchCheckBase === 'function' ? { preDispatchCheck: dispatchCheckBase } : {}),
  });
  } catch (sendErr) {
    // Only a throw AFTER the provider handoff began is dispatch-uncertain
    // (audit persistence follows dispatch); the fence preDispatchCheck
    // marks dispatchStarted immediately before the handoff, so earlier
    // throws (contact load, validation, blocked-audit) stay retryable
    // (codex r16/r17).
    if (sendOutcome && typeof sendOutcome === 'object' && sendOutcome.dispatchStarted === true) {
      // A KNOWN provider outcome on the error (attached by the canonical
      // sender when audit persistence throws) beats phase inference: a
      // definite sent:false is a plain retryable failure (codex r18).
      if (sendErr && sendErr.providerOutcome && sendErr.providerOutcome.sent === false) {
        sendOutcome.retryable = sendOutcome.retryable === true || sendErr.providerOutcome.retryable === true;
      } else {
        sendOutcome.dispatchUncertain = true;
      }
    }
    throw sendErr;
  }
  // Callers that must distinguish transient provider failures (Twilio
  // 429/5xx/timeouts — sendCustomerMessage returns { sent:false,
  // retryable:true }) from deterministic non-delivery pass an out-param:
  // the boolean return alone collapses that distinction (codex #3233 r6).
  applySafeSendOutcome(sendOutcome, result);
  if (result.blocked || result.sent === false) {
    logger.warn(`[appt-remind] SMS blocked for customer ${customerId}: ${result.code || 'unknown'} ${result.reason || ''}`);
    return false;
  }
  // Sticky fanout acceptance (codex r34): once ANY contact was accepted
  // by the provider, a later contact's throw must not classify the whole
  // fanout as retryable — a retry would double-text the accepted
  // recipient. Callers finalize 'sent' when this is set.
  // textAccepted: not for a muted template or a gated send, which also report sent.
  if (sendOutcome && typeof sendOutcome === 'object') Object.assign(sendOutcome, { providerAccepted: true, textAccepted: result.deliveryOutcome !== 'not_sent' });
  return true;
}

function applySafeSendOutcome(sendOutcome, result) {
  if (!sendOutcome || typeof sendOutcome !== 'object') return;
  sendOutcome.retryable = sendOutcome.retryable === true || result.retryable === true
    || result.code === 'PRE_DISPATCH_CHECK_FAILED'
    || result.code === 'CONSENT_LOOKUP_FAILED';
  if (result.deliveryOutcome === 'uncertain') sendOutcome.dispatchUncertain = true;
  sendOutcome.blockedCode = ['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'].includes(sendOutcome.blockedCode)
    ? sendOutcome.blockedCode
    : (result.code || null);
  sendOutcome.lastCode = result.code || null;
  sendOutcome.lastDeferred = result.deferred === true;
  sendOutcome.lastNextAllowedAt = result.nextAllowedAt || null;
}

async function hasDeliveredAppointmentAudit(serviceIds, customerId) {
  const direct = Boolean(await db('messaging_audit_log')
    .whereIn('appointment_id', serviceIds)
    .whereIn('purpose', ['appointment_reminder_72h', 'appointment_reminder_24h', 'appointment_confirmation'])
    .whereNotNull('sent_at')
    .whereRaw("(provider_message_id ~ '^(SM|MM)' OR channel IN ('email', 'push'))")
    .first('id'));
  if (direct) return true;
  return require('./same-day-reminder-digest').hasDeliveredDigestReminder(db, { customerId, serviceIds });
}

// Short stable key for one text recipient (a hash of the last ten phone digits): the cancel card pins who gets the
// approved text without storing the number a second time, and the send finds the approved body by it.
function noticeRecipientKey(phone) {
  return require('crypto').createHash('sha256').update(lastTenDigits(phone) || '').digest('hex').slice(0, 16);
}

// The cancellation text for ONE recipient. handleCancellation sends with it, and the Intelligence Bar cancel card
// previews with it (`preview`), so the two cannot drift. A send renders the live template (weighted variants
// included); a card that approved a text passes `approvedNotice` (Map recipient key -> body) and the send uses that
// exact body, refusing a recipient the card did not approve. A preview passes `templateBody` (the variant the card
// picked, null = the base row) so a later re-check renders the same wording.
async function renderCancellationBody({ customer, contact, record, scheduledServiceId, approvedNotice = null, templateBody = null, preview = false }) {
  const approved = approvedNotice ? approvedNotice.get(noticeRecipientKey(contact.phone)) : null;
  if (approvedNotice && !approved) throw new Error('The cancellation text was approved for other recipients; this contact was not on the card');
  const apptTime = new Date(record.appointment_time);
  const vars = {
    first_name: firstNameFrom(contact.name) || customer?.first_name || 'there',
    service_type: smsServiceLabelStored(record.service_type),
    day: formatDay(apptTime),
    date: formatDate(apptTime),
  };
  const context = { workflow: 'appointment_cancelled', entity_type: 'scheduled_service', entity_id: scheduledServiceId };
  if (approvedNotice) {
    // The approved body is sent as the card showed it, but the template's kill switch still applies: a template
    // disabled or removed after the card was built must stop the send (renderRequiredTemplate throws when it is
    // missing or inactive, exactly as for an unapproved send). Rendered unaudited with no variant roll: only the live check matters.
    await renderRequiredTemplate('appointment_cancelled', vars, context, { audit: false, noVariants: true });
    return approved;
  }
  if (!preview) return renderRequiredTemplate('appointment_cancelled', vars, context);
  try {
    // A pinned variant body skips getTemplate's active check, so confirm the template itself is live first.
    if (templateBody != null) await renderRequiredTemplate('appointment_cancelled', vars, context, { audit: false, noVariants: true });
    return await renderRequiredTemplate('appointment_cancelled', vars, context, templateBody != null ? { audit: false, templateBody } : { audit: false, noVariants: true });
  } catch {
    return null;
  }
}

// Who an appointment notice goes to, before any send-time hold: the appointment contacts, minus third parties still
// waiting on their double opt-in, with the account holder as the fallback (never over an explicit opt-out). The ONE
// resolution safeSendAppointment sends with and the Intelligence Bar cancel card previews.
async function resolveNoticeContacts(customer, prefs, messageType, purpose = 'appointment') {
  const contacts = getAppointmentContacts(customer, prefs);
  if (!contacts.length) return { contacts, allowedContacts: [] };
  // Recipient double opt-in hold (gated): third-party contacts the portal
  // flow has asked to confirm (pending/declined row) don't get texts until
  // they reply YES. No row = grandfathered. Shared with the twilio.js
  // en-route/arrived loops; fail-open on lookup errors.
  const { filterRecipientsByOptin } = require('./recipient-optin');
  let allowedContacts = await filterRecipientsByOptin(contacts, customer.id);
  // The contact's OWN choices (contact login, GATE_CONTACT_LOGIN): a contact
  // who declined this purpose, or texts altogether, is held — narrows only;
  // the customer row's toggle above still decides for everyone.
  allowedContacts = await require('./contact-notification-prefs').filterContactsByOwnPrefs(
    allowedContacts, customer.id, require('./messaging/policy').PURPOSE_POLICY[purpose]?.prefsColumn || null, { channel: 'sms' },
  );
  // Hold emptied a NON-empty list: fall back to the primary account holder
  // (always a legitimate recipient of their own appointment changes; their
  // own consent is validated at send time) so reschedule/cancel/no-show
  // notices from DIRECT callers never silently vanish (#2956 codex r7).
  // …but NEVER over an explicit opt-out (codex #2992 P1): the resolver now
  // honors a stored `false`, so re-adding the holder here would reinstate
  // exactly the messages the toggle promises to stop. An unreadable preference
  // is treated the same way — fail closed rather than guess.
  const { prefsUnavailable: primaryPrefsUnavailable } = require('./customer-contact');
  const primaryOptedOut = primaryPrefsUnavailable(prefs) || prefs?.appointment_notify_primary === false;
  if (!allowedContacts.length && contacts.length && !primaryOptedOut) {
    const { getPrimaryContact } = require('./customer-contact');
    const primary = getPrimaryContact(customer);
    if (primary.phone) {
      logger.info(`[appt-remind] All recipients held by opt-in for customer ${customer.id} — falling back to primary for ${messageType}`);
      allowedContacts = [{ ...primary, role: 'primary' }];
    }
  }
  return { contacts, allowedContacts };
}

// Notes a fan-out contact nobody reached (see sharedOutcome.failedRecipients in safeSendAppointment). A contact held for
// a later send (the quiet-hours queue) has its own rail and is not a failure.
// `heldIsFailure`: a recipient held for the send window is normally carried by the scheduled rail (so it is not a failure
// here); a send that must not queue (the fenced recovery send) counts it as not reached.
function recordFailedRecipient(sharedOutcome, contact, sent, { heldIsFailure = false } = {}) {
  if (sent) return;
  // Sticky across the fan-out (lastCode is reset per contact): a window hold on ANY recipient, for the fenced recovery send.
  if (sharedOutcome.lastCode === 'QUIET_HOURS_HOLD' && sharedOutcome.lastDeferred) sharedOutcome.windowHeldAny = true;
  if (!heldIsFailure && sharedOutcome.lastCode === 'QUIET_HOURS_HOLD' && sharedOutcome.lastDeferred && sharedOutcome.lastNextAllowedAt) return;
  sharedOutcome.failedRecipients.push(isServiceContactRole(contact.role) ? 'service contact' : 'account holder');
}

async function safeSendAppointment(customer, prefs, renderBody, messageType = 'appointment_reminder', purpose = 'appointment', metaExtra = {}, sendOptions = {}) {
  // An UNREADABLE preferences row (a failed notification_prefs read, or a
  // saved property whose toggles could not be read under
  // GATE_APP_PROPERTY_TEXTS) is a RETRYABLE non-send, never a definitive
  // one: the direct cancellation / series / reschedule callers classify on
  // `sendOutcome.retryable` and must not finalize their durable claims as
  // suppressed on a transient miss (GitHub codex #4299 r3 P1). Fail closed
  // here — no service-contact fan-out on unknown settings either.
  if (prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true) {
    if (sendOptions.sendOutcome && typeof sendOptions.sendOutcome === 'object') {
      sendOptions.sendOutcome.retryable = true;
      sendOptions.sendOutcome.lastCode = 'PREFERENCES_UNAVAILABLE';
      // A RECOGNIZED hold code: deliverAppointmentNotice keys its "leave the
      // row unmarked, no email fallback" path on blockedCode (GitHub codex
      // #4299 r6 P1) — an unreadable row must never fall through to an
      // email that re-resolves without the property's reminder toggle.
      sendOptions.sendOutcome.blockedCode = 'REMINDER_PREFERENCES_HOLD';
    }
    logger.warn(`[appt-remind] notification preferences unreadable for customer ${customer?.id || 'unknown'} — ${messageType} held for retry`);
    return false;
  }
  // callback_number_needed hold — SINGLE boundary (codex round-2 finding
  // #7, PR #4807): every visit-scoped customer-facing SMS this file sends
  // (reminders, confirmation, reschedule, cancellation, no-show, series
  // cancellation all call safeSendAppointment) is gated HERE, once, instead
  // of at scattered call sites a future sender could forget to check.
  // metaExtra.scheduled_service_id/visit_id are already threaded by every
  // caller (visit_id carries a grouped occurrence — finding #5: a
  // pre-existing sibling can be the notification OWNER while the
  // call-created row carries the hold, so every member of the group is
  // checked, not just the one id a given caller happens to hold).
  // callbackNumberHoldActiveForVisit fails CLOSED (finding #3): an
  // unreadable result suppresses the SMS leg like a real hold, never
  // clears it — every caller already has (or degrades gracefully without)
  // an email fallback for the true-held case.
  // Codex round 7 P2: an App-push reminder (expectedChannel 'push') never
  // dials the number — the hold is about TEXTING it. Returning here before
  // safeSend routes through wantsAppFirst suppressed the app notification
  // and pushed the notice to email (or lost it). For push the pre-check
  // only narrows the fan-out to the account holder's app leg (below); that
  // leg's SMS fallback still hits disclaimedNumberBlocksSend at
  // sendCustomerMessage 6.45 / the provider boundary / twilio.js dispatch().
  let callbackHeldAppLegOnly = false;
  if (metaExtra?.scheduled_service_id || metaExtra?.visit_id) {
    const callbackHeld = await callbackNumberHoldActiveForVisit({
      scheduledServiceId: metaExtra.scheduled_service_id,
      // Only include the key when THIS caller actually resolved it (the
      // reminder cron, which already read visit_id off its own svc query) —
      // an explicit null still means "confirmed ungrouped" and is trusted
      // as-is. Every other caller (confirmation, reschedule, cancellation,
      // no-show, series cancellation) never sets metaExtra.visit_id at all,
      // so omitting the key here lets the predicate resolve it itself
      // (finding #4) instead of reading a plain `undefined` as "no group".
      ...(metaExtra.visit_id !== undefined ? { visitId: metaExtra.visit_id } : {}),
    });
    if (callbackHeld && sendOptions.expectedChannel === 'push') {
      callbackHeldAppLegOnly = true;
      logger.info(`[appt-remind] ${metaExtra.scheduled_service_id || metaExtra.visit_id} (${messageType}) is under a callback-number hold — App leg only; any SMS fallback stays blocked at the send boundary`);
    } else if (callbackHeld) {
      if (sendOptions.sendOutcome && typeof sendOptions.sendOutcome === 'object') {
        // RETRYABLE, not a deterministic block (same posture as
        // PREFERENCES_UNAVAILABLE above): the hold can clear later, and a
        // caller with no email fallback (reschedule/cancellation today)
        // must not finalize a durable claim as permanently suppressed —
        // it re-arms and this boundary re-decides on the next attempt.
        sendOptions.sendOutcome.retryable = true;
        sendOptions.sendOutcome.lastCode = 'CALLBACK_NUMBER_HOLD';
      }
      logger.info(`[appt-remind] SMS leg held for ${metaExtra.scheduled_service_id || metaExtra.visit_id} (${messageType}) — caller disclaimed this number (callback_number_needed); any email fallback carries the notice instead`);
      return false;
    }
  }
  const resolvedNotice = await resolveNoticeContacts(customer, prefs, messageType, purpose);
  if (!resolvedNotice.contacts.length) {
    logger.warn(`[appt-remind] No appointment contact for customer ${customer?.id || 'unknown'}, skipping SMS`);
    return false;
  }

  let sentAny = false;
  let allowedContacts = resolvedNotice.allowedContacts;
  // Round 7 P2: under a callback-number hold only the account holder's App
  // leg proceeds (no other contact is texted on this visit while held —
  // the pre-check's standing rule for the SMS path).
  if (callbackHeldAppLegOnly) {
    const holderPhone = lastTenDigits(customer.phone);
    allowedContacts = allowedContacts.filter((c) => lastTenDigits(c.phone) === holderPhone);
    if (!allowedContacts.length) {
      if (sendOptions.sendOutcome && typeof sendOptions.sendOutcome === 'object') {
        sendOptions.sendOutcome.retryable = true;
        sendOptions.sendOutcome.lastCode = 'CALLBACK_NUMBER_HOLD';
      }
      return false;
    }
  }
  // Callers that need outcome classification pass their own object; a local
  // one otherwise, so per-call hold evidence is always readable here.
  const sharedOutcome = (sendOptions.sendOutcome && typeof sendOptions.sendOutcome === 'object')
    ? sendOptions.sendOutcome
    : {};
  const heldContacts = [];
  const moveHeldRoles = [];
  // Recipients this fan-out reached nobody at (provider failure, opt-out, landline block...) while the call as a whole
  // may still return true because ANOTHER contact was accepted. Out-param only, never part of the boolean return:
  // a caller that finalizes on acceptance (handleCancellation) reads it to report a partial delivery. Contacts held
  // for a later send (quiet hours queue, move-hold office hand-off) have their own rail and are not listed.
  sharedOutcome.failedRecipients = [];
  // The numbers this fan-out really texted (accepted by the provider): the visit-only leg skips exactly these.
  sharedOutcome.servedPhones = [];
  // Only the holder can use App. Resolve that leg before accepting any
  // contact text, so a pending push can leave the whole reminder open.
  const primaryPhone = lastTenDigits(customer.phone);
  allowedContacts = [...allowedContacts].sort((a, b) =>
    Number(lastTenDigits(b.phone) === primaryPhone) - Number(lastTenDigits(a.phone) === primaryPhone));
  for (const contact of allowedContacts) {
    const body = typeof renderBody === 'function' ? await renderBody(contact) : renderBody;
    const identityTrustLevel = isServiceContactRole(contact.role)
      ? 'service_contact_authorized'
      : 'phone_matches_customer';
    // Reset the NON-sticky per-call fields before each contact — a held
    // predecessor's evidence must not classify a later opted-out/landline
    // contact (which returns false without touching them) as held.
    sharedOutcome.lastCode = null;
    sharedOutcome.lastDeferred = false;
    sharedOutcome.lastNextAllowedAt = null;
    const checkBeforeSend = sendOptions.expectedChannel === 'push' && lastTenDigits(contact.phone) === primaryPhone
      ? async () => {
        const current = await getReminderPrefs(customer.id);
        const channel = purpose === 'appointment_reminder_72h' ? current.reminder72hChannel : current.reminder24hChannel;
        if (current.unavailable || channel !== 'push') {
          return { ok: false, code: 'REMINDER_PREFERENCES_HOLD', reason: 'Reminder channel must be reloaded by the next scan' };
        }
        return sendOptions.preDispatchCheck ? sendOptions.preDispatchCheck() : { ok: true };
      } : sendOptions.preDispatchCheck || null;
    const contactMeta = sendOptions.expectedChannel === 'push'
      ? { ...metaExtra, requestedChannel: 'push' } : metaExtra;
    // sendOptions.customerInitiated covers the account holder only: on a
    // self-booking that is who acted. On a live SMS reply, customerInitiatedPhone
    // additionally verifies the live sender matches the reloaded primary and actual
    // recipient in canonical E.164 format at dispatch time.
    const contactCustomerInitiated = contactIsCustomerInitiated(sendOptions, contact.phone, customer.phone, primaryPhone);
    const sent = await safeSend(customer.id, contact.phone, body, messageType, purpose, identityTrustLevel, contactMeta, checkBeforeSend, sharedOutcome, sendOptions.operatorInitiated === true, contactCustomerInitiated);
    if (!sent && ['PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'].includes(sharedOutcome.lastCode)) break;
    // sendOptions.noDeferredQueue (the cancel recovery send): a held recipient is never queued for a later replay, which would
    // run without the cancellation generation and visit-date constraints. It is reported as not reached instead.
    if (!sent && !sendOptions.noDeferredQueue && sharedOutcome.lastCode === 'QUIET_HOURS_HOLD'
      && sharedOutcome.lastDeferred && sharedOutcome.lastNextAllowedAt) {
      heldContacts.push({ contact, body, nextAllowedAt: sharedOutcome.lastNextAllowedAt });
    }
    // A move-hold block mid-fan-out (codex r30/r35): before anything was
    // accepted the whole notice defers (sticky blockedCode, caller leaves
    // its flags open and retries everything). AFTER an accepted contact,
    // the caller will finalize 'sent' — so a held later contact would
    // silently lose its copy: record it and hand the remainder to the
    // office lane below (the quiet-hours partial rail can't carry it — a
    // frozen queued body could announce the pre-move slot).
    if (!sent && sharedOutcome.lastCode === 'MOVE_HOLD') {
      if (!sentAny) break;
      moveHeldRoles.push(contact.role || 'service');
      continue;
    }
    recordFailedRecipient(sharedOutcome, contact, sent, { heldIsFailure: sendOptions.noDeferredQueue === true });
    if (sent) sharedOutcome.servedPhones.push(contact.phone);
    sentAny = sentAny || sent;
  }
  if (sentAny && moveHeldRoles.length) {
    const handedOff = await handOffToOffice(
      'Held appointment notice needs a manual send',
      `A ${messageType} text to ${moveHeldRoles.length} appointment contact(s) (${moveHeldRoles.join(', ')}) was held by an in-progress visit move after another contact was already texted — send it from the composer once the stop settles.`,
    );
    if (handedOff) logger.info(`[appt-remind] ${messageType}: ${moveHeldRoles.length} move-held contact(s) handed to the office lane (partial fan-out)`);
  }
  // Partial fan-out across the 20:00 boundary (codex r20): one accepted
  // contact makes callers finalize 'sent', so a later held contact would
  // silently vanish — persist ONLY the held recipients on the scheduled
  // rail (call-booking secondary precedent). When NOTHING was accepted the
  // callers' own defer/skip paths re-fire the whole notice, so queueing
  // here too would double-text — rows are queued only on partial success.
  if (sentAny && heldContacts.length) {
    // A contact whose held text was QUEUED is served too: the visit-only leg must not text the same number again.
    sharedOutcome.servedPhones.push(...(await queueHeldNoticeContacts({ customer, heldContacts, messageType, purpose, metaExtra })));
  }
  return sentAny;
}

// Persist the held recipients of a PARTIALLY delivered appointment-notice
// fan-out on the scheduled-SMS rail. The row belongs to the CONTACT's phone
// (frozen at enqueue — NO refresh_customer_phone; a send-time swap to the
// account holder would misdeliver); the registry's contact-slot recheck
// re-runs the same contact resolution the fan-out used at 8:00 AM. A held
// 24h reminder is SKIPPED, not queued: its 8:00 AM replay lands on the
// visit's own day (owner ruling 2026-08-07 — the Tsai/Louis incident class),
// and the delivered contact already carries the reminder.
async function queueHeldNoticeContacts({ customer, heldContacts, messageType, purpose, metaExtra }) {
  if (purpose === 'appointment_reminder_24h') {
    logger.info(`[appt-remind] ${heldContacts.length} held 24h-reminder contact(s) for customer ${customer.id} SKIPPED — an 8AM replay would land on the visit's own day`);
    return [];
  }
  const TWILIO_NUMBERS = require('../config/twilio-numbers');
  // Which visit state the notice DESCRIBES (codex r22). A confirmation or
  // prep text is about an UPCOMING visit, so the shared liveness predicate
  // is right for it. A cancellation / no-show notice is the opposite: its
  // visit is deliberately terminal, so the liveness predicate would drop
  // the replay outright (and, if the visit were restored overnight, would
  // instead send a frozen cancellation for a live appointment). Stamp the
  // statuses the replay must still find so the registry can check the
  // right thing.
  const TERMINAL_NOTICE_STATUSES = {
    // Both spellings: the self-heal set treats 'canceled' as equivalent, so
    // a row written either way must still replay.
    appointment_cancelled: ['cancelled', 'canceled'],
    // The SERIES cancellation is the same class of notice, anchored to the
    // representative visit (codex r23) — without this entry its held
    // contacts fall through to the liveness predicate and are dropped
    // while the series claim finalizes as sent. (No no-show entry: the
    // only no-show caller is operator-initiated and window-exempt, so its
    // contacts can never be held — codex r25.)
    appointment_series_cancelled: ['cancelled', 'canceled'],
  };
  const requiredVisitStatuses = TERMINAL_NOTICE_STATUSES[messageType] || null;
  // Upcoming-visit notices embed the slot in their frozen copy (codex
  // r25): a confirmation queued at 21:00 for a visit the dispatcher (or
  // SmartRebooker, which forces status back to 'confirmed') moves again
  // before 08:00 would announce the WRONG date/window under a passing
  // liveness check. Snapshot the slot the body was rendered against so the
  // replay can compare; a failed read stamps nothing (legacy behavior —
  // status checks still apply). Terminal notices carry no future slot.
  let slotStamp = null;
  if (!requiredVisitStatuses && metaExtra.scheduled_service_id) {
    try {
      const slotRow = await db('scheduled_services')
        .where({ id: metaExtra.scheduled_service_id })
        .first('scheduled_date', 'window_start');
      if (slotRow) {
        const ymd = slotRow.scheduled_date instanceof Date
          ? slotRow.scheduled_date.toISOString().slice(0, 10)
          : String(slotRow.scheduled_date || '').slice(0, 10);
        slotStamp = {
          ...(ymd ? { slot_scheduled_date: ymd } : {}),
          ...(slotRow.window_start ? { slot_window_start: String(slotRow.window_start).slice(0, 5) } : {}),
        };
        if (!Object.keys(slotStamp).length) slotStamp = null;
      }
    } catch (slotErr) {
      logger.warn(`[appt-remind] slot snapshot read failed for ${metaExtra.scheduled_service_id} — queueing without one: ${slotErr.message}`);
    }
  }
  const queuedPhones = [];
  for (const held of heldContacts) {
    const heldRow = {
      customer_id: customer.id,
      direction: 'outbound',
      from_phone: TWILIO_NUMBERS.getOutboundNumber(),
      to_phone: held.contact.phone,
      message_body: held.body,
      status: 'scheduled',
      scheduled_for: new Date(held.nextAllowedAt),
      message_type: messageType,
      metadata: JSON.stringify({
        entry_point: 'appointment_notice_contact_deferred',
        ...(metaExtra.scheduled_service_id ? { scheduled_service_id: metaExtra.scheduled_service_id } : {}),
        // The held body was rendered from this row; the scheduler replay
        // forwards it so the morning send keeps its template attribution.
        ...(metaExtra.templateKey ? { template_key: metaExtra.templateKey } : {}),
        appointment_contact_role: held.contact.role || null,
        original_block_code: 'QUIET_HOURS_HOLD',
        replay_purpose: purpose,
        // A day-only body keeps its promise fields (promise_level, window_unknown, guard fields) so the 8 AM replay
        // records a DAY promise, not an unknown window (which the readers count as an hour). {} for a window body.
        ...require('./time-promise').promiseMetaOf(metaExtra),
        ...(requiredVisitStatuses ? { required_visit_statuses: requiredVisitStatuses } : {}),
        ...(slotStamp || {}), ...metaExtra.linked_replay, // the other linked jobs it names, if any
        resolve_from_by_customer: true,
      }),
    };
    // The fan-out already partially delivered, so callers finalize the
    // notice as sent — this queued row is the held contact's ONLY delivery
    // obligation (codex r27). Re-arming the whole notice would double-text
    // the accepted contact, so the enqueue itself retries, and exhaustion
    // hands the obligation to the office lane as a durable admin
    // notification (the same exception rail as the estimate-accept
    // booking link).
    let queued = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3 && !queued; attempt += 1) {
      try {
        await db('sms_log').insert(heldRow);
        queued = true;
      } catch (queueErr) {
        lastErr = queueErr;
        if (attempt < 3) await new Promise((r) => setTimeout(r, attempt * 250));
      }
    }
    const contactRole = held.contact.role || 'service';
    if (queued) {
      logger.info(`[appt-remind] ${messageType} to ${contactRole} held outside the 8AM-8PM ET send window — queued for ${held.nextAllowedAt}`);
      queuedPhones.push(held.contact.phone);
      continue;
    }
    logger.error(`[appt-remind] held ${messageType} requeue failed for ${contactRole} (customer ${customer.id}) after 3 attempts: ${lastErr?.message}`);
    try {
      const { raiseAdminAlert } = require('./admin-alert-compose');
      const noticeWords = String(messageType).replace(/_/g, ' ').slice(0, 28);
      const roleWords = String(contactRole).replace(/_/g, ' ').slice(0, 18);
      await raiseAdminAlert('comms', {
        area: 'Comms',
        action: 'send a held appointment notice manually',
        why: `A held ${noticeWords} text for a ${roleWords} contact could not be queued after 3 tries.`,
        severity: 'needs-you',
        link: `/admin/customers?customerId=${customer.id}`,
        subject: { type: 'customer', id: String(customer.id) },
        doneWhen: 'notice_sent_manually',
        who: 'person',
      }, {
        bell: true,
        detail: `A ${messageType} text to a ${contactRole} contact was held for the 8 AM window but could not be queued, and the notice was already finalized for the other contact — send it from the composer.`,
        metadata: {
          customerId: customer.id,
          scheduledServiceId: metaExtra.scheduled_service_id || null,
          messageType,
          contactRole: held.contact.role || null,
          reason: 'held_notice_contact_enqueue_failed',
          heldForWindowOpen: held.nextAllowedAt,
        },
      });
    } catch (notifyErr) {
      logger.error(`[appt-remind] held-notice exception alert failed for customer ${customer.id}: ${notifyErr.message}`);
    }
  }
  return queuedPhones;
}

// ── Get customer + tech info ──

async function getCustomerAndTech(customerId, scheduledServiceId) {
  const customer = await db('customers').where({ id: customerId }).first();
  let techName = null;

  if (scheduledServiceId) {
    try {
      const svc = await db('scheduled_services')
        .where({ 'scheduled_services.id': scheduledServiceId })
        .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
        .select('technicians.name as tech_name')
        .first();
      techName = svc?.tech_name || null;
    } catch { /* technician join may fail */ }
  }

  return { customer, techName };
}

// Delivery channel is an account-level "how to reach me" preference, saved on
// the account owner's (primary profile's) row in the portal. Send paths load
// prefs by each appointment's service-property customer id, so a secondary
// property would otherwise miss the channel choice and default to SMS.
// Resolve it from the account's primary customer profile. (customers.account_id
// references customer_accounts.id, NOT a customers.id — so look up the primary
// profile rather than reading prefs by account_id directly.)
// `customerRow` is an optional pre-fetched customers row (must include
// account_id / is_primary_profile) so callers that already loaded the customer
// skip the extra query. Falls back to the passed `prefs` row on any miss.
async function resolveChannelPrefsRow(customerId, prefs = null, customerRow = null, conn = db) {
  let channelPrefs = prefs;
  // A FAILED owner-resolution read (as distinct from "no row") must surface
  // on the returned row (Codex #3361 r28 P1): the fallback prefs below are
  // then the CHILD/default toggles, not the account owner's stored choices,
  // and getReminderPrefs' `unavailable` only covered the initial child-row
  // query — a swallowed failure here left prefsKnown=true and let the
  // consent-blocked email fallback mail past an owner opt-out it never read.
  // The sentinel rides the row itself (same __prefsUnavailable shape the
  // PREFS_UNAVAILABLE marker uses) so every consumer of this resolver sees
  // it; channel readers ignore the extra key.
  let resolutionFailed = false;
  const swallow = () => { resolutionFailed = true; return null; };
  const customer = (customerRow && customerRow.account_id !== undefined)
    ? customerRow
    : await conn('customers').where({ id: customerId }).first('account_id', 'is_primary_profile', 'email').catch(swallow);
  let primary = null;
  if (customer && customer.is_primary_profile !== true && customer.account_id) {
    primary = await conn('customers')
      .where({ account_id: customer.account_id, is_primary_profile: true })
      .first('id', 'email')
      .catch(swallow);
    if (primary && String(primary.id) !== String(customerId)) {
      const ownerPrefs = await conn('notification_prefs').where({ customer_id: primary.id }).first().catch(swallow);
      channelPrefs = Object.assign({ __primaryCustomerId: primary.id }, ownerPrefs || channelPrefs);
    }
  }
  if (resolutionFailed) return { ...(channelPrefs || {}), __prefsUnavailable: true };
  if (!resolveHasAccountEmail(customer, primary)) return Object.assign({ __hasAccountEmail: false }, channelPrefs);
  return channelPrefs;
}

// `scheduledServiceId` (app property scope, PR 3): the visit the toggles are
// for. A visit stamped with a NON-primary saved property resolves its five
// appointment toggles + notify-primary from that property (ruling R1
// defaults) — enforced under GATE_APP_PROPERTY_TEXTS, shadow-logged
// otherwise; the channels below stay the customer's. Omitted = customer row.
// A property lookup that FAILS under enforcement reads as `unavailable`
// (held), never as the customer row's answer.
// The customer's notification_prefs row as it applies to ONE visit: the raw
// row, or (non-primary saved property, app property scope PR 3) the row with
// the six appointment columns resolved from that property. A failed READ, and
// a property lookup that fails under enforcement, both answer the
// PREFS_UNAVAILABLE sentinel — held, never the customer row's answer. Shared
// by getReminderPrefs and the direct reschedule / cancellation / no-show /
// series-cancellation notices, whose recipient list (appointment_notify_
// primary) must follow the property too (GitHub codex r0 P1).
// `lend`: only the sender of a day's one reminder passes it (reminder-day.js).
async function visitPrefsRow(customerId, scheduledServiceId = null, conn = db, lend = null) {
  const prefs = await conn('notification_prefs').where({ customer_id: customerId }).first().catch(() => PREFS_UNAVAILABLE);
  // Sentinel read inline: partial test doubles of customer-contact carry
  // PREFS_UNAVAILABLE but not the prefsUnavailable() helper.
  if (prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true || !scheduledServiceId) return prefs;
  try {
    return await require('./property-notification-prefs').prefsForVisit(prefs, customerId, scheduledServiceId, 'reminders', conn, ...(lend ? [{ lend }] : []));
  } catch (err) {
    logger.warn(`[appt-remind] property toggles unreadable for visit ${scheduledServiceId}: ${err.message}`);
    return PREFS_UNAVAILABLE;
  }
}

// The preference fields reminder24hWillSend reads, from the customer's notification_prefs row and the owner-resolved
// channel row. THE one place that maps them: getReminderPrefs (the senders) and loadReminder24hAnswers (the office's bulk
// read) both call it, so the two cannot drift.
function reminder24hInputsFromRows(prefs, channelPrefs, { hasAccountEmail = true } = {}) {
  return {
    smsEnabled: prefs?.sms_enabled !== false,
    emailEnabled: prefs?.email_enabled !== false,
    ownerEmailEnabled: channelPrefs?.email_enabled !== false,
    serviceReminder24h: prefs?.service_reminder_24h !== false,
    reminder24hChannel: apptChannel(channelPrefs?.service_reminder_24h_channel, { preserveAppChoice: true }),
    reminder24hChannelExplicit: channelPrefs?.service_reminder_24h_channel_explicit === true,
    hasAccountEmail: hasAccountEmail !== false,
  };
}

/**
 * The customer-level facts the 24-hour answer needs, from THREE bulk reads however many customers (the customers, their
 * account owners, the prefs rows): Map<customerId, { own, channel, customer, primary }> where `own` is the customer's
 * notification_prefs row (undefined = the table defaults, reminder on) and `channel` the row the channel is read from
 * (the account owner's row for a secondary profile, as resolveChannelPrefsRow does). Throws on a failed read.
 */
async function loadCustomerReminderContext(conn, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const customers = await conn('customers').whereIn('id', ids).select('id', 'account_id', 'is_primary_profile', 'email');
  const accounts = [...new Set(customers.filter((c) => c.is_primary_profile !== true && c.account_id).map((c) => c.account_id))];
  const owners = accounts.length
    ? await conn('customers').whereIn('account_id', accounts).where({ is_primary_profile: true }).select('id', 'account_id', 'email') : [];
  const ownerByAccount = new Map(owners.map((o) => [String(o.account_id), o]));
  const ownerIds = [...ownerByAccount.values()].map((o) => String(o.id));
  const rows = await conn('notification_prefs').whereIn('customer_id', [...ids, ...ownerIds]).select('*');
  const prefsOf = new Map(rows.map((r) => [String(r.customer_id), r]));
  const accountOf = new Map(customers.map((c) => [String(c.id), c]));
  for (const id of ids) {
    const customer = accountOf.get(id);
    const primary = customer && customer.is_primary_profile !== true && customer.account_id
      ? ownerByAccount.get(String(customer.account_id)) || null : null;
    const ownerId = primary ? String(primary.id) : null;
    const own = prefsOf.get(id);
    out.set(id, {
      own,
      channel: ownerId && ownerId !== id && prefsOf.get(ownerId) ? prefsOf.get(ownerId) : own,
      customer,
      primary,
    });
  }
  return out;
}

/** reminder24hWillSend over a customer's context, with the property's toggles laid over the row when `overlay` is given. */
function reminder24hAnswer({ own, channel, customer, primary }, overlay) {
  const prefs = overlay ? require('./property-notification-prefs').overlayPropertyPrefs(overlay.property, overlay.row, own) : own;
  return reminder24hWillSend({
    unavailable: false,
    ...reminder24hInputsFromRows(prefs, channel, {
      hasAccountEmail: resolveHasAccountEmail(customer, primary),
    }),
  });
}

const distinctIds = (values) => [...new Set((values || []).filter((v) => v != null).map(String))];

/**
 * Will the 24-hour reminder go out, for each of these customers (their own row, no saved property)? Map<customerId,
 * boolean>, from THREE bulk reads. Same rule as the senders: reminder24hWillSend over the prefs fields getReminderPrefs builds
 * (reminder24hInputsFromRows), the channel from the account owner's row for a secondary profile. No prefs row = table
 * defaults (reminder on). Throws on a failed read.
 */
async function loadReminder24hAnswers(conn, customerIds) {
  const ids = distinctIds(customerIds);
  const context = await loadCustomerReminderContext(conn, ids);
  return new Map(ids.map((id) => [id, reminder24hAnswer(context.get(id))]));
}

/**
 * Will the 24-hour reminder go out for each of these VISITS? Map<visit id, boolean>; `visits`: [{ id, customer_id,
 * property_id }]. The office's "customer asked for this time" hint (GATE_DAY_ONLY_PROMISE part E) reads it. The customer row
 * decides, except while property texts are ENFORCED (propertyTextsEnforced) for a visit stamped with an active non-primary
 * saved property of its customer: that property's toggles (its own row, else the relationship default, quiet for
 * rental_owned / managed_for_client) lie over the customer row, exactly as resolveAppointmentPrefs does for the senders
 * (property-notification-prefs.overlayPropertyPrefs). Shadow mode or scope off: the customer row, no property read. READ-ONLY
 * (no decision log). Reads: the three customer reads, plus two (properties, property prefs) only when enforced and a visit
 * is stamped. Throws on a failed read.
 */
async function loadVisitReminder24hAnswers(conn, visits) {
  const list = (visits || []).filter((v) => v && v.id != null && v.customer_id);
  const context = await loadCustomerReminderContext(conn, distinctIds(list.map((v) => v.customer_id)));
  const propertyPrefs = require('./property-notification-prefs');
  const overlays = propertyPrefs.propertyTextsEnforced() ? await propertyPrefs.loadVisitProperties(conn, list) : new Map();
  return new Map(list.map((v) => [v.id, reminder24hAnswer(context.get(String(v.customer_id)), overlays.get(v.id))]));
}

/**
 * The booking window's answers for ONE customer: { customer, properties } where `customer` is the customer row's answer and
 * `properties` maps each active non-primary saved property id to ITS answer, present only while property texts are enforced
 * (otherwise the customer row decides for every property and the map is empty). The modal picks by the property it books.
 * Throws on a failed read.
 */
async function loadBookingReminder24hAnswers(conn, customerId) {
  const id = String(customerId);
  const context = (await loadCustomerReminderContext(conn, [id])).get(id);
  const propertyPrefs = require('./property-notification-prefs');
  const properties = {};
  if (propertyPrefs.propertyTextsEnforced()) {
    const own = await conn('customer_properties').where({ customer_id: id }).select('id');
    const found = await propertyPrefs.loadVisitProperties(conn, own.map((p) => ({ id: p.id, customer_id: id, property_id: p.id })));
    for (const [propertyId, overlay] of found) properties[propertyId] = reminder24hAnswer(context, overlay);
  }
  return { customer: reminder24hAnswer(context), properties };
}

// `conn`: the caller's transaction (the make-room proof reads inside a reserve or extend); default the pool.
async function getReminderPrefs(customerId, { scheduledServiceId = null, conn = db, lend = null } = {}) {
  const prefs = await visitPrefsRow(customerId, scheduledServiceId, conn, lend);
  const channelPrefs = (await resolveChannelPrefsRow(customerId, prefs, null, conn)) || {};
  const reminder24hInputs = reminder24hInputsFromRows(prefs, channelPrefs, {
    hasAccountEmail: channelPrefs.__hasAccountEmail !== false,
  });

  return {
    raw: prefs || {},
    // The prefs LOOKUP failed (as distinct from "no row") — the toggles
    // below are fail-open defaults, not stored choices. Paths that would
    // bypass the sendCustomerMessage opt-out validator (the confirmation
    // email fallback) must fail CLOSED on this (Codex #3361 r22 P1).
    // Sentinel marker checked directly (same shape customer-contact's
    // prefsUnavailable() accepts) so partial test doubles of that module
    // don't have to carry the helper. Covers BOTH the child-row query and
    // the owner-profile channel resolution (Codex #3361 r28 P1): a
    // secondary-profile appointment whose owner lookup failed is equally
    // unknowable.
    unavailable: prefs?.__prefsUnavailable === true || channelPrefs.__prefsUnavailable === true,
    smsEnabled: reminder24hInputs.smsEnabled,
    // Portal-wide email opt-out (pre-push #3588 P1): the email-first 72h
    // promotion must not route around it — AppointmentEmail sends on the
    // transactional_required stream and does not enforce this toggle
    // itself. Same fail-open default shape as smsEnabled; the `unavailable`
    // sentinel above already fails the promotion closed when this could
    // not actually be read.
    emailEnabled: reminder24hInputs.emailEnabled,
    ownerEmailEnabled: reminder24hInputs.ownerEmailEnabled,
    appointmentConfirmation: prefs?.appointment_confirmation !== false,
    serviceReminder72h: prefs?.service_reminder_72h !== false,
    serviceReminder24h: reminder24hInputs.serviceReminder24h,
    confirmationChannel: apptChannel(channelPrefs.appointment_confirmation_channel),
    // Explicit confirmation-channel choice: stamped by the notifications
    // route on any customer write of the channel; read from the same
    // owner-resolved row as the channel itself. The new-client text + email
    // promotion skips it.
    confirmationChannelExplicit: channelPrefs.appointment_confirmation_channel_explicit === true,
    reminder72hChannel: apptChannel(channelPrefs.service_reminder_72h_channel, { preserveAppChoice: true }),
    // Explicit delivery-method choice (Codex #3588 P1): stamped by the
    // notifications route on any customer write of the 72h channel. Read
    // from the same owner-resolved row as the channel itself so a secondary
    // profile honors the account owner's choice.
    reminder72hChannelExplicit: channelPrefs.service_reminder_72h_channel_explicit === true,
    reminder24hChannel: reminder24hInputs.reminder24hChannel,
    reminder24hChannelExplicit: reminder24hInputs.reminder24hChannelExplicit,
    hasAccountEmail: reminder24hInputs.hasAccountEmail,
    primaryCustomerId: channelPrefs.__primaryCustomerId || null,
  };
}

// Deliver the confirmation SMS for an already-inserted reminder `record`.
// Split out of registerAppointment so the slow Twilio lookup + send can be
// driven either inline (booking_new / call-recording) or off the request path
// (admin manual save) without duplicating the prefs/landline/mark-sent logic.
// Operates on the record passed in — it does NOT re-fetch by default — so the
// inline callers keep their exact query sequence. The deferred path passes
// recheckBeforeSend so a same-second cancel/reschedule landing after the row
// was first read can still suppress the now-stale send.
// A HELD call-booking confirmation (quiet hours / grouped move) owes the
// open-estimate accept line the pipeline would have appended itself: the
// re-armed row carries confirmation_estimate_id (GH codex #3814 r2 P2).
// Re-verified at delivery — the pinned estimate must still be the newest
// open one and the accept must still adopt THIS visit — and appended for
// the account holder's own number only: a service contact must never
// receive the bearer link (#3814 r1 P1). Gate reads at call time (live
// kill). Best-effort: any failure sends the plain confirmation.
async function appendHeldEstimateAcceptLine(body, { record, contact, customer, scheduledServiceId }) {
  if (!body || !record?.confirmation_estimate_id || contact?.role !== 'primary') return body;
  try {
    const gates = require('../config/feature-gates');
    if (!gates.gateEnvValue('GATE_CALL_CONFIRMATION_ESTIMATE_LINK') || !gates.isEnabled('estimateExistingApptCustomerWide')) return body;
    const { samePhone } = require('./customer-contact');
    if (!customer?.phone || !samePhone(contact.phone, customer.phone)) return body;
    const { resolveConfirmationEstimate, appendEstimateAcceptLine } = require('./composer-customer-links');
    const estimate = await resolveConfirmationEstimate({
      customerId: customer.id, scheduledServiceId, estimateId: record.confirmation_estimate_id,
    });
    if (!estimate) {
      logger.info(`[appt-remind] held estimate accept line withheld for ${scheduledServiceId}: the pinned estimate is no longer open or no longer adopts this visit`);
      return body;
    }
    return appendEstimateAcceptLine(body, estimate, { scheduledServiceId });
  } catch (err) {
    logger.warn(`[appt-remind] held estimate accept line skipped for ${scheduledServiceId}: ${err.message}`);
    return body;
  }
}

// The "View and confirm / Everything about your visit" appointment-page link for a confirmation body. One place for
// the v2 row's vars and the day-only v2 row's vars.
async function confirmationAppointmentLine(scheduledServiceId, customerId) {
  // Confirm-first label ONLY when there is something to confirm:
  // a self-booked visit is inserted already confirmed
  // (routes/booking.js), and asking that customer to "view and
  // confirm" points at a page with no Confirm button.
  const svcRow = await db('scheduled_services')
    .where({ id: scheduledServiceId })
    .first('status', 'customer_confirmed');
  const alreadyConfirmed = String(svcRow?.status || '').toLowerCase() === 'confirmed'
    || !!svcRow?.customer_confirmed;
  const appointmentLink = await buildAppointmentLink(scheduledServiceId, {
    customerId,
    label: alreadyConfirmed ? 'Everything about your visit' : 'View and confirm your appointment',
  });
  return appointmentLink.line;
}

// The day-only confirmation (GATE_DAY_ONLY_PROMISE): the appointment-page ladder (GATE_APPOINTMENT_PAGE) uses
// appointment_confirmation_day_v2, else appointment_confirmation_day_v1. A missing, disabled or unrenderable day row
// answers null, and the caller sends today's window copy: a customer always gets a text, and a window text is the safe
// side. No {window} or {time} var is passed. `out.dayOnly` and `out.templateKey` record the row that rendered.
async function renderDayOnlyConfirmationBody({ scheduledServiceId, customerId, firstName, serviceLabel, date, day, rescheduleUrl, out, previewOverrides = null }) {
  const pageLadder = process.env.GATE_APPOINTMENT_PAGE === 'true';
  const key = pageLadder ? DAY_CONFIRMATION_KEYS.v2 : DAY_CONFIRMATION_KEYS.v1;
  const vars = { first_name: firstName || 'there', service_type: serviceLabel, day, date };
  if (pageLadder) vars.appointment_line = previewOverrides?.appointmentLine || await confirmationAppointmentLine(scheduledServiceId, customerId);
  else vars.reschedule_line = require('./reschedule-link').dayOnlyLineFor(rescheduleUrl);
  const renderOpts = previewOverrides ? { audit: false } : {};
  const body = await renderDayRow(key, vars, { workflow: 'appointment_confirmation', entity_type: 'scheduled_service', entity_id: scheduledServiceId }, renderOpts);
  if (body) {
    out.templateKey = key;
    out.dayOnly = true;
  }
  return body;
}

// The appointment_confirmation body, one place for the primary's confirmation
// (deliverConfirmation) and the replay to a service contact who answered YES
// (sendConfirmationToServiceContact). `ladder` (optional) receives the
// rendered row's templateKey, and dayOnly: true when the day-only row rendered (dayOnly in, GATE_DAY_ONLY_PROMISE).
async function renderConfirmationBody({ scheduledServiceId, customerId, firstName, serviceLabel, date, time, day, rescheduleLine, rescheduleUrl = null, dayOnly = false, ladder = null, previewOverrides = null }) {
  if (dayOnly) {
    const out = ladder || {};
    const dayBody = await renderDayOnlyConfirmationBody({ scheduledServiceId, customerId, firstName, serviceLabel, date, day, rescheduleUrl, out, previewOverrides });
    if (dayBody) return dayBody;
    delete out.dayOnly;
  }
  const renderOpts = previewOverrides ? { audit: false } : undefined;
  return renderAppointmentPageTemplate(
    'appointment_confirmation',
    async () => {
      const appointmentLine = previewOverrides?.appointmentLine || await confirmationAppointmentLine(scheduledServiceId, customerId);
      // {window}, not {time} — the v2 body quotes the 2-hour arrival
      // promise, and every sender resolves it through the one helper.
      const window = previewOverrides?.window ?? await confirmationArrivalWindow({ scheduledServiceId });
      return { first_name: firstName || 'there', service_type: serviceLabel, date, time, day, window, appointment_line: appointmentLine };
    },
    { first_name: firstName || 'there', service_type: serviceLabel, date, time, day, reschedule_line: rescheduleLine },
    { workflow: 'appointment_confirmation', entity_type: 'scheduled_service', entity_id: scheduledServiceId },
    ladder,
    renderOpts,
  );
}

// A visit moved again within minutes of an earlier customer move sends no
// notice of its own (options.deferNoticeMinutes, the public reschedule page's
// repeat moves). The row takes the same hold a grouped unit move takes
// (move_hold_until: every confirmation, 72h and 24h text of the visit waits, flags
// unmarked) for that many minutes from THIS move, so each further move pushes the
// deadline out, and the confirmation is re-armed, the same re-arm the send-window
// hold takes in handleReschedule. The 15-minute stranded-confirmation sweep then
// sends ONE text with the latest time once the visit has been quiet that long. No
// token is stamped: the grouped-move release only frees holds that carry one, so
// this hold simply lapses. A row that already carries a grouped-move hold is left alone. A windowless placeholder or a sibling-suppressed row keeps
// the normal path: the sweep skips the first and the slot owner carries the second.
// True only when asked and the row was re-armed; any miss sends as before.
async function coalesceRescheduleNotice(record, newApptTime, options) {
  const minutes = Number(options.deferNoticeMinutes);
  if (!(minutes > 0) || record.windows_preclosed || record.suppressed_by_sibling) return false;
  try {
    const rearmed = await db('appointment_reminders')
      .where({ id: record.id, appointment_time: newApptTime, suppressed_by_sibling: false, cancelled: false })
      // A grouped-move hold (it carries a token) keeps its own deadline: the update misses and the
      // move takes the normal path, where that hold defers the notice as it always has.
      .whereNull('move_hold_token')
      .update({
        confirmation_sent: false,
        confirmation_sent_at: null,
        move_hold_until: new Date(Date.now() + minutes * 60 * 1000),
        updated_at: new Date(),
      });
    return rearmed > 0;
  } catch (rearmErr) {
    logger.error(`[appt-remind] confirmation re-arm for coalesced reschedule notice failed: ${rearmErr.message}`);
    return false;
  }
}

// A lapsed move_hold_until with no token: the mark coalesceRescheduleNotice leaves (every
// grouped-move hold stamps both).
function isCoalescedNoticeRow(record) {
  return !!record.move_hold_until && !record.move_hold_token;
}

// The email key of a deferred confirmation. The ordinary key (visit + slot) would dedupe a
// move back to a slot that already got a confirmation (A, B, then A again within the
// window) against that older email, leaving B as the customer's latest notice. The hold
// stamp is one per burst and stays on the row until the send is marked, so a retry of the
// same deferred notice keeps its key. Null for every other confirmation (default key).
function coalescedNoticeEmailKey(record, scheduledServiceId, apptTime) {
  if (!isCoalescedNoticeRow(record)) return null;
  return `appointment.confirmation:${scheduledServiceId || record.customer_id}:${apptTime.getTime()}:coalesced:${new Date(record.move_hold_until).getTime()}`;
}

// The extra columns a delivered confirmation writes when it IS the deferred notice
// of a coalesced reschedule (coalesceRescheduleNotice: a lapsed move_hold_until that
// carries no token; every grouped-move hold stamps both). It stands in for the
// reschedule notice the repeat moves did not send, so it covers the reminder windows
// that notice would cover (reminderFlagsCoveredByNotice, the rule markRescheduleNoticeSent
// applies), and it clears the spent hold so a later confirmation reads as ordinary.
// Nothing for any other confirmation.
function coalescedNoticeCover(record, apptTime, sent) {
  if (!isCoalescedNoticeRow(record)) return {};
  const covered = sent ? reminderFlagsCoveredByNotice(apptTime) : {};
  return {
    move_hold_until: null,
    ...(covered.alreadyInside72hWindow ? { reminder_72h_sent: true, reminder_72h_sent_at: new Date() } : {}),
    ...(covered.alreadyInside24hWindow ? { reminder_24h_sent: true, reminder_24h_sent_at: new Date() } : {}),
  };
}

async function deliverConfirmation(record, { scheduledServiceId, customerId, apptTime, serviceLabel, recheckBeforeSend = false, customerInitiated }) {
  if (apptTime.getTime() <= Date.now()) {
    // Deferred path (codex #3609 r22 P2): the time this sender read can have
    // elapsed while a silent grouped move (keepPendingConfirmation) already
    // put a NEW future time on the row. Marking by id alone would burn that
    // confirmation with no text and nothing for the stranded sweep to
    // repair — re-read, and skip WITHOUT marking when the time moved (the
    // sweep resends the new time); the mark itself is fenced on the time.
    let fence = {};
    if (recheckBeforeSend) {
      const fresh = await db('appointment_reminders').where({ id: record.id }).first('appointment_time', 'cancelled', 'confirmation_sent', 'move_hold_until');
      if (!fresh || fresh.cancelled || fresh.confirmation_sent) return false;
      // A grouped unit move holds this row (move_hold_until, codex #3609
      // r29): skip WITHOUT marking — the sweep retries once the hold clears
      // (full move) or expires (abandoned partial).
      if (fresh.move_hold_until && new Date(fresh.move_hold_until).getTime() > Date.now()) return false;
      const freshAt = fresh.appointment_time ? new Date(fresh.appointment_time).getTime() : null;
      if (freshAt != null && freshAt !== apptTime.getTime()) {
        logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} deferred — the appointment moved to a new time under the send; the sweep resends with the new time`);
        return false;
      }
      if (fresh.appointment_time) fence = { appointment_time: fresh.appointment_time };
    }
    await db('appointment_reminders')
      .where({ id: record.id, ...fence })
      .update({ confirmation_sent: true, confirmation_sent_at: new Date() });
    logger.warn(
      `[appt-remind] Confirmation skipped for past appointment ${scheduledServiceId} ` +
      `at ${apptTime.toISOString()}`,
    );
    return false;
  }

  try {
    const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
    // Unreadable (a failed read, or the visit's saved property unreadable
    // under enforcement): the toggles below are fail-open defaults, not
    // choices — return WITHOUT marking so the sweep re-delivers, instead of
    // texting/emailing on a guess and closing the row (GitHub codex r4 P1).
    if (prefs.unavailable) {
      logger.warn(`[appt-remind] Confirmation for ${scheduledServiceId} held: notification preferences unreadable — row left unmarked for retry`);
      return false;
    }
    if (!prefs.appointmentConfirmation) {
      return closePreferenceSkippedConfirmation(record, { scheduledServiceId, customerId, apptTime, prefs, recheckBeforeSend });
    }
    // New-client promotion: every later read
    // of the channel below uses this value, so the send-window hold, the held
    // email leg and deliverAppointmentNotice all see the same channel.
    const confirmationChannel = await resolveConfirmationChannel(prefs, { customerId, scheduledServiceId });
    const { customer } = await getCustomerAndTech(customerId, scheduledServiceId);
    if (customer) {
      // Deferred path only: between sendConfirmation's initial read and this
      // send, an admin can cancel or reschedule the just-created appointment.
      // The cancel handler flips cancelled=true; the reschedule handler claims
      // confirmation_sent=true. Either means this confirmation is now redundant
      // (the cancel/reschedule notice owns the customer message and, for a
      // reschedule, our formatted time would be stale), so skip the send.
      if (recheckBeforeSend) {
        const fresh = await db('appointment_reminders').where({ id: record.id }).first();
        if (!fresh || fresh.cancelled || fresh.confirmation_sent) {
          logger.info(`[appt-remind] Confirmation superseded by cancel/reschedule for ${scheduledServiceId}`);
          return false;
        }
        // Held by a grouped unit move (move_hold_until, codex #3609 r29):
        // skip WITHOUT marking; the sweep re-delivers after the hold.
        if (fresh.move_hold_until && new Date(fresh.move_hold_until).getTime() > Date.now()) {
          logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} held — grouped move in progress`);
          return false;
        }
        // A silent move that KEPT the confirmation pending (keepPendingConfirmation
        // — a grouped sibling moved by moveVisitAsUnit) changed appointment_time
        // underneath this in-flight send; the time this sender formatted is
        // stale. Skip WITHOUT marking: the stranded-confirmation sweep re-reads
        // the row and sends the new time (codex #3609 r8).
        const freshAt = fresh.appointment_time ? new Date(fresh.appointment_time).getTime() : null;
        if (freshAt != null && freshAt !== apptTime.getTime()) {
          logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} deferred — appointment time changed under the send; the sweep resends with the new time`);
          return false;
        }
      }

      // GATE_DAY_ONLY_PROMISE: an office-booked first visit or a system-placed recurring visit is promised only the
      // DAY (the 24-hour text gives the window). Decided once here, so the held email leg, the text and the email
      // that follows it all tell the same story. Gate off: false, nothing read.
      const confirmationDay = { dayOnly: await confirmationDayOnly(record, { scheduledServiceId, apptTime, prefs }) };

      // Outside the send window: return WITHOUT marking confirmation_sent —
      // the stranded-confirmation sweep (every 15 min) re-calls this
      // function and the text goes out when the window opens at 8:00 AM.
      // Attempting the send instead would burn the confirmation: the
      // canonical-path block collapses to false here, the email fallback
      // fires at night, and the unconditional mark below ends all retries.
      // customerInitiated (an online self-booking confirming in the same
      // request, owner rulings 2026-08-29 and 2026-11-02): the customer chose
      // the moment, so the account holder's text goes now. The sweep's later
      // re-calls never pass it and stay inside the window.
      if (!customerInitiated && await confirmationHeldForMorning(customerId, confirmationChannel, prefs)) {
        // 'both': the customer's requested EMAIL is not subject to the SMS
        // window — send it NOW and defer only the SMS leg via the unmarked
        // row. Idempotent per occurrence, so the sweep's replay (which
        // re-enters through deliverAppointmentNotice) can't double-send it.
        // Without this, an after-20:00 booking of an 08:00 visit delivered
        // NEITHER leg: the sweep's every-15-min replay stayed held all
        // night, and at 08:00 the past-appointment guard above closes the
        // row before the window ever admits the SMS.
        if (apptChannel(confirmationChannel) === 'both') {
          const heldEmailRes = await sendAppointmentNoticeEmail({ kind: 'confirmation', customerId, scheduledServiceId, apptTime, serviceLabel, emailIdempotencyKey: coalescedNoticeEmailKey(record, scheduledServiceId, apptTime), ...dayOnlyArg(confirmationDay.dayOnly) });
          logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} held — email leg ${heldEmailRes?.ok ? 'sent now' : `not sent (${heldEmailRes?.reason || heldEmailRes?.error || 'unknown'})`}, SMS deferred`);
        }
        logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} deferred — outside 8AM-8PM ET send window`);
        return false;
      }

      const day = formatDay(apptTime);
      const date = formatDate(apptTime);
      const time = formatTime(apptTime);

      // Self-serve reschedule deep link — one mint shared by the SMS clause
      // and the email CTA. Best-effort: a null link renders clean copy.
      const reschedule = await buildRescheduleLink(scheduledServiceId, { customerId });
      // Honor the customer's channel preference (sms | email | both). The
      // 'sms' default is unchanged: SMS first, email fallback on failure.
      // smsOutcome carries a provider-handoff QUIET_HOURS_HOLD (the pre-check
      // above passed, then the clock crossed 20:00 mid-flight) back out so
      // the hold defers instead of burning the confirmation below.
      const smsOutcome = {};
      // Filled at the call below; the render adds templateKey before the send.
      const confirmationMeta = {};
      const sent = await deliverAppointmentNotice({
        channel: confirmationChannel,
        kind: 'confirmation',
        customerId,
        scheduledServiceId,
        apptTime,
        serviceLabel,
        rescheduleUrl: reschedule.url,
        smsOutcome,
        emailIdempotencyKey: coalescedNoticeEmailKey(record, scheduledServiceId, apptTime),
        dayState: confirmationDay,
        smsAttempt: () => safeSendAppointment(customer, prefs.raw, async (contact) => {
          const firstName = firstNameFrom(contact.name) || customer.first_name || 'there';
          const ladder = {};
          const rendered = await renderConfirmationBody({
            scheduledServiceId, customerId, firstName, serviceLabel, date, time, day, rescheduleLine: reschedule.line,
            rescheduleUrl: reschedule.url, dayOnly: confirmationDay.dayOnly, ladder,
          });
          // safeSendAppointment reads this metadata after the render, so
          // the send records the row that actually rendered (v2 or base).
          if (ladder.templateKey) confirmationMeta.templateKey = ladder.templateKey;
          // The day marker rides with the day row only; a window fallback records its slot as today.
          noteDayRender(confirmationMeta, confirmationDay, ladder);
          return appendHeldEstimateAcceptLine(rendered, { record, contact, customer, scheduledServiceId });
        }, 'confirmation', 'appointment_confirmation', Object.assign(confirmationMeta, { scheduled_service_id: scheduledServiceId, rendered_slot_ms: apptTime ? apptTime.getTime() : undefined }), { sendOutcome: smsOutcome, customerInitiated }),
      });

      // Boundary hold — same treatment as the pre-check above: return
      // WITHOUT marking, so the stranded-confirmation sweep re-calls this
      // function and the text goes out when the window opens at 8:00 AM.
      if (!sent && (smsOutcome.blockedCode === 'QUIET_HOURS_HOLD' || smsOutcome.blockedCode === 'MOVE_HOLD')) {
        logger.info(`[appt-remind] Confirmation for ${scheduledServiceId} held at the send-window boundary — deferred, row left unmarked`);
        return false;
      }

      // Mark sent whether or not delivery succeeded (landline / block) so
      // reminders can proceed and we don't retry the confirmation — fenced
      // on the appointment time this send formatted (local codex audit): a
      // silent grouped-sibling move (keepPendingConfirmation) that changed
      // appointment_time between the freshness re-read and the send must
      // NOT be stamped as sent, or the corrected time is suppressed forever.
      // A miss leaves the row pending and the stranded-confirmation sweep
      // resends with the new time (one extra, correct text beats none).
      //
      // A delivered confirmation for a visit that is already tomorrow (or
      // today) IS the day-before notice: left armed, the 24h "is tomorrow"
      // reminder goes out on the next 15-minute tick as a second text
      // (2026-10-26: confirmation 12:53 PM, reminder 1:00 PM). Close it in
      // this same fenced write so the cron never selects it. Delivered sends
      // only — a failed confirmation keeps the 24h reminder as the notice.
      // A day-only confirmation gave no window, so it never stands in for the 24-hour text: that one still owes the
      // window the customer was promised (GATE_DAY_ONLY_PROMISE).
      const coversDayBefore = confirmationCoversDayBefore({ sent, dayOnly: confirmationDay.dayOnly, apptTime });
      const marked = await db('appointment_reminders')
        .where({ id: record.id, appointment_time: apptTime })
        .update({ confirmation_sent: true, confirmation_sent_at: new Date(), confirmation_estimate_id: null,
          ...(coversDayBefore ? { reminder_24h_sent: true, reminder_24h_sent_at: new Date() } : {}),
          ...coalescedNoticeCover(record, apptTime, sent) });
      if (Number(marked) === 0) {
        logger.warn(`[appt-remind] Confirmation for ${scheduledServiceId} went out for a time that changed under the send — row left pending so the sweep resends the new time`);
      }
      if (sent) {
        logger.info(`[appt-remind] Confirmation sent for customer ${customerId} for ${serviceLabel}`);
      }
      return sent;
    }
    return false;
  } catch (err) {
    logger.error(`[appt-remind] Confirmation SMS failed: ${err.message}`);
    // Still mark confirmation_sent so reminders can proceed — same
    // appointment-time fence as the success path.
    await db('appointment_reminders')
      .where({ id: record.id, appointment_time: apptTime })
      .update({ confirmation_sent: true, confirmation_sent_at: new Date() });
    return false;
  }
}

// A reminder-registration failure used to be logger.error-only, so the
// customer silently got NO confirmation and NO 72h/24h reminder texts.
// Surface it on the admin notification feed, deduped per visit so replays
// (regenerate-brief, sweeps) don't stack cards. Best-effort by contract:
// an alert failure must never throw back into the registration path.
async function alertRegistrationFailure({ scheduledServiceId, customerId, source, errorMessage }) {
  try {
    const NotificationService = require('./notification-service');
    const dedupeKey = `reminder-registration-failed:${scheduledServiceId || customerId || 'unknown'}`;
    const existing = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
      .where('created_at', '>=', db.raw("now() - interval '72 hours'"))
      .first('id');
    if (existing) return;
    await NotificationService.notifyAdmin(
      'alert',
      'Appointment reminders not registered',
      `Reminder registration failed for visit ${scheduledServiceId || '(unknown)'}${source ? ` (${source})` : ''} — the customer will get no confirmation or 72h/24h reminder texts unless the visit is re-saved.${errorMessage ? ` Error: ${errorMessage}` : ''}`,
      {
        link: '/admin/dispatch',
        metadata: {
          dedupeKey,
          scheduled_service_id: scheduledServiceId || null,
          customer_id: customerId || null,
          source: source || null,
        },
      },
    );
  } catch (err) {
    logger.warn(`[appt-remind] registration-failure alert failed: ${err.message}`);
  }
}

// ══════════════════════════════════════════════════════════════
// MAIN SERVICE
// ══════════════════════════════════════════════════════════════
// Takes (or verifies) the durable cancellation-notice claim for handleCancellation. Returns { noticeToken, claimed }.
async function claimCancellationNotice({ record, options, claimToken, sendNotification, approvedSend, claimStates }) {
  let noticeToken;
  let claimed;
  if (claimToken) {
    noticeToken = claimToken;
    claimed = await db('appointment_reminders')
      .where({ id: record.id }).whereIn('cancellation_notice_state', claimStates)
      .where('cancellation_notice_at', claimToken)
      .update({ updated_at: new Date() });
  } else if (!sendNotification) {
    // Suppression claims terminally IN ONE atomic update (codex r5),
    // with the same singleton-only adoption guards as the notify path
    // (codex r19): a shared series token is the series/sweep's — a
    // single-visit suppress must not swallow the whole group's notice.
    noticeToken = require('./job-status').nextClaimTs();
    const suppress = (conn) => conn('appointment_reminders')
      .where({ id: record.id })
      // Still-cancelled guard (codex r25): a restoration after the
      // guarded close must not be stamped suppressed.
      .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
      .where(function claimable() {
        this.whereNull('cancellation_notice_at')
          .orWhere(function singletonPending() {
            // pending_notify is ROUTE-owned — the route's own awaited
            // call adopts it immediately (the 90s in-flight guard only
            // protects hook-owned 'pending' workers, which always hold
            // a claimToken; codex r21). Singleton-only in both cases.
            this.where(function ownable() {
              this.where('cancellation_notice_state', 'pending_notify')
                .orWhere(function agedPending() {
                  this.where('cancellation_notice_state', 'pending')
                    .where('cancellation_notice_at', '<', db.raw("now() - interval '90 seconds'"));
                });
            })
              .whereRaw('NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN (\'pending\', \'pending_notify\'))');
          });
      })
      .update({ cancellation_notice_at: noticeToken, cancellation_notice_state: 'suppressed', updated_at: noticeToken });
    // The Intelligence Bar request's no-text cancel runs under the bundle fence too: the proof (this request still owns its bundle,
    // the visit is still the approved cancel) and the reminder close + suppression share ONE transaction, so a delayed request
    // can never suppress the marker of a newer cancellation (restore, then cancel again). A refusal rethrows (nothing written).
    claimed = options.cancelGeneration
      ? await db.transaction(async (trx) => {
        await require('./cancel-generation-fence').assertCancelGeneration(trx, options.cancelGeneration);
        await trx('appointment_reminders').where({ id: record.id }).update({ cancelled: true, updated_at: new Date() });
        return suppress(trx);
      })
      : await suppress(db);
  } else if (options.cancelGeneration) {
    // The recovery sweep's approved text: claimed under the visit's cancel generation (see the helper).
    return claimApprovedNoticeForGeneration(record, options.cancelGeneration);
  } else {
    noticeToken = require('./job-status').nextClaimTs();
    // Tokenless claims (routes) take NULL rows AND adopt any 'pending'
    // row — the shared writer now persists a pending claim in the
    // cancel transaction for caller-owned paths too (codex r7), and
    // the route's awaited call is its settler. Fences (ownership
    // recheck at the handoff + token-conditional finalize + the
    // accepted-audit pre-send check) keep a stolen lease from
    // double-texting.
    claimed = await db('appointment_reminders')
      .where({ id: record.id })
      .where(function claimable() {
        this.whereNull('cancellation_notice_at')
          .orWhere(function freshSingleton() {
            // Adopt fresh pending claims only when NOT group-shared —
            // a same-token sibling means an in-progress series owns
            // this obligation (r14); stale groups belong to the sweep.
            // >=90s old only (r20): an ACTIVE hook worker settles in
            // seconds — don't steal a lease mid-flight.
            // pending_notify is ROUTE-owned — the route's own awaited
            // call adopts it immediately (the 90s in-flight guard only
            // protects hook-owned 'pending' workers, which always hold
            // a claimToken; codex r21). Singleton-only in both cases.
            this.where(function ownable() {
              this.where('cancellation_notice_state', 'pending_notify')
                .orWhere(function agedPending() {
                  this.where('cancellation_notice_state', 'pending')
                    .where('cancellation_notice_at', '<', db.raw("now() - interval '90 seconds'"));
                });
            })
              .whereRaw('NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN (\'pending\', \'pending_notify\'))');
          })
          .orWhere(function approvedMarker() {
            // The card-approved send adopts the 'pending_approved' marker the cancel transaction minted for it
            // (only that send: no sweep lists this state).
            if (approvedSend) this.where('cancellation_notice_state', 'pending_approved');
            else this.whereRaw('false');
            // ...and only while no sibling reminder row of the visit was touched (sent or suppressed by an earlier send).
            if (approvedSend) this.whereRaw("NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.scheduled_service_id = appointment_reminders.scheduled_service_id AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IS NOT NULL AND sib.cancellation_notice_state <> 'pending_approved')");
          })
          .orWhere(function staleLease() {
            // Stale SINGLETON leases only (codex r18): a stale shared
            // (series) group is the sweep's — it recovers with the
            // combined copy, not a per-visit text.
            this.whereIn('cancellation_notice_state', claimStates)
              .where('cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"))
              .whereRaw('NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN (\'pending\', \'pending_notify\'))');
          });
      })
      .update({
        cancellation_notice_at: noticeToken,
        // An approved send keeps its marker state until it finalizes: 'pending' would hand a crashed send to the sweep.
        cancellation_notice_state: approvedSend
          ? 'pending_approved'
          : db.raw("CASE WHEN cancellation_notice_state = 'pending_notify' THEN 'pending_notify' ELSE 'pending' END"),
        updated_at: noticeToken,
      });
  }
  return { noticeToken, claimed };
}

// The Intelligence Bar cancel recovery sweep (services/ib-cancel-effect-bundles.js) sends a dead request's approved text
// with `cancelGeneration` (a cancel-generation fence: { visitId, restorations, hits }). Its claim is its own small
// transaction: it takes FOR SHARE NOWAIT on the VISIT row first and proves the visit is still cancelled with the pinned
// restoration count (services/cancel-generation-fence.js), and only then claims the reminder's untouched approved marker,
// (the reminder's own close included) all before the transaction ends. While the share lock is held no restore can change the visit's status, so no new
// cancellation (which needs a restore first) can replace this reminder's marker between the proof and the claim; a restore
// or re-cancel already in flight holds the visit lock and makes the claim fail at once (visit_busy). A single UPDATE with
// generation subqueries was NOT enough: PostgreSQL re-checks only the updated tuple after a lock wait, so a replaced marker
// passed an older statement snapshot. No times are compared. Every later step (pre-dispatch stamp, finalize) is fenced by
// the token this claim mints. Returns { noticeToken, claimed } like claimCancellationNotice; a refused fence rethrows.
async function claimApprovedNoticeForGeneration(record, cancelGeneration) {
  const { assertCancelGeneration } = require('./cancel-generation-fence');
  const noticeToken = require('./job-status').nextClaimTs();
  const claimed = await db.transaction(async (trx) => {
    await assertCancelGeneration(trx, cancelGeneration);
    // The reminder close handleCancellation skips for a fenced send: under the same share lock, so it can never land on a
    // restored visit's reminder.
    await trx('appointment_reminders').where({ id: record.id }).update({ cancelled: true, updated_at: new Date() });
    // Adopt only while NO reminder row of the visit was touched (a sibling the live send already sent or suppressed means the
    // approved text is not untouched): the rows are locked together so the check and the claim cannot be split.
    const rows = await trx('appointment_reminders').where({ scheduled_service_id: record.scheduled_service_id }).orderBy('id').forUpdate().select('id', 'cancellation_notice_state');
    if ((rows || []).some((row) => row.cancellation_notice_state && row.cancellation_notice_state !== 'pending_approved')) return 0;
    const won = await trx('appointment_reminders')
      .where({ id: record.id, cancellation_notice_state: 'pending_approved' })
      .update({ cancellation_notice_at: noticeToken, cancellation_notice_state: 'pending_approved', updated_at: noticeToken });
    // The claim token is written on the bundle in the SAME transaction (before any stamp or handoff), so a report built after
    // the visit was restored and cancelled again can still find THIS cancellation's text evidence by its token, and never mistake
    // the newer cancellation's marker for it. It lives in approved_money (never rewritten after insert; the follow-through
    // reads only invoices and creditReversalOfferIds from it).
    if (won && cancelGeneration.bundleId) {
      await trx('ib_cancel_effect_bundles').where({ id: cancelGeneration.bundleId }).update({
        approved_money: trx.raw(
          "jsonb_set(COALESCE(approved_money, '{}'::jsonb), '{notice_claim_tokens}', COALESCE(approved_money->'notice_claim_tokens', '[]'::jsonb) || to_jsonb(?::text), true)",
          [new Date(noticeToken).toISOString()],
        ),
        updated_at: new Date(),
      });
    }
    return won;
  });
  return { noticeToken, claimed };
}

// A sendNotification:false cancel that already owns a claim finalizes it as terminal 'suppressed'.
async function settleSuppressedCancellationNotice({ record, claimToken, claimed, claimStates, noticeToken }) {
  if (claimToken && claimed) {
    // Fenced: only the claim owner may finalize as suppressed —
    // and only while the visit is STILL cancelled (codex r39): a
    // restoration whose marker clear was swallowed must not receive
    // a terminal marker that blocks its next real cancellation.
    await db('appointment_reminders')
      .where({ id: record.id }).whereIn('cancellation_notice_state', claimStates)
      .where('cancellation_notice_at', noticeToken)
      .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
      .update({ cancellation_notice_state: 'suppressed', updated_at: new Date() });
  }
}

// Scoped to the CURRENT cancellation cycle (codex r9): a visit restored to live and cancelled again must not
// reconcile against the first cancellation's SMS - only audits at/after the latest cancelled transition count.
// `claimToken` (the card-approved send only): the audit rows of THIS approved send carry its claim token in their metadata
// (cancellation_notice_token, written by sendCancellationNotice), so delivery evidence is matched by equality with the
// reminder's own claim token instead of a time window. job_status_history.transitioned_at is a transaction START time, so after
// restore + re-cancel a long second cancel transaction can carry an earlier timestamp than the first cycle's accepted text; a
// claim token is taken in the fenced claim transaction of one generation and appears only on rows that send wrote.
const acceptedCancellationAuditQuery = (scheduledServiceId, claimToken = null) => {
  const query = db('messaging_audit_log')
    .where({ appointment_id: String(scheduledServiceId), purpose: 'appointment_cancellation' })
    .whereNotNull('sent_at')
    .whereRaw("(provider_message_id ~ '^(SM|MM)' OR channel IN ('email', 'push'))");
  if (claimToken) return query.whereRaw("metadata->>'cancellation_notice_token' = ?", [new Date(claimToken).toISOString()]);
  return query.whereRaw(
    "sent_at >= (SELECT COALESCE(MAX(h.transitioned_at), '-infinity') FROM job_status_history h WHERE h.job_id = ? AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled')",
    [scheduledServiceId],
  );
};
const cancellationAuditAccepted = async (scheduledServiceId, claimToken = null) => Boolean(await acceptedCancellationAuditQuery(scheduledServiceId, claimToken).first('id'));

// The destinations (sha256 of the normalized address, the audit's to_hash) the provider accepted this cycle's cancellation
// text for. An email fallback to the same person is a DIFFERENT destination, so a count of these proves nothing about WHO was
// reached; approvedRecipientsReached matches them to the approved recipients by phone.
async function cancellationAcceptedDestinations(scheduledServiceId, claimToken = null) {
  const rows = await acceptedCancellationAuditQuery(scheduledServiceId, claimToken).select('to_hash');
  return new Set((rows || []).map((row) => row.to_hash));
}

// True only when EVERY approved recipient (by recipient_key) resolves to a contact on the visit's customer and has an
// accepted audit row for that contact's own phone. A recipient who is gone from the contacts, one reached only through an
// email fallback, or unreadable preferences are all unproven (false): the caller then reports partial and sends nothing.
async function approvedRecipientsReached(record, scheduledServiceId, destinations, recipientKeys) {
  const { customer } = await getCustomerAndTech(record.customer_id, scheduledServiceId);
  if (!customer) return false;
  const prefs = await visitPrefsRow(record.customer_id, scheduledServiceId);
  if (prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true) return false;
  const { normalizeRecipient } = require('./messaging/send-customer-message');
  const contacts = getAppointmentContacts(customer, prefs || {});
  return recipientKeys.every((key) => {
    const contact = contacts.find((c) => noticeRecipientKey(c.phone) === key);
    const to = contact && normalizeRecipient(contact.phone);
    return Boolean(to) && destinations.has(require('crypto').createHash('sha256').update(String(to)).digest('hex'));
  });
}

// Read-only: where the card-approved cancellation text of a visit stands, for the Intelligence Bar cancel recovery sweep
// (services/ib-cancel-effect-bundles.js). That sweep may call handleCancellation with the approved text ONLY for 'ready'.
// 'ready' = the cancel transaction's approved marker is still untouched, so no send reached the provider handoff (the
// pre-dispatch 'sent' stamp comes before the handoff). 'delivered' = marker 'sent' and every approved recipient
// (`recipientKeys`) has a provider-accepted audit row for their own phone. 'partial' = accepted for some destinations but
// not provably for every approved recipient: the rest may not have been texted, and nothing is sent again. 'uncertain' =
// marker 'sent' with NO audit evidence: the handoff may have happened, so it is never sent again. 'suppressed' = terminal
// (the approved send failed or was blocked, or the card chose no text). 'no_reminder' = no reminder row. 'other' = any
// other marker, which the approved send does not own. Lives with the approved-send helpers
// (cancel-notice-approved-marker.test.js keeps that marker out of every sweep); it claims and sends nothing.
async function approvedNoticeStatus(scheduledServiceId, { recipientKeys = null, claimTokens = null } = {}) {
  if (Array.isArray(claimTokens)) return boundNoticeStatus(scheduledServiceId, claimTokens, recipientKeys);
  // A visit can carry several reminder rows (uniqueness is not guaranteed) and the cancel mints the marker on each: the status
  // is read across EVERY row. A live send can claim and send one row and die before reporting while a sibling stays untouched;
  // any touched row decides, so an untouched sibling can never read as "ready" and be sent a second time.
  const all = await db('appointment_reminders')
    .where({ scheduled_service_id: scheduledServiceId })
    .orderBy('id')
    .select('id', 'customer_id', 'cancellation_notice_state', 'cancellation_notice_at');
  if (!all || !all.length) return 'no_reminder';
  const marked = all.filter((row) => row.cancellation_notice_state);
  if (!marked.length) return 'other';
  if (marked.every((row) => row.cancellation_notice_state === 'pending_approved')) return 'ready';
  const sentRows = marked.filter((row) => row.cancellation_notice_state === 'sent');
  if (sentRows.length) return sentRowsStatus(scheduledServiceId, sentRows, recipientKeys);
  return marked.some((row) => row.cancellation_notice_state === 'suppressed') ? 'suppressed' : 'other';
}

// Evidence for ONE cancellation: judged only on the claim tokens that cancellation's sends stored (the bundle's), never on the
// reminder's current marker, which after a restore and a new cancel belongs to the NEWER cancellation. 'delivered' / 'partial' =
// accepted audit rows carry one of those tokens (per approved recipient); 'uncertain' = a token was stored but no accepted audit
// row carries it (the send may have been handed to the provider, or parked, or never started: unconfirmed); 'unbound' = no token
// was ever stored for this cancellation, so nothing can be attributed to it. It never answers 'ready'.
async function boundNoticeStatus(scheduledServiceId, claimTokens, recipientKeys) {
  if (!claimTokens.length) return 'unbound';
  const destinations = new Set();
  for (const token of claimTokens) {
    for (const to of await cancellationAcceptedDestinations(scheduledServiceId, token)) destinations.add(to);
  }
  if (destinations.size === 0) return 'uncertain';
  if (!recipientKeys || !recipientKeys.length) return 'delivered';
  const record = await db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId }).orderBy('id').first('id', 'customer_id');
  if (!record) return 'partial';
  return (await approvedRecipientsReached(record, scheduledServiceId, destinations, recipientKeys)) ? 'delivered' : 'partial';
}

// 'sent' on at least one row: delivery is judged on the audit rows of EVERY sent row's own claim token (never a time window).
async function sentRowsStatus(scheduledServiceId, sentRows, recipientKeys) {
  const destinations = new Set();
  for (const row of sentRows) {
    if (!row.cancellation_notice_at) continue;
    for (const to of await cancellationAcceptedDestinations(scheduledServiceId, row.cancellation_notice_at)) destinations.add(to);
  }
  if (destinations.size === 0) return 'uncertain';
  if (!recipientKeys || !recipientKeys.length) return 'delivered';
  return (await approvedRecipientsReached(sentRows[0], scheduledServiceId, destinations, recipientKeys)) ? 'delivered' : 'partial';
}

// handleCancellation could not take the claim: say, from the claim state, whether the customer already has the text.
async function reportUnclaimedCancellationNotice({ record, scheduledServiceId, acceptedCancellationAudit, reportOutcome }) {
    // A terminal 'sent' marker means the customer HAS the text — a
    // lost-response retry must report success, not a phantom failure
    // (codex r29).
    const current = await db('appointment_reminders')
      .where({ id: record.id })
      .first('cancellation_notice_state');
    // 'sent' alone is not delivery proof (codex r35): it is also the
    // in-flight pre-dispatch fence, which a retryable provider failure
    // later reverts. Report success only on real audit evidence; an
    // evidence-less 'sent' is "being handled", not "delivered".
    if (current?.cancellation_notice_state === 'sent' && await acceptedCancellationAudit()) {
      logger.info(`[appt-remind] Cancellation notice already SENT for ${scheduledServiceId} — reconciled as success`);
      reportOutcome(true, null);
    } else if (current?.cancellation_notice_state === 'sent') {
      logger.info(`[appt-remind] Cancellation notice for ${scheduledServiceId} is claimed and in flight — not re-sending`);
      reportOutcome(false, 'A cancellation notice is already being handled for this visit');
    } else {
      logger.info(`[appt-remind] Cancellation notice already handled for ${scheduledServiceId} — not re-sending`);
      reportOutcome(false, 'A cancellation notice was already handled for this visit');
    }
}

// Accepted-before-dispatch guard (codex r7): a prior worker can persist provider acceptance and die before
// finalizing, so a reclaimed/adopted lease must recognize that and finalize instead of re-texting the customer.
  async function cancellationGroupAccepted(record, priorClaimToken) {
    if (!priorClaimToken) return false;
    return Boolean(await db('messaging_audit_log as ml')
      .join('appointment_reminders as rep', db.raw('rep.scheduled_service_id::text = ml.appointment_id'))
      .where('rep.customer_id', record.customer_id)
      .where('rep.cancellation_notice_at', priorClaimToken)
      .where('ml.purpose', 'appointment_cancellation')
      .whereNotNull('ml.sent_at')
      .whereRaw("ml.provider_message_id ~ '^(SM|MM)'")
      // Current cycle only (codex r13): bound by the representative's
      // latest real cancelled transition.
      .whereRaw(
        "ml.sent_at >= (SELECT COALESCE(MAX(h.transitioned_at), '-infinity') FROM job_status_history h WHERE h.job_id = rep.scheduled_service_id AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled')",
      )
      .first('ml.id'));
}

// Claim finalization (codex r2 P2 + r3 P2): the claim survives only a successful send or deliberate suppression.
// On a failed attempt the claim is released for retry, UNLESS a recipient was already accepted by the provider
// (then it finalizes as 'sent' so a retry cannot double-text them). An approved send is never left for the sweep.
function makeCancellationFinalizer({ record, scheduledServiceId, options, noticeToken, claimToken, claimStates, claimStatesWithSent, preStampState, acceptedCancellationAudit }) {
  return async (sentOk, { retryable = false, uncertain = false } = {}) => {
    // The recovery sweep's pre-dispatch proof found the visit only busy (before any stamp or handoff): leave the approved
    // marker (and this claim) exactly as it is, so the next pass sends the text; it is not a failed send.
    if (!sentOk && !uncertain && options.cancelGeneration && options.cancelGeneration.retryable === true) return false;
    try {
      let accepted = Boolean(sentOk);
      // Dispatch-uncertain (r16): the provider may have accepted but
      // the audit never persisted — silence beats a double-text, so
      // finalize as sent.
      if (!accepted && uncertain) accepted = true;
      if (!accepted) {
        accepted = await acceptedCancellationAudit();
      }
      // Fenced by the claim token (codex r4): if the lease was
      // reclaimed while we worked (stale-claim sweep), our finalize
      // matches 0 rows and the current owner's state stands — the
      // evidence check above keeps the reclaimer from double-texting.
      //
      // Failure disposition (codex r5): a RETRYABLE failure (thrown
      // render/provider/transport error) keeps the 'pending' lease so
      // the 15-minute sweep re-attempts — hook-owned entry points do
      // not reliably re-trigger, so releasing would restore the
      // silent-cancellation loss. A deterministic non-delivery
      // (blocked / opted out / no eligible recipient) releases the
      // claim: re-attempting cannot change the outcome, and a route
      // retry stays possible.
      // An approved send (the Intelligence Bar cancel card) is never left for the sweep: a retry would render the
      // live template and resolve today's recipients, not the text and people the card approved. A failed
      // approved send finalizes as terminal 'suppressed' (below) and reports not-sent, so the operator sends it by hand.
      if (!accepted && retryable && !options.approvedNotice) {
        // Revert OUR pre-dispatch 'sent' stamp to pending first
        // (codex r22) — retaining must retain a RETRYABLE state.
        await db('appointment_reminders')
          .where({ id: record.id, cancellation_notice_state: 'sent' })
          .where('cancellation_notice_at', noticeToken)
          .update({ cancellation_notice_state: preStampState === 'pending_notify' ? 'pending_notify' : 'pending', updated_at: new Date() });
        // Keep the pending lease ONLY when something will settle it.
        // With the gate ON the 15-minute sweep re-attempts; parking a
        // ROUTE claim with the gate off would strand it and block an
        // immediate route retry for the lease duration (codex r7).
        // But a caller-supplied claimToken means the SWEEP or hook
        // already owns this obligation (existing-claim settlement runs
        // UNGATED while late-claim creation is gated) — releasing it
        // with the gate off would drop the owed notice forever, so
        // sweep-owned retryable claims are retained regardless of the
        // gate (codex r32).
        const { isEnabled } = require('../config/feature-gates');
        // A retryable lease is retained ONLY when a worker is actually
        // scheduled to settle it (codex r42): with cronJobs disabled
        // the sweep never runs, so retention would strand the claim
        // indefinitely. Released NULL markers are recovered by the
        // late-claim fallback once cron returns (72h window).
        if (isEnabled('cronJobs') && (claimToken || isEnabled('cancelNoticeHook'))) return false;
        // Explicit RELEASE — falling through would hit the terminal
        // 'suppressed' write reserved for deterministic non-delivery.
        // Only plain 'pending' releases (codex r43): the late-claim
        // sweep recreates released rows as evidence-gated 'pending',
        // which would silently drop an operator-requested notify for
        // a visit with no prior reminder. 'pending_notify' keeps its
        // lease — a route retry adopts it after 15 minutes, and the
        // sweep settles it (intent intact) once cron returns.
        await db('appointment_reminders')
          .where({ id: record.id })
          .where('cancellation_notice_state', 'pending')
          .where('cancellation_notice_at', noticeToken)
          .update({ cancellation_notice_at: null, cancellation_notice_state: null, updated_at: new Date() });
        return false;
      }
      await db('appointment_reminders')
        .where({ id: record.id })
        // Includes the pre-dispatch 'sent' stamp under OUR token so a
        // definite provider failure reverts it (codex r21).
        .whereIn('cancellation_notice_state', claimStatesWithSent)
        .where('cancellation_notice_at', noticeToken)
        // Still-cancelled (codex r40): a restoration committing after
        // the handoff stamp (with its marker clear swallowed) must
        // not receive a REASSERTED terminal marker — leave the stale
        // stamp for the restoration repair to clear.
        .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
        .update(accepted
          ? { cancellation_notice_state: 'sent', updated_at: new Date() }
          // Deterministic non-delivery is TERMINAL (codex r39): a
          // released (null) marker is indistinguishable from a lost
          // claim, so the late-claim fallback would re-mint and
          // re-attempt the blocked send every 15 minutes for 72h —
          // and could text a stale notice if the block lifts.
          : { cancellation_notice_state: 'suppressed', updated_at: new Date() });
      return accepted;
    } catch (finalizeErr) {
      logger.warn(`[appt-remind] notice-claim finalize failed for ${scheduledServiceId}: ${finalizeErr.message}`);
      return Boolean(sentOk);
    }
  };
}

// Lease-ownership recheck AT the provider handoff (codex r6): customer lookup, prefs, rendering, and the line lookup all
// run between the claim check and dispatch - a worker paused past the 15-minute lease must not send after a sweep reclaim.
function makeCancellationPreDispatchCheck({ record, scheduledServiceId, claimStatesWithSent, noticeToken, sendOutcome, cancelGeneration = null }) {
  return async () => {
    const own = await db('appointment_reminders')
      .where({ id: record.id })
      // Includes our own pre-dispatch 'sent' stamp so contact
      // fanout continues (codex r23).
      .whereIn('cancellation_notice_state', claimStatesWithSent)
      .where('cancellation_notice_at', noticeToken)
      .first('id');
    if (!own) return { ok: false, code: 'notice_claim_lost', reason: 'cancellation-notice lease was reclaimed' };
    // A restore during the post-commit gap means this notice is
    // stale — the visit is live again (codex r10).
    const svc = await db('scheduled_services')
      .where({ id: scheduledServiceId })
      .first('status');
    if (String(svc?.status) !== 'cancelled') {
      return { ok: false, code: 'appointment_restored', reason: `appointment is now ${svc?.status || 'missing'}` };
    }
    // Durable pre-dispatch stamp (codex r21): a process exit
    // between provider acceptance and audit persistence must
    // read as SENT, never retry. A definite failure reverts via
    // the token-fenced finalize below; a pre-acceptance crash
    // sacrifices the notice rather than risking a double text.
    // Accepts our own prior stamp (multi-contact fanout) and
    // MUST win rows — zero rows means a restoration cleared the
    // claim mid-flight (codex r22).
    const stampOnce = (conn) => conn('appointment_reminders')
      .where({ id: record.id })
      .whereIn('cancellation_notice_state', claimStatesWithSent)
      .where('cancellation_notice_at', noticeToken)
      // Still-cancelled guard IN the stamp itself (codex r33):
      // a restoration whose marker-clear failed (job-status
      // catches that and commits the live status anyway) can
      // land between the status read above and this update —
      // the token alone would still match. Zero rows = abort.
      .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
      .update({ cancellation_notice_state: 'sent', updated_at: new Date() });
    let stamped;
    if (cancelGeneration) {
      // The recovery sweep's approved text: the proof (this runner still owns its bundle AND the visit is still the approved
      // cancel) and the stamp that precedes the provider handoff share ONE transaction, so a stale runner or a restored visit
      // is stopped before anything is marked sent. (The handoff itself cannot be un-sent or held under a lock.)
      try {
        stamped = await db.transaction(async (trx) => {
          await require('./cancel-generation-fence').assertCancelGeneration(trx, cancelGeneration);
          return stampOnce(trx);
        });
      } catch (err) {
        if (err && err.code === 'CANCEL_FENCE') {
          // Nothing was stamped or handed off: the finalizer leaves the approved marker untouched. A BUSY visit or bundle is
          // retried by the sweep; a lost lease belongs to the new owner, whose claim must find the marker as it was.
          if (['visit_busy', 'bundle_busy', 'lease_lost'].includes(err.fenceReason)) cancelGeneration.retryable = true;
          return { ok: false, code: 'appointment_restored', reason: err.message };
        }
        throw err;
      }
    } else {
      stamped = await stampOnce(db);
    }
    if (!stamped) {
      return { ok: false, code: 'notice_claim_lost', reason: 'claim cleared before dispatch (restoration?)' };
    }
    sendOutcome.dispatchStarted = true;
    return { ok: true };
  };
}


// Who a successful cancellation fan-out did NOT reach, in role words (never phone numbers): contacts that failed without
// a throw, and approved recipients that were never iterated because they left the appointment contacts after the preview.
function cancellationDeliveryGaps(sendOutcome, approvedNotice, attemptedKeys) {
  const failed = [...new Set(sendOutcome.failedRecipients || [])];
  const vanished = approvedNotice ? [...approvedNotice.keys()].filter((key) => !attemptedKeys.has(key)).length : 0;
  return [
    ...(failed.length ? [`not to the ${failed.join(' and the ')} (blocked, opted out or failed)`] : []),
    ...(vanished ? [`not to ${vanished} approved recipient(s) no longer on the appointment contacts`] : []),
  ];
}

// The approved send matches its audit rows by the reminder's current claim token (see acceptedCancellationAuditQuery); every
// other cancel keeps the cycle window.
function makeAcceptedCancellationAudit({ approvedSend, record, scheduledServiceId }) {
  if (!approvedSend) return () => cancellationAuditAccepted(scheduledServiceId);
  return async () => {
    const current = await db('appointment_reminders').where({ id: record.id }).first('cancellation_notice_at');
    return current?.cancellation_notice_at ? cancellationAuditAccepted(scheduledServiceId, current.cancellation_notice_at) : false;
  };
}

// A prior attempt already got the text accepted: its audit row, or (not for the approved send, which is one visit) the series group's.
async function alreadyAcceptedByPriorAttempt({ approvedSend, acceptedCancellationAudit, record, priorClaimToken }) {
  if (await acceptedCancellationAudit()) return true;
  return !approvedSend && cancellationGroupAccepted(record, priorClaimToken);
}

// The window-held rollback, as the fence's own transaction: the proof (this runner still owns its bundle, the visit is still the
// approved cancel; bundle row then visit row, share + NOWAIT, same order as everywhere) and the revert of the stamp share ONE
// transaction, and the revert must hit exactly the row stamped under THIS claim's token. A worker that paused past its lease
// (another worker claimed and finished the bundle from the stamped state) is refused with lease_lost and rolls back nothing,
// so it can never restore an approved marker behind a terminal bundle. A merely busy fence is retried briefly; a changed
// cancel keeps the finalizer's terminal handling. Returns true only when the marker was restored by this claim.
async function revertWindowHeldStamp({ record, noticeToken, cancelGeneration }) {
  const { assertCancelGeneration } = require('./cancel-generation-fence');
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await db.transaction(async (trx) => {
        await assertCancelGeneration(trx, cancelGeneration);
        const reverted = await trx('appointment_reminders')
          .where({ id: record.id })
          // 'sent' = the pre-dispatch stamp was made; 'pending_approved' = the window closed before the stamp (the claim keeps the
          // marker state), so the claim is simply still untouched. Either way the row under THIS claim's token is parked.
          .whereIn('cancellation_notice_state', ['sent', 'pending_approved'])
          .where('cancellation_notice_at', noticeToken)
          .update({ cancellation_notice_state: 'pending_approved', updated_at: new Date() });
        return reverted === 1;
      });
    } catch (err) {
      if (!err || err.code !== 'CANCEL_FENCE') throw err;
      const busy = ['visit_busy', 'bundle_busy'].includes(err.fenceReason);
      if (busy && attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 150));
        continue;
      }
      // Nothing was reverted: the finalizer leaves the marker as it is for a lost lease or a still-busy fence (the owner of the
      // bundle decides), and the fence hit tells the sweep to stop or retry.
      if (busy || err.fenceReason === 'lease_lost') cancelGeneration.retryable = true;
      return false;
    }
  }
  return false;
}

// The recovery sweep's approved send found the send window closed BEFORE any recipient was reached (the first handoff check
// crossed 8 PM ET): nothing was sent, so the claim is not a failure. The approved marker goes back to its untouched state
// (a stamp made just before the hold is reverted, an unstamped claim is kept, both under this claim's token and inside the bundle + generation fence) and the sweep
// parks the bundle to the next window (options.cancelGeneration.windowHeld, set only when the revert happened). Any partial
// fan-out keeps its terminal handling. Returns true when parked.
async function parkWindowHeldApprovedNotice({ record, noticeToken, options, sendOutcome }) {
  if (!options.cancelGeneration || !options.approvedNotice) return false;
  if (sendOutcome.providerAccepted === true || sendOutcome.dispatchUncertain === true) return false;
  if (sendOutcome.windowHeldAny !== true) return false;
  if (!(await revertWindowHeldStamp({ record, noticeToken, cancelGeneration: options.cancelGeneration }))) return false;
  options.cancelGeneration.windowHeld = true;
  return true;
}

// Which of a visit's reminder rows the cancellation notice works on: the lowest id, so the live send and the sweep meet on one
// row. The approved send prefers the lowest-id row that carries a marker (a never-marked sibling with a lower id must not hide
// the row the cancel marked); with no marked row it falls back to the lowest id, as before.
async function pickCancellationReminderRow(scheduledServiceId, approvedSend) {
  if (approvedSend) {
    const marked = await db('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId })
      .whereNotNull('cancellation_notice_state')
      .orderBy('id')
      .first();
    if (marked) return marked;
  }
  return db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId }).orderBy('id').first();
}

// handleCancellation's send step: fans the notice out to the contacts and settles the claim.
async function sendCancellationNotice({ record, scheduledServiceId, options, noticeToken, claimStatesWithSent, finalizeClaim, reportOutcome }) {
  const sendOutcome = {};
  try {
    const { customer } = await getCustomerAndTech(record.customer_id, scheduledServiceId);
    if (!customer) {
      await finalizeClaim(false);
      reportOutcome(false, 'Customer not found');
      return;
    }
    const prefs = await visitPrefsRow(record.customer_id, scheduledServiceId);
    const cancelStamp = await cancellationNoticeStamp(scheduledServiceId, noticeToken);
    // The Intelligence Bar cancel card approves the exact text per recipient (renderCancellationBody); a
    // Dispatch cancel passes none and renders the live template.
    const approvedNotice = options.approvedNotice
      ? new Map(options.approvedNotice.map((entry) => [entry.recipient_key, entry.body]))
      : null;
    // Which recipients the fan-out actually reached for: a carded contact removed from the appointment contacts since the
    // last preview check is simply never iterated, and must not read as a full success.
    const attemptedKeys = new Set();
    const noticeSent = await safeSendAppointment(customer, prefs || {}, async (contact) => {
      attemptedKeys.add(noticeRecipientKey(contact.phone));
      return renderCancellationBody({ customer, contact, record, scheduledServiceId, approvedNotice });
    }, 'appointment_cancelled', 'appointment_cancellation', {
      scheduled_service_id: scheduledServiceId,
      templateKey: 'appointment_cancelled',
      ...cancelStamp,
      // The approved send's claim token rides on its audit rows: the delivery evidence is matched by it (no time window).
      ...(options.approvedNotice ? { cancellation_notice_token: new Date(noticeToken).toISOString() } : {}),
    }, {
      sendOutcome,
      noDeferredQueue: Boolean(options.cancelGeneration),
      preDispatchCheck: makeCancellationPreDispatchCheck({ record, scheduledServiceId, claimStatesWithSent, noticeToken, sendOutcome, cancelGeneration: options.cancelGeneration }),
    });
    if (!noticeSent && await parkWindowHeldApprovedNotice({ record, noticeToken, options, sendOutcome })) {
      reportOutcome(false, 'held for the send window; the text will go out when it opens');
      return;
    }
    let emailed = false;
    if (noticeSent) {
      logger.info(`[appt-remind] Cancellation notice sent for customer ${record.customer_id}`);
      await finalizeClaim(true);
    } else {
      // The text reached nobody: the email version (GATE_MOVE_NOTICE_EMAIL),
      // bound to this cancellation and sent while this worker still holds
      // the claim (finalizing a retryable failure may release the token).
      // Its key holds across the sweep's retries of the text.
      emailed = await deliverMoveNoticeEmail({
        kind: 'cancelled', customerId: record.customer_id, scheduledServiceId,
        apptTime: new Date(record.appointment_time), serviceLabel: smsServiceLabelStored(record.service_type),
        cancellation: cancellationBinding(cancelStamp), sendOutcome,
      });
      // Transient provider failure keeps the pending lease for the
      // sweep; deterministic non-delivery releases (codex r6 - the
      // provider layer catches 429/5xx/timeouts, so they arrive
      // here as sent:false + retryable, never as a throw).
      await finalizeClaim(false, { retryable: sendOutcome.retryable === true });
    }
    // One recipient accepted and another failed WITHOUT throwing (provider failure, opt-out, landline block): the
    // fan-out still returns true and the claim stays 'sent' (a retry would re-text those reached), so say it was partial.
    const gaps = noticeSent ? cancellationDeliveryGaps(sendOutcome, approvedNotice, attemptedKeys) : [];
    if (gaps.length) {
      reportOutcome(true, `The text went to some recipients, but ${gaps.join(' and ')}. Do not resend to those already reached.`, { partial: true });
      return;
    }
    reportOutcome(...cancellationNoticeReport(noticeSent, emailed));
  } catch (sendErr) {
    // An earlier contact's provider acceptance is sticky (codex r34):
    // finalize sent - sacrificing the failed contact's copy beats
    // re-texting the accepted one when the audit insert also failed.
    const accepted = sendOutcome.providerAccepted === true || sendOutcome.dispatchUncertain === true;
    await finalizeClaim(false, {
      retryable: !accepted,
      uncertain: accepted,
    });
    // A recipient the provider ACCEPTED already has the text (a later contact failed to render, e.g. one the card did
    // not approve, which is still refused). Report that as a PARTIAL delivery, never as "not sent": an operator told
    // the text did not go out would send it again by hand and double-text the accepted recipient. Likewise a
    // dispatch-uncertain throw (the provider may have accepted, the audit never persisted) is reported UNCERTAIN, never
    // as a plain failure; the claim is already finalized 'sent', so nothing retries it either.
    const partial = sendOutcome.providerAccepted === true;
    const uncertain = sendOutcome.dispatchUncertain === true;
    if (partial || uncertain) {
      logger.error(`[appt-remind] cancellation notice for ${scheduledServiceId} is ${uncertain ? 'delivery-uncertain' : 'partial'}: ${sendErr.message}`);
      reportOutcome(
        partial && !uncertain,
        uncertain
          ? `The text may have gone out (${sendErr.message}). Check the customer's message history before sending it again.`
          : `The text went to the recipient(s) already reached, but another recipient was NOT texted (${sendErr.message}). Do not resend to those already reached.`,
        { partial, uncertain },
      );
      return;
    }
    throw sendErr;
  }
}


// Durability backstop for deferred confirmations. Admin saves insert the
// reminder row with confirmation_sent=false and fire the Twilio send off the
// request path (setImmediate). If the process restarts before that send runs,
// the row would be stranded at confirmation_sent=false — and since the main
// reminder query requires confirmation_sent=true, the customer would
// also miss the 72h/24h reminders. Heal any stranded row here before the
// reminder pass; the 2-minute age floor keeps us from racing an in-flight
// deferred task. sendConfirmation is idempotent and marks confirmation_sent
// even on landline/failure/past, so a recovered future row can also pick up
// its reminder in the same run.
async function recoverStrandedConfirmationRows(now) {
  try {
    const staleCutoff = new Date(now.getTime() - 2 * 60 * 1000);
    const stranded = await db('appointment_reminders')
      // windows_preclosed belt-and-braces: placeholders insert with the
      // confirmation already closed, but a pre-closed row must never be
      // healable into an 08:00 confirmation even if a flag write regresses.
      .where({ cancelled: false, confirmation_sent: false, windows_preclosed: false })
      .where('created_at', '<', staleCutoff)
      .whereNotExists(function () {
        this.select(1)
          .from('customers')
          .whereRaw('customers.id = appointment_reminders.customer_id')
          .whereNotNull('customers.deleted_at');
      })
      .select('scheduled_service_id');
    await require('./save-sms-preview').recoverStrandedConfirmations(
      db, stranded.map((r) => r.scheduled_service_id), now, AppointmentReminders.sendConfirmation, logger,
    );
  } catch (e) {
    logger.error(`[appt-remind] Deferred confirmation recovery sweep failed: ${e.message}`);
  }
}

// One reminder for a customer's whole day first (reminder-day.js), then the list text for what that leaves.
async function planSameDayReminders(rows, now, results) {
  const helpers = sameDayDigestHelpers();
  const dayPlans = await require('./reminder-day').planReminderDays(rows, now, helpers);
  const own = await require('./same-day-reminder-digest').applySameDayDigestPass({
    reminders: rows.filter((r) => !dayPlans.byRow.has(r.id) && !dayPlans.closed.has(r.id)), now, results, helpers,
  });
  return { dayPlans, reminders: dayPlans.due([...dayPlans.order(rows.filter((r) => dayPlans.byRow.has(r.id))), ...own]) };
}

// The page link in a 24-hour text: the day's own link when this text speaks for the customer's whole day.
const appointmentLinkFor = (r, day) => day.link || buildAppointmentLink(r.scheduled_service_id, { customerId: r.customer_id });

// The lawn sentence for a 24-hour text: this visit's, else that of the first lawn visit the text also stands for.
async function lawnLineForDay(r, day, apptTime) {
  for (const scheduledServiceId of [r.scheduled_service_id, ...day.coveredIds]) {
    const line = await require('./lawn-previsit-line').lawnPrevisitLineForVisit({ scheduledServiceId, customerId: r.customer_id, apptTime });
    if (line) return line;
  }
  return '';
}

// At the send, under the customer's lock: did the day change since it was planned? Then the row waits for the next scan.
async function dayPlanGone(day, smsOutcome) {
  if (await day.stillHolds()) return false;
  smsOutcome.blockedCode = 'REMINDER_PREFERENCES_HOLD';
  return true;
}

function sameDayDigestHelpers() {
  return {
    REMINDER_BLOCKING_STATUSES, isStreetLevelHoldVisit, isBookedAfterNoPick, holdFreshCallBookedRow,
    getReminderPrefs, resolve72hChannel, resolve24hChannelForPrefs, reminder24hWillSend, callbackNumberHoldActiveForVisit,
    resolveNoticeContacts, lastTenDigits, reminderSendWindowHold, liveReminderServiceLabel,
    formatArrivalWindow, dayOnlyForSend, getCustomerAndTech, safeSendAppointment,
    firstNameFrom, dispatchVisitOnlyLeg, handOffToOffice, buildAppointmentLink,
    heldColumn: () => require('./visit-hold').heldColumn(),
    rowIsHeld: (svc) => require('./visit-hold').rowIsHeld(svc),
    appointmentSendHeld: (sid, slotMs) => require('./visit-groups').appointmentSendHeld(sid, slotMs),
    heldCardForScheduledService: (sid) => require('./estimate-card-holds').heldCardForScheduledService(sid),
    lawnPrevisitLineForVisit: (args) => require('./lawn-previsit-line').lawnPrevisitLineForVisit(args),
  };
}

async function resolveGroupedBouncedCopy({ kind, scheduledServiceId, audit, reminderRow }) {
  if ((kind !== '72h' && kind !== '24h') || !scheduledServiceId) return {};
  try {
    const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first('visit_id');
    const visit = svc?.visit_id ? await db('service_visits').where({ id: svc.visit_id }).first('id', 'scheduled_date') : null;
    if (!visit) return {};
    const textedDate = bouncedOccurrenceDate(audit.metadata);
    const visitDate = visit.scheduled_date instanceof Date ? visit.scheduled_date.toISOString().slice(0, 10) : String(visit.scheduled_date || '').slice(0, 10);
    if (textedDate && textedDate !== visitDate) {
      logger.info(`[appt-remind] skipping ${kind} email fallback for ${scheduledServiceId} — grouped visit ${visit.id} moved from ${textedDate} to ${visitDate} since the text; the re-armed reminders own the new date`);
      return { skip: true };
    }
    if (!textedDate) return {};
    const copy = await visitReminderCopyInputs(visit.id, reminderRow);
    return {
      apptTime: copy.apptTime,
      cardHoldNote: copy.holdNote,
      serviceLabel: await liveReminderServiceLabel(reminderRow, { visitId: visit.id }),
      emailIdempotencyKey: visitReminderEmailKey(kind, require('./visit-groups').dedupeKeyFor(visit, `reminder_${kind}`)),
    };
  } catch (visitErr) {
    logger.warn(`[appt-remind] grouped copy rebuild failed for ${scheduledServiceId} — emailing the per-row copy: ${visitErr.message}`);
    return {};
  }
}

async function recoverBouncedReminderEmail({ audit, kind, customerId, scheduledServiceId }) {
  if (await require('./same-day-reminder-digest').recoverBouncedDigestSms({
    audit, kind, customerId,
    helpers: {
      REMINDER_BLOCKING_STATUSES, bouncedOccurrenceDate, smsServiceLabelStored, recoverBouncedNotice, handOffToOffice,
      heldColumn: () => require('./visit-hold').heldColumn(),
      rowIsHeld: (svc) => require('./visit-hold').rowIsHeld(svc),
    },
  })) return;

  const reminderRow = scheduledServiceId
    ? await db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId }).first().catch(() => null)
    : await db('appointment_reminders')
      .where({ customer_id: customerId, cancelled: false })
      .where('appointment_time', '>=', db.raw("now() - interval '1 hour'"))
      .orderBy('appointment_time', 'asc')
      .first()
      .catch(() => null);
  if (reminderRow?.cancelled) {
    logger.info(`[appt-remind] Skipping email fallback for cancelled appointment ${scheduledServiceId || customerId}`);
    return;
  }
  let apptTime = reminderRow ? new Date(reminderRow.appointment_time) : null;
  let serviceLabel = reminderRow ? smsServiceLabelStored(reminderRow.service_type) : 'service';
  let cardHoldNote = null;
  let emailIdempotencyKey = null;
  if (reminderRow) {
    const grouped = await resolveGroupedBouncedCopy({ kind, scheduledServiceId, audit, reminderRow });
    if (grouped.skip) return;
    if (grouped.apptTime) apptTime = grouped.apptTime;
    if (grouped.cardHoldNote !== undefined) cardHoldNote = grouped.cardHoldNote;
    if (grouped.serviceLabel) serviceLabel = grouped.serviceLabel;
    if (grouped.emailIdempotencyKey) emailIdempotencyKey = grouped.emailIdempotencyKey;
  }
  await recoverBouncedNotice({ audit, kind, customerId, scheduledServiceId, apptTime, serviceLabel, cardHoldNote, emailIdempotencyKey });
}

const AppointmentReminders = {

  // Exposed for route-level registration wrappers (spawned-visit path in
  // admin-schedule) that catch their own errors outside registerAppointment.
  alertRegistrationFailure,

  /**
   * Durably register a reminder row for a freshly-created visit using the
   * caller's transaction (`conn`), so the reminder row commits atomically with
   * the visit and never depends on a later backfill/sweep to exist. No
   * confirmation SMS is sent (these are system-seeded visits, not customer
   * bookings) — confirmation_sent is marked true ("not applicable") so the
   * 72h/24h reminder pass in checkAndSendReminders() still picks the row up.
   * Idempotent per scheduled_service_id. Callers should run this inside a
   * SAVEPOINT (nested trx) and swallow failures so a reminder hiccup can never
   * roll back the visit/payment it rides with. Unlike registerAppointment() this
   * takes the caller's conn rather than opening its own transaction.
   */
  // Windowless pre-closed placeholder INSERT — the single implementation
  // behind registerAppointment's closeReminderWindows option AND the
  // self-heal sweep's null-window branch (codex #3504 r10: the sweep's
  // legacy path converted a null window to an ARMED 08:00 registration,
  // promising a time nobody chose). All three flags — 72h, 24h, AND
  // confirmation — close in this one INSERT (a register-then-close pair
  // would leave a gap where a cron tick could send an 08:00-stamped
  // text), and it deliberately skips the same-slot dedup: the placeholder
  // never owns the slot, never merges its label into a real owner, never
  // sends, and is never promoted. When a real window is later set, the
  // sync trigger's time_changed branch clears the markers and re-arms.
  // `createdAt` (optional) preserves the VISIT's real booking time on the
  // row (codex #3504 r14): when a real window is later set the sync
  // trigger re-arms this row, and the 72h pass reads created_at as the
  // booking time — a placeholder stamped with the heal/cron time would
  // read as a late booking and falsely close the 72h reminder.
  async insertPreClosedPlaceholderRowInTx(trx, { scheduledServiceId, customerId, apptTime, serviceLabel, source, createdAt }) {
    // Same serialization + per-service idempotency as registerVisitReminderInTx
    // (codex #3504 r26): the self-heal can select a just-committed windowless
    // follow-up while the booking response path registers the same row, and
    // scheduled_service_id is not unique — two placeholders would both re-arm
    // when a real window is set and double-send. The same-SLOT dedup stays
    // deliberately skipped (the placeholder never owns the slot).
    await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [
      `appointment-reminder:${customerId}:${apptTime.toISOString()}`,
    ]);
    const existing = await trx('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId })
      .first('id');
    if (existing) return existing;
    const windowsClosedAt = new Date();
    const [record] = await trx('appointment_reminders').insert({
      scheduled_service_id: scheduledServiceId,
      customer_id: customerId,
      appointment_time: apptTime,
      service_type: serviceLabel,
      source,
      ...(createdAt ? { created_at: createdAt } : {}),
      confirmation_sent: true,
      confirmation_sent_at: windowsClosedAt,
      reminder_72h_sent: true,
      reminder_72h_sent_at: windowsClosedAt,
      reminder_24h_sent: true,
      reminder_24h_sent_at: windowsClosedAt,
      // Placeholder markers — suppressed_by_sibling removes the row from
      // slot ownership; windows_preclosed keeps promotion and the sync
      // trigger from ever arming it while the visit is windowless.
      suppressed_by_sibling: true,
      windows_preclosed: true,
    }).returning('*');
    return record;
  },

  /**
   * Pre-close the reminder row of a visit that JUST went windowless inside
   * the caller's transaction (rebooker series sweep: a beyond-horizon
   * occurrence committed without a window). The DB sync trigger only HOLDS
   * a row that was already pre-closed; a timed row losing its window would
   * otherwise be re-armed at the 08:00 placeholder time nobody chose.
   * Same durable marker + closed-windows shape the placeholder insert and
   * outbound-review-confirm's windowless conversion write, guarded by the
   * live row actually being windowless (a concurrent move that assigned a
   * real window owns the row's state instead). Slot advisory lock first —
   * the order registration and the trigger use. Returns rows updated.
   */
  async precloseWindowlessReminderInTx(trx, scheduledServiceId) {
    if (!trx || !scheduledServiceId) return 0;
    const armed = await trx('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId, cancelled: false })
      .first('id', 'customer_id', 'appointment_time');
    if (!armed) return 0;
    await trx.raw('SELECT pg_advisory_xact_lock(reminder_slot_lock_key(?::uuid, ?::timestamptz))', [armed.customer_id, armed.appointment_time]);
    return trx('appointment_reminders')
      .where({ id: armed.id, cancelled: false })
      .whereRaw('EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.window_start IS NULL)')
      .update({
        suppressed_by_sibling: true,
        windows_preclosed: true,
        confirmation_sent: true,
        confirmation_sent_at: trx.raw('COALESCE(confirmation_sent_at, NOW())'),
        reminder_72h_sent: true,
        reminder_72h_sent_at: trx.raw('COALESCE(reminder_72h_sent_at, NOW())'),
        reminder_24h_sent: true,
        reminder_24h_sent_at: trx.raw('COALESCE(reminder_24h_sent_at, NOW())'),
        updated_at: new Date(),
      });
  },

  async registerVisitReminderInTx(conn, { scheduledServiceId, customerId, appointmentTime, serviceType, source, createdAt }) {
    if (!conn || !scheduledServiceId || !customerId) return null;
    const resolved = await this.resolveCommittedVisitTime(scheduledServiceId, appointmentTimeParts(appointmentTime), conn);
    const apptTime = parseETDateTime(resolved ? resolved.appointmentTime : appointmentTime);
    if (isNaN(apptTime.getTime())) return null;
    const now = new Date();
    // Label recovery reads through the caller's conn — borrowing a second
    // pool connection while conn holds a transaction could stall the
    // payment/booking txn behind pool exhaustion (max 20). Same-txn seeded
    // visits are visible on conn and simply aren't fall-through cases; the
    // helper fails open on error either way.
    const estimateBacked = await estimateBackedServiceName(scheduledServiceId, serviceType, conn);
    const serviceLabel = smsServiceLabelStored(estimateBacked) || estimateBacked || null;
    const reminderSource = source || 'system_seed';
    // Optional booking-time override (self-heal passes the visit's real
    // created_at): the 72h pass reads created_at as the booking time, so a
    // late-registered row must not look freshly booked. Default DB now().
    const createdAtOverride = createdAt ? { created_at: createdAt } : {};

    // Serialize against concurrent registrations for the same customer+time
    // (mirrors registerAppointment) so the same-time check below can't race.
    await conn.raw('select pg_advisory_xact_lock(hashtext(?))', [
      `appointment-reminder:${customerId}:${apptTime.toISOString()}`,
    ]);

    // Idempotent per scheduled_service_id.
    const existing = await conn('appointment_reminders')
      .where({ scheduled_service_id: scheduledServiceId })
      .first('id');
    if (existing) return existing;

    // Same-customer/same-time de-dup — windowless seeds all default to 08:00, so
    // a seed can collide with another service's reminder on the same date. Merge
    // the label into the existing row and insert THIS one fully suppressed (all
    // flags sent) so checkAndSendReminders() never sends two texts for one slot.
    // Only a real OWNER counts (non-suppressed row the cron will deliver
    // for) — a 'rescheduled' pending-rebook placeholder or terminal row
    // parked on the slot must not swallow the new registration, or the
    // real appointment would get no notifications at all. Unlinked legacy
    // rows (NULL scheduled_service_id) DO own: the cron skips its
    // live-status guard for them, so they send.
    const sameAppointment = await conn('appointment_reminders')
      .where({ customer_id: customerId, appointment_time: apptTime, cancelled: false, suppressed_by_sibling: false })
      .andWhere(function ownerDeliverable() {
        this.whereNull('scheduled_service_id').orWhereExists(function ownerServiceSendable() {
          this.select(1)
            .from('scheduled_services')
            .whereRaw('scheduled_services.id = appointment_reminders.scheduled_service_id')
            .whereIn('status', ['pending', 'confirmed', 'en_route', 'on_site'])
            .whereRaw(sameReminderBucketSubquerySql('scheduled_services', false), [scheduledServiceId, scheduledServiceId]);
        });
      })
      .orderBy([
        { column: 'reminder_72h_sent', order: 'asc' },
        { column: 'reminder_24h_sent', order: 'asc' },
        { column: 'created_at', order: 'asc' },
      ])
      .first();
    if (sameAppointment) {
      const merged = await buildMergedServiceLabel(conn, { customerId, apptTime, nextLabel: serviceLabel, scheduledServiceId });
      if (merged !== sameAppointment.service_type) {
        await conn('appointment_reminders')
          .where({ id: sameAppointment.id })
          .update({ service_type: merged, updated_at: now });
      }
      const [suppressed] = await conn('appointment_reminders')
        .insert({
          scheduled_service_id: scheduledServiceId,
          customer_id: customerId,
          appointment_time: apptTime,
          // The suppressed row keeps its own pristine label (it never sends;
          // buildMergedServiceLabel reads per-row names, not the merged one).
          service_type: serviceLabel,
          source: reminderSource,
          confirmation_sent: true,
          confirmation_sent_at: now,
          reminder_72h_sent: true,
          reminder_72h_sent_at: now,
          reminder_24h_sent: true,
          reminder_24h_sent_at: now,
          cancelled: false,
          // Durable marker — sibling suppression must be distinguishable from
          // genuinely delivered reminders (the DB sync trigger's departure
          // promotion only re-arms marked rows).
          suppressed_by_sibling: true,
          ...createdAtOverride,
        })
        .returning('*');
      return suppressed;
    }

    // Pre-mark any reminder window that's already unreachable for this seed —
    // annual-prepay terms often start today and windowless seeds default to 08:00,
    // so the first visit can be past/too-close. Without this the cron would keep
    // re-reading the row every 15 min for a window it can never satisfy. 72h band
    // is (24.25h, 72.25h]; the 24h reminder can still fire for any future time.
    //
    // A BACKLOG self-heal arm additionally pre-closes any window whose send
    // moment has already passed (owner ruling 2026-08-17: no catch-up texts
    // for the old unarmed backlog — "function as normal moving forward").
    // A backlog row healed inside the 24h band would otherwise text a
    // "24-hour" reminder an hour before the visit. Backlog = the visit was
    // BOOKED before the ruling's rollout cutoff, a FIXED instant (codex
    // #3429 r4 P1: a moving lateness threshold would also silence a future
    // booking whose heal was merely delayed by an outage — delayed repairs
    // of post-cutoff bookings must retain every still-reachable reminder,
    // exactly like a booking-path registration). Post-cutoff heals always
    // keep the booking-path boundaries.
    const hoursUntil = (apptTime.getTime() - now.getTime()) / 3600000;
    const bookedAtMs = createdAt ? new Date(createdAt).getTime() : NaN;
    const backlogArm = reminderSource === 'cron_selfheal'
      && Number.isFinite(bookedAtMs)
      && bookedAtMs < NO_CATCHUP_BACKLOG_CUTOFF.getTime();
    const seventyTwoMissed = hoursUntil <= (backlogArm ? 72.25 : 24.25);
    const twentyFourMissed = hoursUntil <= (backlogArm ? 24.25 : 0);
    const [record] = await conn('appointment_reminders')
      .insert({
        scheduled_service_id: scheduledServiceId,
        customer_id: customerId,
        appointment_time: apptTime,
        service_type: serviceLabel,
        source: reminderSource,
        confirmation_sent: true,
        confirmation_sent_at: now,
        reminder_72h_sent: seventyTwoMissed,
        reminder_72h_sent_at: seventyTwoMissed ? now : null,
        reminder_24h_sent: twentyFourMissed,
        reminder_24h_sent_at: twentyFourMissed ? now : null,
        cancelled: false,
        ...createdAtOverride,
      })
      .returning('*');
    return record;
  },

  /**
   * Register an appointment for reminders.
   * Sources: 'booking_new', 'admin_manual' => insert + send confirmation (default)
   *          any other source              => insert only (no confirmation)
   *
   * Pass `options.sendConfirmation` (boolean) to override the source-based default —
   * e.g. admin_manual with the "Send confirmation SMS" checkbox unchecked passes false.
   *
   * Pass `options.closeReminderWindows` (boolean) when the visit has NO time
   * window: the row still registers at the canonical date+08:00 slot time
   * (the convention the DB sync trigger, the self-heal sweep, and the
   * same-slot dedup all COALESCE on), but it is inserted as a NON-DELIVERING
   * PLACEHOLDER — both reminder windows pre-closed in the same insert, so the
   * cron never texts "at 8:00 AM" for a time nobody chose, plus two markers:
   *   • suppressed_by_sibling=true takes the row out of slot OWNERSHIP
   *     everywhere the one-owner-per-slot machinery looks (this method's
   *     dedup, registerVisitReminderInTx's dedup, the DB sync trigger's
   *     arrival check, promotion's no-owner-remains check). A REAL 8 AM
   *     visit registered later therefore inserts ARMED instead of landing
   *     suppressed behind a row that will never send — and conversely this
   *     path SKIPS the same-slot dedup entirely, so an existing real 8 AM
   *     owner never absorbs the date-only service (no label merge, no
   *     promotable sibling): the placeholder inserts identically whether or
   *     not an owner holds the 08:00 slot.
   *   • windows_preclosed=true is the durable marker the DB machinery keys
   *     placeholder semantics on: sibling promotion on slot departure skips
   *     it (the placeholder must never be promoted into an armed 08:00
   *     sender), and the sync trigger holds it suppressed with both windows
   *     closed across date-only moves while the service stays windowless.
   * When a real window is later set, the sync trigger's time_changed branch
   * clears the marker, re-decides slot ownership, and re-arms the windows
   * from the real start — from then on the row is an ordinary registration.
   * Until then, the row's existence keeps selfHealMissingReminderRows (which
   * registers row-less windowless visits at 08:00 ARMED) from resurrecting
   * the 8 AM promise. Confirmation keeps its normal source-based handling.
   */
  // The COMMITTED scheduled_services row is the truth for a reminder's
  // time. Callers registering a reminder for a visit they just inserted
  // hold an in-memory copy whose window can differ from what landed
  // (defaulted by the insert, inherited from a parent, or simply not on
  // the object) — and the reminder sync trigger only fires on UPDATE, so
  // a row born at the wrong time never self-corrects (four series visits
  // drifted this way 08-30; #3625 repaired the data, this closes the
  // path). Reads the row back and prefers it; the caller's values are
  // the fallback only when the row is not visible yet or unreadable.
  // Returns null with no date, else { appointmentTime, windowless }:
  // a windowless row resolves to the canonical date+08:00 slot AND
  // windowless=true — the caller must pass that as closeReminderWindows
  // so the row registers as a non-delivering placeholder (see
  // registerAppointment) instead of an armed 08:00 nobody chose.
  async resolveCommittedVisitTime(scheduledServiceId, { date, windowStart } = {}, conn = db, { lock = false } = {}) {
    let resolvedDate = date || null;
    let resolvedStart = windowStart || null;
    try {
      let query = conn('scheduled_services').where({ id: scheduledServiceId });
      // Share-lock the visit for the caller's transaction: a concurrent
      // reschedule UPDATE then waits until the reminder exists, so its
      // sync trigger finds a row to correct instead of nothing.
      if (lock) query = query.forShare();
      const row = await query.first('id', 'reservation_service_mix', 'scheduled_date', 'window_start');
      if (row) {
        // The row is the whole truth once found: a NULL window means
        // "windowless" (08:00 convention), not "keep the caller's stale
        // window".
        if (row.scheduled_date) {
          resolvedDate = row.scheduled_date instanceof Date
            ? row.scheduled_date.toISOString().slice(0, 10)
            : String(row.scheduled_date).slice(0, 10);
        }
        const arrivalStart = await require('./reservation-arrival').arrivalStartForService(conn, row);
        resolvedStart = arrivalStart ? String(arrivalStart).slice(0, 5) : null;
      }
    } catch (err) {
      logger.warn(`[appt-remind] could not read back visit ${scheduledServiceId} for its reminder time (${err.message}) — using the caller's values`);
    }
    if (!resolvedDate) return null;
    return {
      appointmentTime: `${resolvedDate}T${resolvedStart || '08:00'}`,
      windowless: !resolvedStart,
    };
  },

  async registerAppointment(scheduledServiceId, customerId, appointmentTime, serviceType, source, options = {}) {
    try {
      // A visit booked by address only has no customer yet: nobody to remind or confirm, and the
      // same-slot dedup below would match NULL to NULL and merge two such visits at the same hour
      // (the second suppressed_by_sibling forever). The row is written when the customer is linked.
      if (!customerId) return null;
      let apptTime = parseETDateTime(appointmentTime);
      if (isNaN(apptTime.getTime())) {
        logger.error(`[appt-remind] Invalid appointment time: ${appointmentTime}`);
        return null;
      }

      // Resolve once and persist — cron, reschedule, and cancel all read this
      // column back, so multi-service formatting inherits without extra work.
      const serviceLabel = await buildServiceLabel(scheduledServiceId, serviceType);

      const sendConfirmation = typeof options.sendConfirmation === 'boolean'
        ? options.sendConfirmation
        : (source === 'booking_new' || source === 'admin_manual');
      let closeReminderWindows = options.closeReminderWindows === true;

      const registration = await db.transaction(async (trx) => {
        // options.fromCommittedRow: the caller registered a visit it just
        // inserted and its in-memory copy of the window may not be what
        // landed (see resolveCommittedVisitTime). Read the row HERE, inside
        // this transaction and under a share lock — a separate read would
        // leave a gap where a reschedule UPDATE runs its (UPDATE-only) sync
        // trigger before the reminder exists and this insert then records
        // the old time forever. The lock makes that UPDATE wait; when it
        // proceeds the trigger finds this row and syncs it. The advisory
        // slot lock below is keyed on the RESOLVED time.
        if (options.fromCommittedRow) {
          const resolved = await this.resolveCommittedVisitTime(
            scheduledServiceId, appointmentTimeParts(appointmentTime), trx, { lock: true },
          );
          if (resolved) {
            apptTime = parseETDateTime(resolved.appointmentTime);
            closeReminderWindows = resolved.windowless;
          }
        }
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [
          `appointment-reminder:${customerId}:${apptTime.toISOString()}`,
        ]);

        const existing = await trx('appointment_reminders')
          .where({ scheduled_service_id: scheduledServiceId })
          .first();

        if (existing) {
          // The 15-minute self-heal sweep can land between the booking's
          // commit and this registration; it inserts the row with the
          // confirmation marked handled (it never sends one). A booking that
          // asks for its confirmation re-arms it — the sweep sent nothing.
          // Never a sibling-suppressed row (the slot's primary row owns that
          // confirmation), a pre-closed placeholder, or a cancelled row.
          if (sendConfirmation && existing.source === 'cron_selfheal' && existing.confirmation_sent
            && !existing.suppressed_by_sibling && !existing.windows_preclosed && !existing.cancelled) {
            const [rearmed] = await trx('appointment_reminders')
              .where({
                id: existing.id, source: 'cron_selfheal', confirmation_sent: true,
                suppressed_by_sibling: false, windows_preclosed: false, cancelled: false,
              })
              // The row takes the booking's own source, so the re-arm is a
              // one-time transition: a later registration of this visit sees
              // a normal row and never re-arms a confirmation already sent.
              .update({ confirmation_sent: false, confirmation_sent_at: null, source })
              .returning('*');
            if (rearmed) return { record: rearmed, serviceLabel: rearmed.service_type, inserted: false, reason: 'rearmed_selfheal' };
          }
          return { record: existing, serviceLabel: existing.service_type, inserted: false, reason: 'already_registered' };
        }

        // Windowless pre-closed placeholder — see the closeReminderWindows
        // JSDoc above. One INSERT (a register-then-close pair would leave a
        // gap where a cron tick could send an 08:00-stamped reminder), and
        // deliberately WITHOUT the same-slot dedup below: the placeholder
        // never owns the slot, never merges its label into a real owner,
        // never sends, and is never promoted, so it inserts the same way
        // whether or not an owner holds 08:00. All three flags — 72h, 24h,
        // AND confirmation — close in this one INSERT: the post-transaction
        // confirmation mark would leave a crash window for the stranded-
        // confirmation sweep. (suppressed_by_sibling is set explicitly, so
        // the legacy fingerprint trigger has nothing to re-derive.)
        if (closeReminderWindows) {
          const record = await this.insertPreClosedPlaceholderRowInTx(trx, {
            scheduledServiceId, customerId, apptTime, serviceLabel, source,
            createdAt: options.createdAt || null,
          });
          return { record, serviceLabel, inserted: true };
        }

        // Owner-only dedup — see registerVisitReminderInTx: a suppressed
        // sibling or a cron-blocked ('rescheduled'/terminal) placeholder
        // parked on the slot must not swallow this registration, while an
        // unlinked legacy row (which the cron delivers for) still owns.
        const sameAppointment = await trx('appointment_reminders')
          .where({ customer_id: customerId, appointment_time: apptTime, cancelled: false, suppressed_by_sibling: false })
          .andWhere(function ownerDeliverable() {
            this.whereNull('scheduled_service_id').orWhereExists(function ownerServiceSendable() {
              this.select(1)
                .from('scheduled_services')
                .whereRaw('scheduled_services.id = appointment_reminders.scheduled_service_id')
                .whereIn('status', ['pending', 'confirmed', 'en_route', 'on_site'])
                .whereRaw(sameReminderBucketSubquerySql('scheduled_services', false), [scheduledServiceId, scheduledServiceId]);
            });
          })
          .orderBy([
            { column: 'reminder_72h_sent', order: 'asc' },
            { column: 'reminder_24h_sent', order: 'asc' },
            { column: 'created_at', order: 'asc' },
          ])
          .first();

        if (sameAppointment) {
          const mergedServiceLabel = await buildMergedServiceLabel(trx, { customerId, apptTime, nextLabel: serviceLabel, scheduledServiceId });
          if (mergedServiceLabel !== sameAppointment.service_type) {
            await trx('appointment_reminders')
              .where({ id: sameAppointment.id })
              .update({ service_type: mergedServiceLabel, updated_at: new Date() });
          }

          const now = new Date();
          const [suppressedRecord] = await trx('appointment_reminders').insert({
            scheduled_service_id: scheduledServiceId,
            customer_id: customerId,
            appointment_time: apptTime,
            // Pristine per-row label — see buildMergedServiceLabel.
            service_type: serviceLabel,
            source,
            confirmation_sent: true,
            confirmation_sent_at: now,
            reminder_72h_sent: true,
            reminder_72h_sent_at: now,
            reminder_24h_sent: true,
            reminder_24h_sent_at: now,
            // Durable marker — see registerVisitReminderInTx.
            suppressed_by_sibling: true,
          }).returning('*');

          return {
            record: suppressedRecord,
            serviceLabel: mergedServiceLabel,
            inserted: false,
            reason: 'same_appointment',
          };
        }

        const [record] = await trx('appointment_reminders').insert({
          scheduled_service_id: scheduledServiceId,
          customer_id: customerId,
          appointment_time: apptTime,
          service_type: serviceLabel,
          source,
          confirmation_sent: false,
        }).returning('*');

        return { record, serviceLabel, inserted: true };
      });

      const { record } = registration;
      if (!registration.inserted && registration.reason !== 'rearmed_selfheal') {
        if (registration.reason === 'same_appointment') {
          logger.info(
            `[appt-remind] Same customer appointment already registered: ` +
            `${customerId} at ${apptTime.toISOString()} (${record.scheduled_service_id}); ` +
            `merged ${scheduledServiceId} into reminder label`,
          );
        } else {
          logger.info(`[appt-remind] Already registered: ${scheduledServiceId}`);
        }
        return record;
      }

      logger.info(`[appt-remind] Registered: ${scheduledServiceId} (source: ${source})`);

      if (!sendConfirmation) {
        // non-confirmation sources — mark confirmation as "sent" (not
        // applicable). Pre-closed placeholders already stamped it in their
        // insert (crash-window fix) — skip the redundant write.
        if (!record.windows_preclosed) {
          await db('appointment_reminders')
            .where({ id: record.id })
            .update({ confirmation_sent: true, confirmation_sent_at: new Date() });
        }
        return record;
      }

      // The caller wants a confirmation SMS. With deferConfirmation set (admin
      // manual save path) the durable reminder row is already inserted above —
      // leave confirmation_sent=false and let the caller fire the slow Twilio
      // send off the request path via sendConfirmation(). This keeps the row
      // durable before the HTTP response so a same-second cancel/reschedule can
      // still find and update it. Other callers (booking_new, call-recording)
      // send inline as before.
      if (options.deferConfirmation) {
        return record;
      }

      await deliverConfirmation(record, {
        scheduledServiceId,
        customerId,
        apptTime,
        serviceLabel: registration.serviceLabel,
        // options.customerInitiated: the caller is the customer's own
        // booking (createSelfBooking). Only this inline first attempt.
        ...(options.customerInitiated === true ? { customerInitiated: true } : {}),
      });
      return record;
    } catch (err) {
      logger.error(`[appt-remind] registerAppointment failed: ${err.message}`);
      await alertRegistrationFailure({ scheduledServiceId, customerId, source, errorMessage: err.message });
      return null;
    }
  },

  /**
   * Send the confirmation SMS for an already-registered reminder row, looked up
   * by scheduled_service_id. Split out of registerAppointment so the slow
   * Twilio lookup + send can run off the request path while the row itself is
   * inserted durably and synchronously (see registerAppointment's
   * deferConfirmation option). Idempotent — a row that already has
   * confirmation_sent set is skipped.
   */
  async sendConfirmation(scheduledServiceId) {
    try {
      // A visit booked by address only has no customer yet: nobody to text, and no reminder row exists
      // for it (registerAppointment skips it). A quiet no-op, not a "no reminder row" warning.
      const visit = await db('scheduled_services').where({ id: scheduledServiceId }).first('customer_id', ...require('./visit-hold').heldColumn());
      if (visit && !visit.customer_id) return false;
      // GATE_VISIT_HOLD: no confirmation text for a visit on hold. Nothing is marked sent; the recovery sweep sends it after the release.
      if (require('./visit-hold').rowIsHeld(visit)) return false;
      const record = await db('appointment_reminders')
        .where({ scheduled_service_id: scheduledServiceId })
        .first();
      if (!record) {
        logger.warn(`[appt-remind] sendConfirmation: no reminder row for ${scheduledServiceId}`);
        return false;
      }
      if (record.confirmation_sent) return false;
      // The row is now inserted before the HTTP response, so a same-second
      // cancel/reschedule can flip cancelled=true before this deferred send
      // runs — don't text a confirmation for an appointment that's already gone.
      if (record.cancelled) {
        logger.info(`[appt-remind] sendConfirmation: skipping cancelled appointment ${scheduledServiceId}`);
        return false;
      }
      return await deliverConfirmation(record, {
        scheduledServiceId,
        customerId: record.customer_id,
        apptTime: new Date(record.appointment_time),
        // Read now, not at registration: the other services of this booking were saved after this one.
        serviceLabel: await liveReminderServiceLabel(record, { phrase: true }),
        recheckBeforeSend: true,
      });
    } catch (err) {
      logger.error(`[appt-remind] sendConfirmation failed: ${err.message}`);
      return false;
    }
  },

  /**
   * Registration self-heal. Every cron / reschedule / cancel path in this
   * service drives off appointment_reminders — but a visit inserted outside
   * the booking paths (manual DB backfill, one-off script) never got a row
   * registered, so that customer silently gets no confirmation and no
   * 72h/24h reminders (2026-07-15: a customer's re-anchored quarterly series
   * had no rows — no reminder would ever have fired). Register any future,
   * non-terminal visit that lacks a row. registerVisitReminderInTx semantics
   * apply: no confirmation SMS goes out (confirmation_sent=true),
   * already-unreachable windows are pre-marked, and same-customer/same-time
   * visits merge into one reminder. Capped per run; the 15-min cadence
   * drains a backlog within hours. Never throws.
   */
  async selfHealMissingReminderRows() {
    let healed = 0;
    try {
      const missing = await db('scheduled_services as ss')
        .leftJoin('appointment_reminders as ar', 'ar.scheduled_service_id', 'ss.id')
        .whereNull('ar.id')
        .whereNotNull('ss.customer_id')
        .whereNotIn('ss.status', [...SELF_HEAL_TERMINAL_STATUSES])
        // scheduled_date is a DATE column — compare against the ET calendar
        // day as a plain date string (a timestamptz bound would shift the
        // boundary by the session offset).
        .where('ss.scheduled_date', '>=', etDateString(new Date()))
        // Dispatch-owned pending bookings (call follow-ups, outbound-review
        // bookings) used to be left unarmed until the office confirmed —
        // owner ruling 2026-08-17: reminders arm AUTOMATICALLY for every
        // future visit; the only opt-out is the customer's own portal/app
        // notification prefs (and SMS suppression), both enforced at send
        // time. Two call-created visits sat unarmed for weeks under the old
        // carve-out and their customers got zero reminder texts. Healed rows
        // still never send a booking-confirmation text (confirmation_sent
        // is stamped true at registration), and the customer self-service
        // visibility guards on DISPATCH_OWNED_PENDING_SOURCE_ACTIONS are
        // untouched — this only arms the 72h/24h reminder lane.
        .whereNotExists(function () {
          this.select(1)
            .from('customers')
            .whereRaw('customers.id = ss.customer_id')
            .whereNotNull('customers.deleted_at');
        })
        // Owner ruling 2026-09-30: a street-level address hold (unconfirmed visit
        // on a web-form address Google matched only to the street) arms NO
        // reminders until the office confirms; the confirm hook registers them.
        // Scoped to that hold only — every other pending row keeps arming.
        .whereNotExists(function () { heldVisitSubquery(this, 'ss'); })
        .orderBy('ss.scheduled_date', 'asc')
        .limit(SELF_HEAL_REGISTRATION_LIMIT)
        .select('ss.id', 'ss.customer_id', 'ss.scheduled_date', 'ss.window_start', 'ss.service_type', 'ss.created_at');

      for (const svc of missing) {
        try {
          const res = await db.transaction(async (trx) => {
            // EVERYTHING from the LOCKED visit row, not the sweep's unlocked
            // snapshot (Codex #3109 r26 for the owner; #3429 r2 P1 for the
            // slot): a merge-undo can reverse-repoint the visit, and staff
            // can move its date/window, between the sweep read and this
            // insert. No reminder row existed while the move ran, so the
            // schedule-change sync trigger had nothing to update — a row
            // registered from the stale snapshot would remind for the
            // superseded slot forever. FOR UPDATE serializes against both;
            // a vanished/ownerless row skips, and a row that went terminal
            // mid-sweep skips silently (the next sweep won't select it).
            const lockedVisit = await trx('scheduled_services')
              .where({ id: svc.id }).forUpdate()
              .first('customer_id', 'scheduled_date', 'window_start', 'service_type', 'created_at', 'status', 'visit_id');
            // A healed row for a member of a HELD grouped visit inherits the
            // active unit-move hold (codex #3609 r28 P1): the mover claimed
            // the rows that existed; a row born after the claim must not
            // text a mid-move or partially-moved stop.
            const inheritMoveHold = async (rec) => {
              if (!rec || !lockedVisit.visit_id) return;
              const heldSibling = await trx('appointment_reminders as ar')
                .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
                .where('ss.visit_id', lockedVisit.visit_id)
                .where('ar.move_hold_until', '>', new Date())
                .first('ar.move_hold_until', 'ar.move_hold_token');
              if (heldSibling) {
                // The TOKEN travels with the stamp (codex r37): the release
                // keys on it exclusively, so a healed row inheriting only
                // the expiry would stay held for the full TTL after the
                // move succeeds.
                await trx('appointment_reminders').where({ id: rec.id }).update({ move_hold_until: heldSibling.move_hold_until, move_hold_token: heldSibling.move_hold_token || null });
              }
            };
            if (!lockedVisit || !lockedVisit.customer_id) return { skip: 'vanished' };
            if (SELF_HEAL_TERMINAL_STATUSES.has(String(lockedVisit.status || '').toLowerCase())) {
              return { skip: 'terminal' };
            }
            // DATE columns hydrate as a JS Date at UTC midnight (TZ=UTC in
            // prod) — take the UTC calendar day, same as scheduledServiceApptTime.
            // Formatting that instant in ET would move the day back by one.
            const datePart = lockedVisit.scheduled_date instanceof Date
              ? lockedVisit.scheduled_date.toISOString().slice(0, 10)
              : String(lockedVisit.scheduled_date || '').slice(0, 10);
            const windowStart = String(lockedVisit.window_start || '').slice(0, 5) || '08:00';
            // A WINDOWLESS visit heals as the NON-DELIVERING pre-closed
            // placeholder, never an armed 08:00 registration (codex #3504
            // r10): nobody chose that time — conflict-demoted series
            // children and other unplaced visits park windowless by
            // convention, and the sync trigger re-arms the row the moment
            // a real window is set.
            if (!lockedVisit.window_start) {
              const placeholderTime = parseETDateTime(`${datePart}T08:00`);
              if (isNaN(placeholderTime.getTime())) return { skip: 'bad_date' };
              const serviceLabel = await buildServiceLabel(svc.id, lockedVisit.service_type, trx);
              const record = await AppointmentReminders.insertPreClosedPlaceholderRowInTx(trx, {
                scheduledServiceId: svc.id,
                customerId: lockedVisit.customer_id,
                apptTime: placeholderTime,
                serviceLabel,
                source: 'cron_selfheal',
                // Same booking-time preservation as the armed arm below.
                createdAt: lockedVisit.created_at,
              });
              await inheritMoveHold(record);
              return { record };
            }
            const record = await AppointmentReminders.registerVisitReminderInTx(trx, {
              scheduledServiceId: svc.id,
              customerId: lockedVisit.customer_id,
              appointmentTime: `${datePart}T${windowStart}`,
              serviceType: lockedVisit.service_type,
              source: 'cron_selfheal',
              // Preserve the visit's real booking time: the 72h pass skips
              // "booked < 72h before appointment" off created_at, and a healed
              // row stamped with the cron time would wrongly skip that reminder.
              createdAt: lockedVisit.created_at,
            });
            await inheritMoveHold(record);
            return { record };
          });
          if (res && res.skip) continue;
          const record = res && res.record;
          if (record) {
            healed += 1;
          } else {
            // A null return with the visit still present is registerVisitReminderInTx
            // declining silently (bad ids / unparseable time) — a visit stuck in this
            // state re-nulls EVERY run with no trace, which is how an unarmed row
            // hid for days. Name it in the log so the next one is diagnosable.
            logger.error(
              `[appt-remind] Self-heal registration returned null for ${svc.id} `
              + `(window_start=${svc.window_start ?? 'NULL'}, scheduled_date=${svc.scheduled_date})`
            );
          }
        } catch (err) {
          const where = (err.stack || '').split('\n')[1]?.trim() || '';
          logger.error(`[appt-remind] Self-heal registration failed for ${svc.id}: ${err.message}${where ? ` @ ${where}` : ''}`);
        }
      }
      if (healed) {
        logger.info(
          `[appt-remind] Self-healed ${healed} missing reminder row(s)` +
          (missing.length === SELF_HEAL_REGISTRATION_LIMIT ? ' (cap hit — more next run)' : '')
        );
      }
    } catch (err) {
      logger.error(`[appt-remind] Self-heal registration sweep failed: ${err.message}`);
    }
    return healed;
  },

  /**
   * Check and send 72h and 24h reminders.
   * Called by cron every 15 minutes.
   */
  async checkAndSendReminders() {
    const results = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };
    const now = new Date();

    // Registration self-heal first, so a visit missing its reminder row joins
    // this same run's confirmation-recovery and reminder passes below.
    await AppointmentReminders.selfHealMissingReminderRows();

    await recoverStrandedConfirmationRows(now);

    await require('./reminder-day').reopenLostDays(now);
    try {
      const { dayPlans, reminders } = await db('appointment_reminders')
        .where({ cancelled: false, confirmation_sent: true })
        // Belt-and-braces marker exclusion: a windowless pre-closed
        // placeholder is normally hidden from this scan by its closed flags
        // alone, but any writer that mistakenly clears them would put the
        // row straight into the send set — texting the 08:00 placeholder
        // time nobody chose. Excluding the durable marker outright means a
        // future flag-clearing bug can never text; a real window arrival
        // clears windows_preclosed (DB sync trigger) and re-admits the row.
        .where({ windows_preclosed: false })
        .where(function () {
          this.where({ reminder_72h_sent: false }).orWhere({ reminder_24h_sent: false });
        })
        // A grouped unit move holds its members' rows (move_hold_until,
        // codex #3609 r29): quiet while held; an abandoned partial's hold
        // expires on its own and the row re-enters this scan.
        .where(function () {
          this.whereNull('move_hold_until').orWhere('move_hold_until', '<', new Date());
        })
        .whereNotExists(function () {
          this.select(1)
            .from('customers')
            .whereRaw('customers.id = appointment_reminders.customer_id')
            .whereNotNull('customers.deleted_at');
        })
        .select('*').then((rows) => planSameDayReminders(rows, now, results));

      for (const r of reminders) {
        // Live-status guard. The reminder row carries its own cancelled flag, but
        // that flag is only as good as the cancel path that should have set it.
        // Re-read the source-of-truth service status here so a job that moved to
        // a reminder-blocking state after its row was armed can never text the
        // customer. Truly terminal states self-heal the row; 'rescheduled' is a
        // pending-rebook marker, so we skip the send but leave the row armed for
        // the rebook (see status-set comments above).
        // Grouped-visit membership rides on the same guard read: NULL for
        // every ungrouped/legacy row, which keeps today's path with zero
        // additional queries (gate on or off — lifecycle seams are
        // gate-independent).
        let svcVisitId = null;
        // Quick Move "let the customer pick a day": set below from the same
        // live-status read; true only when Auto-Dispatch booked the visit
        // after the customer's pick-by deadline passed (the 72h text then
        // says so). false for every other visit.
        let bookedAfterNoPick = false;
        // callback_number_needed reminder hold (P1-C + owner ruling
        // 2026-09-25, codex round-2 finding #7): the actual hold check now
        // lives at the single send boundary, safeSendAppointment — it
        // reads scheduled_service_id/visit_id off metaExtra below (both
        // threaded through), so this cron no longer duplicates the
        // predicate here (round-2 finding #1/#3 tightened it: timestamp-
        // aware, fail-closed — a second copy here could only drift).
        if (r.scheduled_service_id) {
          const svc = await db('scheduled_services')
            .where({ id: r.scheduled_service_id })
            .first('status', 'visit_id', 'customer_confirmed', 'source_action',
              'customer_pick_by', 'last_auto_dispatch_at', 'window_start', ...require('./visit-hold').heldColumn());
          svcVisitId = svc?.visit_id || null;
          // GATE_VISIT_HOLD (owner 2026-11-27): no 72h / 24h reminder for a visit on hold. The row stays armed and nothing is
          // marked sent, so the sweep resumes on its own when the office releases the hold.
          if (require('./visit-hold').rowIsHeld(svc)) {
            logger.info(`[appt-remind] Holding reminders for ${r.scheduled_service_id} — visit on hold`);
            results.skipped++;
            continue;
          }
          bookedAfterNoPick = isBookedAfterNoPick(svc);
          const svcStatus = String(svc?.status || '').toLowerCase();
          // Owner ruling 2026-09-30: no 72h/24h reminder for a street-level
          // address hold until the office confirms — even if a reminder row
          // already exists. The row stays armed (nothing is marked sent), so it
          // fires normally once the confirm hook stamps the visit confirmed.
          // (Only an unconfirmed voice_agent-source row can be one, so nothing else pays for the lookup.)
          if (svc && svc.customer_confirmed === false && svc.source_action === 'voice_agent' && await isStreetLevelHoldVisit(r.scheduled_service_id)) {
            logger.info(`[appt-remind] Holding reminders for ${r.scheduled_service_id} — street-level address hold awaiting office confirm`);
            results.skipped++;
            continue;
          }
          if (REMINDER_BLOCKING_STATUSES.has(svcStatus)) {
            if (SELF_HEAL_TERMINAL_STATUSES.has(svcStatus)) {
              await db('appointment_reminders')
                .where({ id: r.id })
                .update({ cancelled: true, updated_at: new Date() });
            }
            logger.info(
              `[appt-remind] Skipping reminders for ${r.scheduled_service_id} — ` +
              `service status '${svcStatus}'` +
              (SELF_HEAL_TERMINAL_STATUSES.has(svcStatus) ? '; marked reminder cancelled' : ''),
            );
            results.skipped++;
            continue;
          }
        }

        const apptTime = new Date(r.appointment_time);
        const msUntil = apptTime.getTime() - now.getTime();
        const hoursUntil = msUntil / 3600000;
        const createdAt = new Date(r.created_at);
        const hoursFromBookingToAppt = (apptTime.getTime() - createdAt.getTime()) / 3600000;

        // ── 72-hour reminder ──
        // The cron runs every 15 minutes, but deploy restarts or short outages
        // can miss the exact 30-minute band. Treat any future appointment
        // inside the upper bound as due, while leaving the 24h reminder to own
        // the final day.
        if (!r.reminder_72h_sent && hoursUntil > 24.25 && hoursUntil <= 72.25) {
          const day72 = dayPlans.leadOf(r, '72h');
          const prefs = await getReminderPrefs(r.customer_id, { scheduledServiceId: r.scheduled_service_id, lend: day72.lend });
          // Unreadable (a failed read, or the visit's saved property unreadable
          // under enforcement): every value below is a fail-open default —
          // hold this tier now, row unmarked, next tick re-decides (GitHub
          // codex #4299 r6 P1).
          if (prefs.unavailable) {
            logger.warn(`[appt-remind] 72h reminder for ${r.scheduled_service_id} held: notification preferences unreadable`);
            continue;
          }
          // Email-first promotion under GATE_REMINDER_72H_EMAIL_FIRST
          // (one-time visits only; never past an unreadable prefs row or an
          // explicit Text choice) — see resolve72hChannel for the contract.
          const channel72 = await resolve72hChannel(prefs.reminder72hChannel, r.scheduled_service_id, {
            prefsUnavailable: prefs.unavailable,
            explicitChoice: prefs.reminder72hChannelExplicit,
            emailEnabled: prefs.emailEnabled,
          });
          // Skip only if the reminder is off, or it is SMS-only and the
          // customer has opted out of texts. An email/both preference still
          // sends by email even when SMS is suppressed.
          if (!prefs.serviceReminder72h || (channel72 === 'sms' && !prefs.smsEnabled)) {
            await handlePreferenceSkippedReminder({ r, svcVisitId, tier: '72h', apptTime, now, prefs, hoursFromBookingToAppt, results });
            continue;
          }

          // Skip if booked less than 72h before appointment
          if (hoursFromBookingToAppt < 72) {
            logger.info(`[appt-remind] Skipping 72h reminder for ${r.scheduled_service_id} — booked < 72h before`);
            results.skipped++;
            // Mark as sent so we don't re-check
            await db('appointment_reminders')
              .where({ id: r.id })
              .update({ reminder_72h_sent: true, reminder_72h_sent_at: new Date() });
            continue;
          }

          // Outside the send window: leave the row UNMARKED — the
          // 15-minute cron re-checks it and the reminder goes out when the
          // window opens at 8:00 AM, still days ahead of the visit. (A row
          // that ages into the 24h band overnight is owned by the 24h
          // branch on the morning tick.) Deliberately not counted as
          // skipped: nothing was decided, only deferred.
          if (reminderSendWindowHold(channel72, { smsEnabled: prefs.smsEnabled })) {
            logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} deferred — outside 8AM-8PM ET send window`);
            continue;
          }

          // Grouped stop: exactly-once per visit per tier via the
          // visit_effects claim (spec §4) — taken AFTER every skip/defer
          // check so a claim exists only when this row would actually send.
          // 'detached' (a split/move raced the scan) falls back to the
          // per-row send: over-notify, never silence.
          const vg72 = svcVisitId ? require('./visit-groups') : null;
          const claim72 = vg72
            ? await vg72.claimVisitNotification({ id: r.scheduled_service_id, visit_id: svcVisitId }, 'reminder_72h')
            : null;
          if (claim72 && claim72.state === 'taken') {
            // A sibling already sent/suppressed this tier for the visit —
            // close only our own row (appointment_time-guarded, same as the
            // preference skip: 0 rows = moved mid-scan, leave the re-arm).
            const covered72 = await db('appointment_reminders')
              .where({ id: r.id })
              .where('appointment_time', r.appointment_time)
              .update({ reminder_72h_sent: true, reminder_72h_sent_at: new Date() });
            logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} covered by visit ${svcVisitId}${covered72 === 0 ? ' — appointment moved during scan; leaving re-armed row' : ''}`);
            results.skipped++;
            continue;
          }
          if (claim72 && (claim72.state === 'in_flight' || claim72.state === 'error')) {
            // Another member is mid-send, or the claim state is unknown —
            // never send, never mark; the next 15-minute tick re-decides
            // (a stale claim reclaims after the lease).
            logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} — visit claim ${claim72.state}; row left unmarked`);
            continue;
          }
          const ownsVisit72 = Boolean(claim72 && claim72.state === 'owner');

          try {
            const { customer } = await getCustomerAndTech(r.customer_id, r.scheduled_service_id);
            if (!customer) { results.skipped++; continue; }

            // Grouped owner copy: the stop's EARLIEST arrival + every
            // member's card-hold disclosure (GH codex r1).
            const copy72 = ownsVisit72 ? await visitReminderCopyInputs(svcVisitId, r) : null;
            const apptCopy72 = copy72 ? copy72.apptTime : apptTime;
            // The grouped copy reflects the visit's CURRENT earliest slot —
            // a move that committed during the awaits above may have taken
            // it outside this tier's band (GH codex r2 P1). Release the
            // claim as retryable and leave the row unmarked: the re-armed
            // rows own the new date, under a fresh date-bearing key.
            if (copy72) {
              const hoursUntilCopy = (apptCopy72.getTime() - now.getTime()) / 3600000;
              if (!(hoursUntilCopy > 24.25 && hoursUntilCopy <= 72.25)) {
                await vg72.finalizeVisitNotification(svcVisitId, 'reminder_72h', 'retry', new Date(), claim72.token, { dedupeKey: claim72.dedupeKey });
                logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} — grouped slot moved out of the 72h band during the scan; claim released, row left unmarked`);
                continue;
              }
            }
            const day = formatDay(apptCopy72);
            const date = formatDate(apptCopy72);
            const time = formatTime(apptCopy72);

            // The visit owner texts on behalf of every sibling — the label
            // lists them all (spec §4: "appointment page lists both
            // services"); non-owners keep the exact-slot label.
            const serviceLabel = day72.label(await liveReminderServiceLabel(r, { visitId: ownsVisit72 ? svcVisitId : null, phrase: true }));
            // Self-serve reschedule deep link — one mint shared by the SMS
            // clause and the email CTA. Best-effort: null renders clean copy.
            const reschedule = await buildRescheduleLink(r.scheduled_service_id, { customerId: r.customer_id });
            // Card-hold fee policy clause (card-on-file spec Phase 1) — ''
            // for non-held bookings so the template placeholder resolves
            // clean. Lazy require: estimate-card-holds requires THIS module
            // for appointment times, so a top-level import would cycle.
            const cardHoldPolicyLine72 = copy72
              ? copy72.holdLine
              : await require('./estimate-card-holds').cardHoldReminderLine(r.scheduled_service_id);
            // GATE_DAY_ONLY_PROMISE: the whole stop is promised only the day, or none of it (the stop's earliest slot
            // decides the cutoff; one ineligible member means window copy). Gate off: false, nothing read.
            const day72State = { dayOnly: await dayOnlyForSend({ id: r.scheduled_service_id, startAt: apptCopy72, reminder24hEnabled: reminder24hWillSend(prefs) }) };
            // smsOutcome carries a provider-handoff QUIET_HOURS_HOLD (the
            // pre-check above passed at 19:59, the clock crossed 20:00
            // mid-flight) back out so the hold defers instead of marking.
            // Lease renewal at the provider boundary (tracker-path parity,
            // pre-push codex P1): the prep above (customer, label, links)
            // can eat the lease — a reclaim replaced our token, so sending
            // now would duplicate. Renew-or-abstain, row left unmarked.
            if (ownsVisit72 && !(await vg72.renewNotificationLease(svcVisitId, 'reminder_72h', claim72.token, { dedupeKey: claim72.dedupeKey }))) {
              logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} — visit claim lease lost before send; row left unmarked`);
              continue;
            }
            const smsOutcome72 = {};
            // Filled at the render below; defaults to the base row's key.
            const reminder72Meta = { templateKey: 'reminder_72h' };
            const reached72 = await withReminderSendFence(r, '72h', async () => (await dayPlanGone(day72, smsOutcome72)) ? false : deliverAppointmentNotice({
              channel: channel72,
              lentHome: Boolean(day72.lend),
              kind: '72h',
              customerId: r.customer_id,
              scheduledServiceId: r.scheduled_service_id,
              apptTime: apptCopy72,
              cardHoldNote: copy72 ? copy72.holdNote : null,
              emailIdempotencyKey: ownsVisit72 ? visitReminderEmailKey('72h', claim72.dedupeKey) : null,
              serviceLabel,
              rescheduleUrl: reschedule.url,
              smsOutcome: smsOutcome72,
              dayState: day72State,
              // callback_number_needed hold (P1-C + owner ruling
              // 2026-09-25, codex round-2 finding #7): the SMS leg is
              // gated at the single send boundary now — safeSendAppointment
              // reads metaExtra.scheduled_service_id/visit_id and returns a
              // plain (non-"held") false while the hold is active, so
              // deliverAppointmentNotice's normal "SMS unreachable → email
              // fallback" path runs (same as any other undeliverable-text
              // case), reaching the customer by email instead of the
              // disclaimed ANI. Only when the email leg ALSO fails (no
              // address on file) does this genuinely go unreached —
              // deliverAppointmentEmailFallback's own alertNoReachableChannel
              // covers that, alongside the crm_notes stamp written when the
              // customer record was created (extraction-compat.js's
              // callerIdDisclaimedNoteText). visit_id carries the grouped
              // occurrence (finding #5): a pre-existing sibling can be the
              // notification OWNER while the call-created row carries the
              // hold, so the boundary checks every member of the group, not
              // just this one scheduled_service_id.
              smsAttempt: () => safeSendAppointment(customer, prefs.raw, async (contact) => {
                const firstName = firstNameFrom(contact.name) || customer?.first_name || 'there';
                const rendered72 = await render72hReminder({
                  noPick: bookedAfterNoPick,
                  vars: { first_name: firstName, service_type: serviceLabel, day, date, time, window: day72.window(formatArrivalWindow(apptCopy72)), reschedule_line: reschedule.line, card_hold_policy_line: cardHoldPolicyLine72 },
                  rescheduleUrl: reschedule.url,
                  context: { workflow: 'appointment_reminder_72h', entity_type: 'scheduled_service', entity_id: r.scheduled_service_id },
                  dayOnly: day72State.dayOnly,
                  pageLine: day72.pageLine,
                });
                // Read by safeSendAppointment after this render (24h twin):
                // the row that actually rendered, base or no-pick.
                reminder72Meta.templateKey = rendered72.templateKey;
                noteDayRender(reminder72Meta, day72State, rendered72);
                day72.stamp(reminder72Meta, rendered72.body);
                return rendered72.body;
              }, 'reminder_72h', 'appointment_reminder_72h', Object.assign(reminder72Meta, { scheduled_service_id: r.scheduled_service_id, visit_id: svcVisitId, rendered_slot_ms: apptCopy72 ? apptCopy72.getTime() : undefined, notificationEventKey: ownsVisit72 ? claim72.dedupeKey : undefined }), { sendOutcome: smsOutcome72, expectedChannel: channel72, preDispatchCheck: day72.preDispatchCheck }),
            }));
            if (reached72 === null) smsOutcome72.blockedCode = 'MOVE_HOLD';
            await day72.settle(smsOutcome72, reached72);

            // Boundary hold — leave the row UNMARKED, same as the pre-check
            // defer: the 15-minute cron re-selects it and the reminder goes
            // out at 8:00 AM, still days ahead of the visit.
            if (!reached72 && ['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'].includes(smsOutcome72.blockedCode)) {
              // Release the visit claim as retryable (effect → failed) so
              // the next tick reclaims immediately instead of waiting out
              // the lease; the row itself stays unmarked, as today.
              if (ownsVisit72) await vg72.finalizeVisitNotification(svcVisitId, 'reminder_72h', 'retry', new Date(), claim72.token, { dedupeKey: claim72.dedupeKey });
              logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} held at the send-window boundary — deferred, row left unmarked`);
              continue;
            }

            // Advance the visit ledger with the actual outcome before the
            // per-row flag. A finalize failure after a REAL send leaves the
            // effect `claimed` and reclaimable — close every member row as
            // the durable sent state instead (pre-push codex P1). A failed
            // finalize on a suppressed outcome needs no fallback: a
            // lease-expiry resend sends once, never silences. A successful
            // FALLBACK EMAIL is a real delivery too (GH codex r2 P1).
            const delivered72 = reached72 || smsOutcome72.fallbackEmailOk === true;
            // Retryable provider failure with no delivery on either channel
            // (Twilio 429/5xx/timeout — GH codex r6 P1): the grouped visit
            // made its ONE attempt through this owner, so a terminal
            // `suppressed` would silence every member for a blip that the
            // ungrouped path survives by each row's own attempt. Release
            // the claim as retryable and leave the row unmarked — the next
            // tick reclaims and tries again (no-channel alert is 24h-deduped).
            if (ownsVisit72 && !delivered72 && smsOutcome72.retryable === true) {
              await vg72.finalizeVisitNotification(svcVisitId, 'reminder_72h', 'retry', new Date(), claim72.token, { dedupeKey: claim72.dedupeKey });
              logger.info(`[appt-remind] 72h reminder for ${r.scheduled_service_id} — retryable provider failure on the grouped send; claim released, row left unmarked`);
              continue;
            }
            if (ownsVisit72) {
              await vg72.finalizeVisitNotification(svcVisitId, 'reminder_72h', delivered72 ? 'sent' : 'suppressed', new Date(), claim72.token, { dedupeKey: claim72.dedupeKey });
              // After a delivery, every member row of the claimed occurrence
              // closes now — see closeVisitTierRows (finalize-failure
              // durability + the split-before-own-iteration resend).
              if (delivered72) {
                await closeVisitTierRows(svcVisitId, 'reminder_72h_sent', 'reminder_72h_sent_at', { occurrenceDate: claim72.dedupeKey.slice(claim72.dedupeKey.lastIndexOf(':') + 1) });
              }
            }

            // Guard on appointment_time: a concurrent move re-arms this row
            // (DB sync trigger / handleReschedule) with the NEW time — an
            // unguarded update by id would stomp that re-arm and silently
            // close the new slot's reminder. 0 rows matched = the row moved
            // out from under us; skip the sent bookkeeping (the re-armed row
            // owns the new state).
            const flagged72 = await db('appointment_reminders')
              .where({ id: r.id })
              .where('appointment_time', r.appointment_time)
              .update({ reminder_72h_sent: true, reminder_72h_sent_at: new Date() });

            if (flagged72 === 0) {
              logger.info(`[appt-remind] 72h flag skipped for ${r.scheduled_service_id} — appointment moved during send; leaving re-armed row`);
            } else {
              results.sent72h++;
              logger.info(`[appt-remind] 72h reminder sent for customer ${r.customer_id} - ${r.service_type}`);
            }
          } catch (err) {
            results.errors++;
            logger.error(`[appt-remind] 72h reminder failed for ${r.scheduled_service_id}: ${err.message}`);
          }
        }

        // ── 24-hour reminder ──
        // While the gate is on, the 24-hour pass leaves a call-booked reminder row alone for its first 10 minutes, so it cannot
        // send while the booking text is in flight (holdFreshCallBookedRow). Text and email legs share this branch.
        if (!r.reminder_24h_sent && hoursUntil > 0 && hoursUntil <= 24.25 && !holdFreshCallBookedRow(r, now)) {
          const day24 = dayPlans.leadOf(r, '24h');
          const prefs = await getReminderPrefs(r.customer_id, { scheduledServiceId: r.scheduled_service_id, lend: day24.lend });
          if (prefs.unavailable) {
            logger.warn(`[appt-remind] 24h reminder for ${r.scheduled_service_id} held: notification preferences unreadable`);
            continue;
          }
          const channel24 = resolve24hChannelForPrefs(prefs);
          // Skip only if the reminder is off, or it is SMS-only and the
          // customer has opted out of texts. An email/both preference still
          // sends by email even when SMS is suppressed.
          if (!reminder24hWillSend(prefs)) {
            await handlePreferenceSkippedReminder({ r, svcVisitId, tier: '24h', apptTime, now, prefs, hoursFromBookingToAppt: null, results });
            continue;
          }

          const apptDateET = etDateString(apptTime);
          const tomorrowET = etDateString(addETDays(now, 1));
          if (apptDateET !== tomorrowET) {
            logger.info(`[appt-remind] Skipping 24h reminder for ${r.scheduled_service_id} — appointment is not tomorrow in ET`);
            results.skipped++;
            await db('appointment_reminders')
              .where({ id: r.id })
              .update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date() });
            continue;
          }

          // Outside the send window (owner ruling 2026-08-07): an EVENING
          // hold's deferred send would land on the visit's own day — an
          // 8:00 AM text for that morning's appointment reminds nobody, so
          // close the reminder. A PRE-OPENING hold (e.g. a 7:45 AM restart
          // draining backlog) is different: the window opens later TODAY,
          // still a full day before tomorrow's visit — defer like the 72h
          // leg instead of burning the reminder. Same appointment_time-
          // guarded close as the preference skip so a concurrent move's
          // re-arm is never stomped.
          if (reminderSendWindowHold(channel24, { smsEnabled: prefs.smsEnabled })) {
            const { nextSendWindowOpenET } = require('./messaging/send-window');
            if (etDateString(nextSendWindowOpenET(now)) < apptDateET) {
              logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} deferred — outside 8AM-8PM ET send window, window reopens before the visit day`);
              continue;
            }
            // 'both' channel: the SKIP ruling applies to the SMS leg (a
            // deferred text would land on the visit's own day), but the
            // customer's requested EMAIL is not subject to the SMS window —
            // deliver it now so closing the row drops one leg, not both.
            // Best-effort + idempotent per occurrence; an email failure
            // still closes (same as the SMS-only skip, where nothing sends).
            if (['both', 'push'].includes(channel24)) {
              // Grouped stop: the email leg is a customer send too — one
              // per visit via the same reminder_24h claim.
              const vgNight = svcVisitId ? require('./visit-groups') : null;
              const nightClaim = vgNight
                ? await vgNight.claimVisitNotification({ id: r.scheduled_service_id, visit_id: svcVisitId }, 'reminder_24h')
                : null;
              if (nightClaim && (nightClaim.state === 'in_flight' || nightClaim.state === 'error')) {
                logger.info(`[appt-remind] 24h night-skip email for ${r.scheduled_service_id} — visit claim ${nightClaim.state}; row left unmarked`);
                continue;
              }
              if (nightClaim && nightClaim.state === 'taken') {
                logger.info(`[appt-remind] 24h night-skip email for ${r.scheduled_service_id} covered by visit ${svcVisitId}`);
              } else {
                const ownsNight = Boolean(nightClaim && nightClaim.state === 'owner');
                const nightLabel = await liveReminderServiceLabel(r, { visitId: ownsNight ? svcVisitId : null, phrase: true });
                const nightCopy = ownsNight ? await visitReminderCopyInputs(svcVisitId, r) : null;
                // Tier recheck on the grouped copy (GH codex r3 P1): a
                // move committed during the awaits above may have taken
                // the visit off tomorrow — sending now would finalize the
                // NEW date's effect and silence the correctly timed
                // reminder when it actually comes due.
                if (nightCopy && etDateString(nightCopy.apptTime) !== tomorrowET) {
                  await vgNight.finalizeVisitNotification(svcVisitId, 'reminder_24h', 'retry', new Date(), nightClaim.token, { dedupeKey: nightClaim.dedupeKey });
                  logger.info(`[appt-remind] 24h night-skip email for ${r.scheduled_service_id} — grouped slot moved off tomorrow during the scan; claim released, row left unmarked`);
                  continue;
                }
                // Lease renewal AFTER all copy prep, immediately before the
                // provider call — see the 72h twin (and codex P1: prep
                // reads must not eat the lease after renewal).
                if (ownsNight && !(await vgNight.renewNotificationLease(svcVisitId, 'reminder_24h', nightClaim.token, { dedupeKey: nightClaim.dedupeKey }))) {
                  logger.info(`[appt-remind] 24h night-skip email for ${r.scheduled_service_id} — visit claim lease lost before send; row left unmarked`);
                  continue;
                }
                const emailRes = await withReminderSendFence(r, '24h', async () => {
                  const check = await recheckFenced24hChannel(r, prefs, channel24, { nightSkip: true });
                  if (check.held) return { held: true, reason: check.reason };
                  return sendAppointmentNoticeEmail({
                    kind: '24h',
                    requestedChannel: check.channel,
                    customerId: r.customer_id,
                    scheduledServiceId: r.scheduled_service_id,
                    apptTime: nightCopy ? nightCopy.apptTime : apptTime,
                    serviceLabel: nightLabel,
                    cardHoldNote: nightCopy ? nightCopy.holdNote : null,
                    emailIdempotencyKey: ownsNight ? visitReminderEmailKey('24h', nightClaim.dedupeKey) : null, ...optedOutHolderFallbackArg(check.promoted),
                  });
                }, { extraLockCustomerId: prefs.primaryCustomerId }) ?? { held: true };
                // A move or preference hold at the email handoff is a
                // deferral: finalizing it terminally would mark the whole
                // visit's only deliverable leg taken. Release the claim as
                // retryable, leave the row unmarked, let the post-move
                // scan re-decide.
                if (emailRes?.held) {
                  if (ownsNight) await vgNight.finalizeVisitNotification(svcVisitId, 'reminder_24h', 'retry', new Date(), nightClaim.token, { dedupeKey: nightClaim.dedupeKey });
                  logger.info(`[appt-remind] 24h night-skip email for ${r.scheduled_service_id} held at delivery (${emailRes.reason || 'move_hold'}) — claim released, row left unmarked`);
                  continue;
                }
                if (ownsNight) {
                  await vgNight.finalizeVisitNotification(svcVisitId, 'reminder_24h', emailRes?.ok ? 'sent' : 'suppressed', new Date(), nightClaim.token, { dedupeKey: nightClaim.dedupeKey });
                  // Every member row closes after the delivery — see the
                  // 24h twin / closeVisitTierRows.
                  if (emailRes?.ok) {
                    await closeVisitTierRows(svcVisitId, 'reminder_24h_sent', 'reminder_24h_sent_at', { occurrenceDate: nightClaim.dedupeKey.slice(nightClaim.dedupeKey.lastIndexOf(':') + 1) });
                  }
                }
                logger.info(`[appt-remind] 24h night skip for ${r.scheduled_service_id} — email leg ${emailRes?.ok ? 'sent' : `not sent (${emailRes?.reason || emailRes?.error || 'unknown'})`} before close`);
              }
            }
            const closedWindow24 = await db('appointment_reminders')
              .where({ id: r.id })
              .where('appointment_time', r.appointment_time)
              .update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date() });
            if (closedWindow24 === 0) {
              logger.info(`[appt-remind] 24h send-window close skipped for ${r.scheduled_service_id} — appointment moved during scan; leaving re-armed row`);
            } else {
              logger.info(`[appt-remind] Skipping 24h reminder for ${r.scheduled_service_id} — outside 8AM-8PM ET send window; a deferred send would land on the visit day`);
              results.skipped++;
            }
            continue;
          }

          // Grouped stop: exactly-once per visit per tier — see the 72h twin.
          const vg24 = svcVisitId ? require('./visit-groups') : null;
          const claim24 = vg24
            ? await vg24.claimVisitNotification({ id: r.scheduled_service_id, visit_id: svcVisitId }, 'reminder_24h')
            : null;
          if (claim24 && claim24.state === 'taken') {
            const covered24 = await db('appointment_reminders')
              .where({ id: r.id })
              .where('appointment_time', r.appointment_time)
              .update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date() });
            logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} covered by visit ${svcVisitId}${covered24 === 0 ? ' — appointment moved during scan; leaving re-armed row' : ''}`);
            results.skipped++;
            continue;
          }
          if (claim24 && (claim24.state === 'in_flight' || claim24.state === 'error')) {
            logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} — visit claim ${claim24.state}; row left unmarked`);
            continue;
          }
          const ownsVisit24 = Boolean(claim24 && claim24.state === 'owner');

          try {
            const { customer } = await getCustomerAndTech(r.customer_id, r.scheduled_service_id);
            if (!customer) { results.skipped++; continue; }

            // Grouped owner copy — see the 72h twin (GH codex r1).
            const copy24 = ownsVisit24 ? await visitReminderCopyInputs(svcVisitId, r) : null;
            const apptCopy24 = copy24 ? copy24.apptTime : apptTime;
            // Tier recheck on the grouped copy — see the 72h twin.
            if (copy24 && etDateString(apptCopy24) !== tomorrowET) {
              await vg24.finalizeVisitNotification(svcVisitId, 'reminder_24h', 'retry', new Date(), claim24.token, { dedupeKey: claim24.dedupeKey });
              logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} — grouped slot moved off tomorrow during the scan; claim released, row left unmarked`);
              continue;
            }
            const [time, window] = [formatTime(apptCopy24), day24.window(formatArrivalWindow(apptCopy24))];

            const serviceLabel = day24.label(await liveReminderServiceLabel(r, { visitId: ownsVisit24 ? svcVisitId : null, phrase: true }));
            // Self-serve reschedule deep link — one mint shared by the SMS
            // clause and the email CTA. Best-effort: null renders clean copy.
            const reschedule = await buildRescheduleLink(r.scheduled_service_id, { customerId: r.customer_id });
            // Card-hold fee policy clause — see the 72h twin above.
            const cardHoldPolicyLine24 = copy24
              ? copy24.holdLine
              : await require('./estimate-card-holds').cardHoldReminderLine(r.scheduled_service_id);
            // smsOutcome carries a provider-handoff QUIET_HOURS_HOLD back
            // out — see the 72h twin above.
            // Lease renewal at the provider boundary — see the 72h twin.
            if (ownsVisit24 && !(await vg24.renewNotificationLease(svcVisitId, 'reminder_24h', claim24.token, { dedupeKey: claim24.dedupeKey }))) {
              logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} — visit claim lease lost before send; row left unmarked`);
              continue;
            }
            const smsOutcome24 = {};
            // Filled at the call below; the render adds templateKey before the send.
            const reminder24Meta = {};
            // GATE_LAWN_PREVISIT_LINE: the lawn sentence, read once for the visit and only when an SMS actually renders.
            let lawnLine24;
            const reached24 = await withReminderSendFence(r, '24h', async () => {
              if (await dayPlanGone(day24, smsOutcome24)) return false;
              const check = await recheckFenced24hChannel(r, prefs, channel24, { lend: day24.lend });
              if (check.held) { smsOutcome24.blockedCode = 'REMINDER_PREFERENCES_HOLD'; return false; }
              return deliverAppointmentNotice({
                channel: check.channel,
                lentHome: Boolean(day24.lend),
                kind: '24h',
                customerId: r.customer_id,
                scheduledServiceId: r.scheduled_service_id,
                apptTime: apptCopy24,
                cardHoldNote: copy24 ? copy24.holdNote : null,
                emailIdempotencyKey: ownsVisit24 ? visitReminderEmailKey('24h', claim24.dedupeKey) : null, ...optedOutHolderFallbackArg(check.promoted),
                serviceLabel,
                rescheduleUrl: reschedule.url,
                // callback_number_needed hold (P1-C + owner ruling
                // 2026-09-25, codex round-2 finding #7) — see the 72h twin
                // above: gated at the safeSendAppointment boundary now, which
                // returns a plain false and lets the normal email fallback
                // run instead of deferring. visit_id carries the grouped
                // occurrence (finding #5).
                smsAttempt: () => safeSendAppointment(customer, check.rawPrefs, async (contact) => {
                  const firstName = firstNameFrom(contact.name) || customer?.first_name || 'there';
                  const ladder = {};
                  if (lawnLine24 === undefined) {
                    lawnLine24 = await lawnLineForDay(r, day24, apptCopy24);
                  }
                  const lawnBody24 = lawnLine24 ? await renderLawn24hReminder({ lawnLine: lawnLine24, firstName, serviceLabel, time, window, appointmentLink: () => appointmentLinkFor(r, day24), rescheduleLine: reschedule.line, cardHoldPolicyLine: cardHoldPolicyLine24, scheduledServiceId: r.scheduled_service_id, ladder }) : null;
                  if (lawnBody24) {
                    reminder24Meta.templateKey = ladder.templateKey;
                    day24.stamp(reminder24Meta, lawnBody24);
                    return lawnBody24;
                  }
                  const rendered24 = await renderAppointmentPageTemplate(
                    'reminder_24h',
                    // v2: the page carries the detail — body keeps the arrival
                    // window + fee disclosure and hands off to the link.
                    // BOTH var sets carry {window} AND {time}: getTemplate
                    // suppresses the whole SMS on an unresolved placeholder,
                    // and this render must survive either body shape (v2 or
                    // legacy) plus an admin edit that reintroduces {time}.
                    async () => {
                      const appointment24 = await appointmentLinkFor(r, day24);
                      return { first_name: firstName, service_type: serviceLabel, time, window, appointment_line: appointment24.line, card_hold_policy_line: cardHoldPolicyLine24 };
                    },
                    { first_name: firstName, service_type: serviceLabel, time, window, reschedule_line: reschedule.line, card_hold_policy_line: cardHoldPolicyLine24 },
                    { workflow: 'appointment_reminder_24h', entity_type: 'scheduled_service', entity_id: r.scheduled_service_id },
                    ladder,
                  );
                  // Read by safeSendAppointment after this render (see the
                  // confirmation twin): the row that rendered, v2 or base.
                  if (ladder.templateKey) reminder24Meta.templateKey = ladder.templateKey;
                  day24.stamp(reminder24Meta, rendered24);
                  return rendered24;
                }, 'appointment_reminder', 'appointment_reminder_24h', Object.assign(reminder24Meta, { scheduled_service_id: r.scheduled_service_id, visit_id: svcVisitId, rendered_slot_ms: apptCopy24 ? apptCopy24.getTime() : undefined, notificationEventKey: ownsVisit24 ? claim24.dedupeKey : undefined }), { sendOutcome: smsOutcome24, expectedChannel: check.channel, preDispatchCheck: day24.preDispatchCheck }),
                smsOutcome: smsOutcome24,
              });
            }, { extraLockCustomerId: prefs.primaryCustomerId });
            if (reached24 === null) smsOutcome24.blockedCode = 'MOVE_HOLD';
            await day24.settle(smsOutcome24, reached24);

            // Boundary hold — leave the row UNMARKED and let the next
            // 15-minute tick re-decide: its pre-check above applies the
            // owner's ruling (defer when the window reopens before the
            // visit day, otherwise skip+close), which this mid-flight
            // point must not re-implement.
            if (!reached24 && ['QUIET_HOURS_HOLD', 'MOVE_HOLD', 'PUSH_IN_FLIGHT', 'REMINDER_PREFERENCES_HOLD'].includes(smsOutcome24.blockedCode)) {
              // Release the visit claim as retryable — see the 72h twin.
              if (ownsVisit24) await vg24.finalizeVisitNotification(svcVisitId, 'reminder_24h', 'retry', new Date(), claim24.token, { dedupeKey: claim24.dedupeKey });
              logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} held at the send-window boundary — deferred to the next scan's window ruling`);
              continue;
            }

            // Advance the visit ledger before the per-row flag; a failed
            // finalize after a real send closes every member row as the
            // durable sent state; a successful fallback email counts as a
            // real delivery — see the 72h twin.
            const delivered24 = reached24 || smsOutcome24.fallbackEmailOk === true;
            // Retryable provider failure, no delivery — see the 72h twin.
            if (ownsVisit24 && !delivered24 && smsOutcome24.retryable === true) {
              await vg24.finalizeVisitNotification(svcVisitId, 'reminder_24h', 'retry', new Date(), claim24.token, { dedupeKey: claim24.dedupeKey });
              logger.info(`[appt-remind] 24h reminder for ${r.scheduled_service_id} — retryable provider failure on the grouped send; claim released, row left unmarked`);
              continue;
            }
            if (ownsVisit24) {
              await vg24.finalizeVisitNotification(svcVisitId, 'reminder_24h', delivered24 ? 'sent' : 'suppressed', new Date(), claim24.token, { dedupeKey: claim24.dedupeKey });
              if (delivered24) {
                await closeVisitTierRows(svcVisitId, 'reminder_24h_sent', 'reminder_24h_sent_at', { occurrenceDate: claim24.dedupeKey.slice(claim24.dedupeKey.lastIndexOf(':') + 1) });
              }
            }

            // Same appointment_time guard as the 72h flag above — a
            // concurrent move re-armed this row for its new time; don't
            // stomp that re-arm after sending for the old one.
            const flagged24 = await db('appointment_reminders')
              .where({ id: r.id })
              .where('appointment_time', r.appointment_time)
              .update({ reminder_24h_sent: true, reminder_24h_sent_at: new Date() });

            if (flagged24 === 0) {
              logger.info(`[appt-remind] 24h flag skipped for ${r.scheduled_service_id} — appointment moved during send; leaving re-armed row`);
            } else {
              results.sent24h++;
              logger.info(`[appt-remind] 24h reminder sent for customer ${r.customer_id} - ${r.service_type}`);
            }
          } catch (err) {
            results.errors++;
            logger.error(`[appt-remind] 24h reminder failed for ${r.scheduled_service_id}: ${err.message}`);
          }
        }
      }
    } catch (err) {
      logger.error(`[appt-remind] checkAndSendReminders failed: ${err.message}`);
      results.errors++;
      // The cron body throws on this flag after its later steps have run, so
      // job_health records the failed scan.
      results.scanFailed = true;
    }

    if (results.sent72h > 0 || results.sent24h > 0) {
      logger.info(`[appt-remind] Reminder run: 72h=${results.sent72h}, 24h=${results.sent24h}, skipped=${results.skipped}, errors=${results.errors}`);
    }

    return results;
  },

  /**
   * Async delivery-failure fallback. Called from the Twilio status webhook when an
   * outbound SMS comes back undelivered/failed. If it was an appointment text we
   * cover (confirmation / 72h / 24h / en-route), learn the landline on carrier
   * 30006 so future texts route to email at send time, and — for confirmation /
   * 72h / 24h — send the email version now so the customer still gets the notice.
   *
   * En-route notices are intentionally NOT re-sent by email after the fact (a late
   * ETA is stale/misleading); we only learn the landline. Best-effort; never throws.
   */
  async handleUndeliveredSms({ sid, status, errorCode, to } = {}) {
    try {
      if (!sid) return;
      const audit = await db('messaging_audit_log')
        .where({ provider_message_id: sid })
        .orderBy('created_at', 'desc')
        .first();
      if (!audit || audit.channel !== 'sms') return;

      const kind = bouncedNoticeKind(audit);
      if (!kind) return; // not an appointment message this fallback covers

      const customerId = audit.customer_id;
      if (!customerId) { await handleCustomerlessBounce(kind, audit); return; }

      const customer = await db('customers').where({ id: customerId }).first().catch(() => null);
      if (!customer) return;

      const scheduledServiceId = audit.metadata?.scheduled_service_id || null;
      // A bounce of a visit-only recipient's text (call-visit-recipient.js) is that person's, never the holder's: no
      // landline cache, no account email, no alert.
      if (audit.metadata?.appointment_contact_role === require('./call-visit-recipient').ROLE) return;
      const primaryDigits = lastTenDigits(customer.phone);
      const targetDigits = lastTenDigits(to);

      // We deliberately do NOT suppress the email when another sibling SMS "looks
      // accepted". Twilio acceptance (sent_at) is not delivery, and the status
      // webhook updates sms_log — not messaging_audit_log — so a sibling row can
      // look accepted while it too bounced; inferring cross-channel delivery from a
      // single callback is unreliable and previously dropped real notices. Instead
      // we always attempt the email on a covered appointment bounce and rely on the
      // per-occurrence email idempotency key to prevent a genuine duplicate. Worst
      // case is a benign extra email when the customer already got the text —
      // acceptable for a "we couldn't reach you by text" notice.

      // Carrier 30006 = "landline or unreachable carrier" — learn it (primary
      // phone only) so future appointment texts skip SMS and go straight to email
      // at send time.
      if (String(errorCode) === '30006' && primaryDigits && primaryDigits === targetDigits && customer.line_type !== 'landline') {
        // Freshness gate (codex #3495): a delayed 30006 whose send predates
        // a newer clearance (START) is stale evidence — same rule as the
        // suppression store. Undatable bounces defer to any standing
        // clearance; only a provably fresh verdict may cache the landline.
        // Unreadable freshness FAILS CLOSED: a newer START has already run,
        // so a landline cached after it has no clearing event left — the
        // customer would stay email-only indefinitely on a guess.
        // Send time uses the same canonical adjustment as the suppression
        // store (codex #3495 r15): pre-handoff-stamped rows are trusted
        // as-is; UNSTAMPED legacy rows log after messages.create() returns,
        // so they get the seconds-scale shave — a START whose clearance
        // raced the log insert must still read as newer than the send.
        // Check and cache-write run in ONE transaction under the SAME
        // per-phone advisory lock the START handler and 21610 recorders
        // take (hook P1): checked unlocked, a concurrent START could NULL
        // line_type on its own connection while its tombstone was still
        // uncommitted — this handler would then read the pre-START
        // suppression state and re-cache the landline AFTER the clear,
        // blocking appointment SMS despite the explicit opt-in. Under the
        // lock we either commit before START (whose clear then NULLs our
        // write) or wait and see its committed tombstone (stale ⇒ no write).
        let cacheVerdict = 'fresh';
        try {
          const { hasPreHandoffStamp } = require('./messaging/suppression-ownership');
          const { _internals: { normalizeE164: normalizeSuppressionPhone } } = require('./messaging/landline-suppression');
          const SEND_RACE_GRACE_MS = 5 * 1000;
          // Lock key must match the START handler's (normalizeE164(From) || From).
          const supPhone = normalizeSuppressionPhone(to) || String(to || '');
          await db.transaction(async (trx) => {
            await trx.raw("SELECT pg_advisory_xact_lock(hashtext('twilio_21610'), hashtext(?::text))", [supPhone]);
            const bounceLog = sid ? await trx('sms_log').where({ twilio_sid: sid }).first('created_at', 'metadata') : null;
            const sentAtFloor = bounceLog?.created_at
              ? new Date(new Date(bounceLog.created_at).getTime() - (hasPreHandoffStamp(bounceLog) ? 0 : SEND_RACE_GRACE_MS))
              : null;
            const supRow = supPhone
              ? await trx('messaging_suppression').where({ phone: supPhone }).first('active', 'cleared_at')
              : null;
            const stale = !!(supRow && supRow.active === false && supRow.cleared_at
              && (!sentAtFloor || new Date(supRow.cleared_at) > sentAtFloor));
            if (stale) { cacheVerdict = 'stale'; return; }
            await trx('customers').where({ id: customerId }).update({ line_type: 'landline' });
          });
        } catch { cacheVerdict = 'unknown'; }
        if (cacheVerdict === 'fresh') {
          logger.info(`[appt-remind] Cached customer ${customerId} primary phone as landline (Twilio 30006)`);
        } else {
          logger.info(`[appt-remind] 30006 for customer ${customerId} ${cacheVerdict === 'stale' ? 'predates a newer opt-in clearance' : 'has unreadable callback freshness'} — line_type cache untouched`);
        }
        // Either way fall through: the SMS itself was still undelivered, so
        // the covered kinds below still owe the customer the email version.
      }

      // A reschedule or cancellation text (GATE_MOVE_NOTICE_EMAIL): its own
      // email, built from the bounced text (deliverBouncedMoveNoticeEmail).
      if (Object.hasOwn(MOVE_NOTICE_SENDERS, kind)) {
        await deliverBouncedMoveNoticeEmail({ kind, audit, customerId, scheduledServiceId });
        return;
      }

      if (kind === 'en_route' || kind === 'multihour_hold') {
        await handleTerminalBouncedNotice({ kind, audit, customer, customerId, scheduledServiceId });
        return;
      }

      await recoverBouncedReminderEmail({ audit, kind, customerId, scheduledServiceId });
    } catch (err) {
      logger.error(`[appt-remind] handleUndeliveredSms failed: ${err.message}`);
    }
  },

  /**
   * Handle appointment reschedule — reset reminder flags and notify customer.
   */
  /**
   * THE verified cohort release for a retained unit-move hold (codex #3609
   * on-merge r2 — one mechanism, shared by handleReschedule's post-sync
   * finalizer AND the canonical assignment writer's post-commit repair
   * path). Releases the WHOLE token cohort only when its live services
   * form ONE quiet stop (one date, one technician, connected windows, no
   * rescheduled member) and every referenced service_visits parent is
   * OPEN and agrees with the children's date + earliest start. Best-effort
   * — failure keeps the rows quiet until the TTL, the safe direction.
   * Returns true when a release happened.
   */
  async releaseMoveHoldIfRepaired(scheduledServiceId) {
    if (!scheduledServiceId) return false;
    try {
      // ATOMIC under the visit stop lock + row locks (codex on-merge r3):
      // separate validation/update queries allowed drift between the
      // verification and the release — the whole verdict and the token
      // clear run in one transaction, serialized against movers.
      return await db.transaction(async (t) => {
        const vg = require('./visit-groups');
        await vg.lockStopForRow(t, scheduledServiceId);
        const record = await t('appointment_reminders')
          .where({ scheduled_service_id: scheduledServiceId })
          .first('move_hold_until', 'move_hold_token');
        if (!record || !record.move_hold_token || !record.move_hold_until) return false;
        if (new Date(record.move_hold_until).getTime() <= Date.now()) return false;
        const dayOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
        const hm = (v) => (v ? String(v).slice(0, 5) : null);
        const cohort = await t('appointment_reminders as ar')
          .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
          .where({ 'ar.move_hold_token': record.move_hold_token })
          .forUpdate('ar')
          .select('ss.status', 'ss.scheduled_date', 'ss.window_start', 'ss.window_end', 'ss.technician_id', 'ss.visit_id');
        const pendingRebook = cohort.some((r) => String(r.status || '').toLowerCase() === 'rescheduled');
        const liveRows = cohort.filter((r) => !['completed', 'cancelled', 'skipped', 'no_show'].includes(String(r.status || '').toLowerCase()));
        let oneStop = !pendingRebook && (liveRows.length < 2 || (
          new Set(liveRows.map((r) => dayOf(r.scheduled_date))).size === 1
          && new Set(liveRows.map((r) => String(r.technician_id || ''))).size === 1
          && require('./visit-groups').windowedMembersConnected(liveRows)
        ));
        // COMPLETE parent tuple (codex on-merge r3): status, date, start,
        // END and TECHNICIAN — a failed retarget that only diverged on
        // window_end or technician_id must keep the hold.
        if (oneStop) {
          const parentIds = [...new Set(liveRows.filter((r) => r.visit_id).map((r) => String(r.visit_id)))];
          for (const vid of parentIds) {
            const parent = await t('service_visits').where({ id: vid }).first('status', 'scheduled_date', 'window_start', 'window_end', 'technician_id');
            const members = liveRows.filter((r) => String(r.visit_id || '') === vid);
            const childDate = dayOf(members[0].scheduled_date);
            const starts = members.map((r) => hm(r.window_start)).filter(Boolean).sort();
            const ends = members.map((r) => hm(r.window_end)).filter(Boolean).sort();
            const childTechs = [...new Set(members.map((r) => String(r.technician_id || '')))];
            if (!parent || String(parent.status) !== 'open'
              || dayOf(parent.scheduled_date) !== childDate
              || (starts.length && hm(parent.window_start) !== starts[0])
              || (ends.length ? hm(parent.window_end) !== ends[ends.length - 1] : parent.window_end !== null && hm(parent.window_end) !== null)
              || (childTechs.length === 1 && String(parent.technician_id || '') !== childTechs[0])) {
              oneStop = false;
              break;
            }
          }
        }
        if (!oneStop) {
          logger.info(`[appt-remind] retained move hold kept for ${scheduledServiceId} — its cohort does not yet form one repaired stop`);
          return false;
        }
        const released = await t('appointment_reminders')
          .where({ move_hold_token: record.move_hold_token })
          .update({ move_hold_until: null, move_hold_token: null, updated_at: new Date() });
        if (released > 0) {
          logger.info(`[appt-remind] released the retained move hold on ${released} row(s) of ${scheduledServiceId}'s repaired cohort`);
        }
        return released > 0;
      });
    } catch (holdErr) {
      // VISIT_STOP_MOVED / deadlocks / read failures: keep the hold — the
      // next sync, an assignment repair, or the TTL finishes the job.
      logger.warn(`[appt-remind] retained move-hold release skipped for ${scheduledServiceId}: ${holdErr.message}`);
      return false;
    }
  },

  async handleReschedule(scheduledServiceId, newTime, options = {}) {
    try {
      const sendNotification = options.sendNotification !== false;
      // Callers that send their own reschedule notice off this path (the
      // dispatch route renders + sends, then calls markRescheduleNoticeSent)
      // pass coverDueWindows:true so we cover any already-due window now —
      // see the covered-flags comment below.
      const coverDueWindows = options.coverDueWindows === true;
      const record = await db('appointment_reminders')
        .where({ scheduled_service_id: scheduledServiceId })
        .first();

      if (!record) {
        logger.warn(`[appt-remind] Reschedule: no record for ${scheduledServiceId}`);
        return null;
      }

      // Optional stale-move guard: a caller that committed its own schedule
      // write earlier (IB batch mover) passes the slot it committed; if a
      // NEWER reschedule has already landed a different date/start on the
      // service row, this invocation is stale. Enforced ATOMICALLY below —
      // the reminder UPDATE itself carries a WHERE EXISTS on the service
      // row still holding the expected slot, so a move that lands between
      // any read here and the write makes the update miss instead of
      // stomping the winner's reminder state.
      const expectGuard = (query) => {
        if (!(options.expectSchedule && options.expectSchedule.date)) return query;
        // A caller that passes the windowStart key is asserting the FULL
        // observed slot — including "no window". An explicitly-null start
        // must therefore require window_start IS NULL, not silently drop to
        // a date-only check: a date-only guard lets a resync built on a
        // windowless read pass after a concurrent move assigned a real
        // window on the same date, overwriting that move's reminder state
        // with a fabricated fallback time (Codex #3361 r21 P2). Callers
        // that omit the key entirely keep the date-only guard.
        const hasStartAssertion = Object.prototype.hasOwnProperty.call(options.expectSchedule, 'windowStart');
        const expectStart = options.expectSchedule.windowStart
          ? String(options.expectSchedule.windowStart).slice(0, 5)
          : null;
        return query.whereExists(function whereServiceStillAtSlot() {
          this.select(1)
            .from('scheduled_services')
            .where('scheduled_services.id', scheduledServiceId)
            .whereRaw('scheduled_services.scheduled_date = ?::date', [String(options.expectSchedule.date)])
            .modify((q) => {
              if (expectStart) q.whereRaw("to_char(scheduled_services.window_start, 'HH24:MI') = ?", [expectStart]);
              else if (hasStartAssertion) q.whereNull('scheduled_services.window_start');
            });
        });
      };

      const resolved = await this.resolveCommittedVisitTime(scheduledServiceId, appointmentTimeParts(newTime));
      const newApptTime = parseETDateTime(resolved ? resolved.appointmentTime : newTime);
      if (isNaN(newApptTime.getTime())) {
        logger.error(`[appt-remind] Reschedule: invalid time ${newTime}`);
        return null;
      }

      // Reset reminder flags. If we successfully send a reschedule notice
      // below, we mark any already-due reminder windows as sent so cron does
      // not immediately repeat the same appointment details.
      //
      // When this path won't send a notice itself (sendNotification:false),
      // the caller owns the customer message — two sub-cases:
      //   • coverDueWindows:true — the caller WILL send its own reschedule
      //     notice (the dispatch route renders + sends, then calls
      //     markRescheduleNoticeSent). Cover any window already due for the
      //     new time now, so the 15-min reminder cron can't fire a day-before
      //     reminder in the gap before the caller's notice lands and
      //     double-text the customer.
      //   • otherwise — a truly silent move (e.g. an admin "don't notify"
      //     reschedule). Leave the 24h window pending so the cron still
      //     delivers the normal day-before reminder; a silent reshuffle must
      //     not strand the customer with no message at all. The 72h window
      //     stays covered when due — firing it the instant after a move would
      //     just echo details the customer hasn't been told changed.
      // Future windows stay unsent in every case, so reminders follow the
      // new appointment time.
      const startMoved = newApptTime.getTime() !== new Date(record.appointment_time).getTime();
      const covered = sendNotification
        ? { alreadyInside72hWindow: false, alreadyInside24hWindow: false }
        : coverDueWindows
          ? reminderFlagsCoveredByNotice(newApptTime)
          : {
            // A same-start silent edit (duration-only resize) changes
            // nothing the customer needs to hear about, so a 72h reminder
            // the send-window hold had merely deferred (not yet sent) must
            // NOT be stamped sent here — no text went out, and stamping it
            // loses that reminder for good (ADMIN-BUG-R24 secondary). A
            // real date/time move still covers a due 72h window, same as
            // before.
            ...(startMoved ? reminderFlagsCoveredByNotice(newApptTime) : { alreadyInside72hWindow: false }),
            alreadyInside24hWindow: false,
          };

      // Resolve the post-reschedule state of each reminder window:
      //   • A real start-time move re-arms from the covered/pending value
      //     above (old sent state is irrelevant — it was for a different time).
      //   • A same-start edit (duration-only resize, notifyCustomer:false)
      //     preserves an ALREADY-SENT flag so the cron can't re-send a
      //     duplicate. A still-pending flag on a same-start edit falls through
      //     to the covered value, so a notifying edit (coverDueWindows) still
      //     covers the due window and the cron can't race the route's SMS.
      const now = new Date();
      const resolveFlag = (coveredVal, prevSent, prevSentAt) => {
        if (!startMoved && prevSent) return { sent: true, at: prevSentAt };
        return { sent: coveredVal, at: coveredVal ? now : null };
      };
      const rescheduleUpdate = {
        appointment_time: newApptTime,
        // Re-arm the row: a reschedule moves the appointment to a live new time,
        // so clear any cancelled flag a prior self-heal (or stale cancel path)
        // left behind, otherwise the rebooked visit would never be reminded. The
        // cron's live-status guard re-checks the service each run, so this can
        // never resurrect a reminder for a still-terminal service.
        cancelled: false,
        updated_at: now,
      };
      // Marker carve-out — a windowless pre-closed placeholder
      // (windows_preclosed) or a sibling-suppressed row NEVER recomputes its
      // reminder windows here. Their flags are HELD closed by the DB
      // machinery (the sync trigger keeps a placeholder closed across
      // date-only moves and only re-arms it when a real window arrives; a
      // suppressed row's slot owner carries the messaging — same carve-out
      // markRescheduleNoticeSent and every no-send re-arm take). The admin
      // bulk/dispatch paths call this AFTER their service update, so an
      // unmarked recompute would clear the trigger-held flags and the 15-min
      // cron would text the 08:00 placeholder time nobody chose (or
      // double-text beside the slot owner). appointment_time / cancelled /
      // the confirmation supersede below still sync normally.
      if (!record.windows_preclosed && !record.suppressed_by_sibling) {
        const r72 = resolveFlag(covered.alreadyInside72hWindow, record.reminder_72h_sent, record.reminder_72h_sent_at);
        const r24 = resolveFlag(covered.alreadyInside24hWindow, record.reminder_24h_sent, record.reminder_24h_sent_at);
        rescheduleUpdate.reminder_72h_sent = r72.sent;
        rescheduleUpdate.reminder_72h_sent_at = r72.at;
        rescheduleUpdate.reminder_24h_sent = r24.sent;
        rescheduleUpdate.reminder_24h_sent_at = r24.at;
      }
      // A reschedule supersedes a still-pending creation confirmation — admin
      // saves defer the confirmation SMS off the request path, so a reschedule
      // landing in that window must claim the slot. This suppresses the deferred
      // sendConfirmation (which skips confirmation_sent rows) so the customer
      // gets the reschedule notice below, not a stale-time confirmation after it.
      // options.keepPendingConfirmation: the caller sends NO replacement
      // notice for this row (a grouped sibling moved silently by
      // moveVisitAsUnit) — leave a still-pending creation confirmation
      // pending so the deferred sendConfirmation delivers it, instead of
      // superseding it here and re-arming afterwards (that re-arm raced a
      // worker send in between — codex #3609 r7).
      if (!record.confirmation_sent && options.keepPendingConfirmation !== true) {
        rescheduleUpdate.confirmation_sent = true;
        rescheduleUpdate.confirmation_sent_at = new Date();
      }
      const syncedRows = await expectGuard(
        db('appointment_reminders').where({ id: record.id }),
      ).update(rescheduleUpdate);
      if (options.expectSchedule && syncedRows === 0) {
        logger.info(`[appt-remind] Reschedule sync skipped for ${scheduledServiceId} — the service no longer holds the caller's slot`);
        return { skippedStale: true };
      }
      // GATE_DAY_ONLY_PROMISE part B2/B3: the customer's choice for the new slot is NOT written here: the move that set the slot
      // writes it in its own UPDATE (rebooker.js moveIntentColumns: a customer surface records "asked for this time" on a Waves
      // Assessment only since owner 2026-11-26; any other customer pick is read from the move record), so it
      // cannot land over a later move's intent. options.timePromise only decides THIS notice.

      // Repair-release for a retained unit-move hold (codex #3609 uncapped
      // audit + r33/r34 P1s): a PARTIAL move retains move_hold_until on
      // every planned member — the detached straggler AND the landed
      // members (which can STAY GROUPED when 2+ remain) — and neither a
      // later unit move (releases current members only) nor this sync
      // cleared them, so a repaired stop stayed silent for the full 24h
      // TTL. A successful reschedule of a held row IS the repair
      // completing, so release the WHOLE cohort — landed still-grouped
      // remainder included. Cohort identity = the exact stamp (every
      // planned member was stamped with one jittered value — see
      // MOVE_HOLD_TTL jitter in visit-groups — so a row re-stamped by a
      // newer mover, or a different move's cohort, never matches) PLUS the
      // customer (a visit stop is per-customer; belt against a stamp
      // collision). NOT run for the unit mover's own in-flight sibling
      // syncs (options.preserveMoveHold) — releasing mid-move would
      // un-hold the very move the stamp protects. Best-effort after the
      // committed sync — a failed release leaves rows quiet until the TTL,
      // the safe direction, and the senders' own checks stay authoritative.
      if (record.move_hold_until && record.move_hold_token && syncedRows > 0
        && options.preserveMoveHold !== true) {
        await AppointmentReminders.releaseMoveHoldIfRepaired(scheduledServiceId);
      }

      if (!sendNotification) {
        logger.info(`[appt-remind] Reschedule notice suppressed for ${scheduledServiceId}`);
        return record;
      }

      // Coalesced notice (options.deferNoticeMinutes; GATE_RESCHEDULE_CAP_ALL,
      // the public reschedule page's repeat moves): see coalesceRescheduleNotice.
      if (await coalesceRescheduleNotice(record, newApptTime, options)) {
        logger.info(`[appt-remind] Reschedule notice for ${scheduledServiceId} coalesced — the confirmation sweep sends the latest time`);
        return record;
      }

      // Send reschedule notice. Any unsent outcome — safeSendAppointment
      // returning false, a missing customer, or a throw anywhere in the
      // attempt — must re-arm the 72h window so the cron's fallback reminder
      // still delivers the new time. Without this, the DB sync trigger's
      // pre-covered flag survives (startMoved sees the already-synced
      // appointment_time) and the customer would get only the 24h text.
      let noticeSent = false;
      const rescheduleNoticeOutcome = {};
      try {
        const { customer } = await getCustomerAndTech(record.customer_id, scheduledServiceId);
        if (customer) {
          const prefs = await visitPrefsRow(record.customer_id, scheduledServiceId);
          const day = formatDay(newApptTime);
          const date = formatDate(newApptTime);
          const time = formatTime(newApptTime);

          const serviceLabel = smsServiceLabelStored(record.service_type);
          // GATE_DAY_ONLY_PROMISE part B2: a customer move that chose "any time that day" (options.timePromise 'day') to
          // another date more than 24.25 h out promises only the new day. 'set_time' or no choice: today's copy, unchanged.
          const dayMove = require('./day-only-move-notice');
          const dayState = { dayOnly: await dayMove.customerMoveDayOnly({
            options, resolved, serviceId: scheduledServiceId, customerId: record.customer_id, newStartAt: newApptTime,
          }) };
          const renderDay = (firstName) => dayMove.renderDayRescheduled({
            state: dayState, serviceId: scheduledServiceId, customerId: record.customer_id, firstName, serviceLabel,
            apptTime: newApptTime, keep: { move_notice_slot_ms: newApptTime.getTime() },
          });
          const differentTimeLine = await rescheduledTextLine(scheduledServiceId, { customerId: record.customer_id });
          noticeSent = await safeSendAppointment(customer, prefs || {}, async (contact) => {
            const firstName = firstNameFrom(contact.name) || customer?.first_name || 'there';
            const dayBody = await renderDay(firstName);
            if (dayBody) return dayBody;
            return renderRequiredTemplate('appointment_rescheduled', {
              first_name: firstName,
              service_type: serviceLabel,
              day,
              date,
              time,
              window: rescheduleWindowPhrase(resolved, newApptTime),
              different_time_line: differentTimeLine,
            }, {
              workflow: 'appointment_rescheduled',
              entity_type: 'scheduled_service',
              entity_id: scheduledServiceId,
            });
          }, 'appointment_rescheduled', 'appointment_confirmation', dayMove.withDayMeta({
            scheduled_service_id: scheduledServiceId,
            rendered_slot_ms: newApptTime.getTime(),
            // A windowless notice promised no window: the slot still guards
            // the send, but it is recorded as an unknown-window promise.
            ...(resolved?.windowless ? { window_unknown: true } : {}),
            templateKey: 'appointment_rescheduled',
            // The move's own stamp: the email key a carrier bounce rebuilds (deliverMoveNoticeEmail).
            move_notice_at: now.toISOString(),
            // The slot this text quotes, kept for its email version when safeSend leaves out the
            // promised slot (window_unknown): a bounce must not quote a later move's time.
            move_notice_slot_ms: newApptTime.getTime(),
          }, dayState, newApptTime.getTime()), {
            sendOutcome: rescheduleNoticeOutcome,
            customerInitiated: options.customerInitiated === true,
            customerInitiatedPhone: options.customerInitiatedPhone,
          });
          if (noticeSent) {
            await this.markRescheduleNoticeSent(scheduledServiceId);
            logger.info(`[appt-remind] Reschedule notice sent for customer ${record.customer_id}`);
          } else {
            // The text reached nobody: the email version (GATE_MOVE_NOTICE_EMAIL).
            await deliverMoveNoticeEmail({
              kind: 'rescheduled', customerId: record.customer_id, scheduledServiceId, apptTime: newApptTime, serviceLabel,
              ...rescheduleEmailWindow(resolved, newApptTime), noticeAt: now, sendOutcome: rescheduleNoticeOutcome,
              ...dayMove.dayOnlyArg(dayState),
            });
          }
        }
      } finally {
        if (!noticeSent && reminder72hStillReachable(newApptTime)) {
          // Re-arm ONLY while the appointment is still inside the 72h
          // delivery band (reminder72hStillReachable — the cron's 72h branch
          // never fires once hoursUntil <= 24.25, so a false flag there would
          // just keep the row in every 15-minute scan forever; the still-armed
          // 24h window carries the fallback). Guarded three ways so a failed
          // attempt only re-arms state it still owns:
          //   • appointment_time — a newer reschedule to a different time
          //     (which may have sent its own notice) makes this a no-op;
          //   • updated_at = this invocation's own write — an overlapping
          //     SAME-time attempt that succeeded afterward (its
          //     markRescheduleNoticeSent bumps updated_at) is not clobbered;
          //   • suppressed_by_sibling — a row the DB sync trigger suppressed
          //     under a slot owner stays quiet; re-arming it would
          //     double-text the customer.
          await db('appointment_reminders')
            .where({
              id: record.id,
              appointment_time: newApptTime,
              updated_at: now,
              suppressed_by_sibling: false,
            })
            .update({ reminder_72h_sent: false, reminder_72h_sent_at: null, updated_at: new Date() })
            .catch((rearmErr) => logger.error(`[appt-remind] 72h re-arm after failed notice failed: ${rearmErr.message}`));
        }
        // Send-window hold: the generic 72h/24h re-arm can be UNREACHABLE
        // for a next-day move (the 24h band closes before the window
        // reopens), which would silence the one notice this path exists to
        // deliver. Re-arm the CONFIRMATION instead — the 15-minute
        // stranded-confirmation sweep re-calls deliverConfirmation, whose
        // own pre-check defers to 8:00 AM and then sends the standard
        // confirmation carrying the NEW time. Same guards as the 72h
        // re-arm so a newer reschedule's state is never clobbered.
        if (!noticeSent && (rescheduleNoticeOutcome.blockedCode === 'QUIET_HOURS_HOLD' || rescheduleNoticeOutcome.blockedCode === 'MOVE_HOLD')) {
          await db('appointment_reminders')
            .where({
              id: record.id,
              appointment_time: newApptTime,
              suppressed_by_sibling: false,
              cancelled: false,
            })
            .update({ confirmation_sent: false, confirmation_sent_at: null, updated_at: new Date() })
            .catch((rearmErr) => logger.error(`[appt-remind] confirmation re-arm after held reschedule notice failed: ${rearmErr.message}`));
          logger.info(`[appt-remind] Reschedule notice for ${scheduledServiceId} held (send window) — confirmation re-armed for the stranded-confirmation sweep`);
        }
      }

      return record;
    } catch (err) {
      logger.error(`[appt-remind] handleReschedule failed: ${err.message}`);
      return null;
    }
  },

  applyExpectScheduleGuard(query, scheduledServiceId, expectSchedule) {
    if (!(expectSchedule && expectSchedule.date)) return query;
    const hasStartAssertion = Object.prototype.hasOwnProperty.call(expectSchedule, 'windowStart');
    const expectStart = expectSchedule.windowStart ? String(expectSchedule.windowStart).slice(0, 5) : null;
    return query.whereExists(function whereServiceStillAtSlot() {
      this.select(1)
        .from('scheduled_services')
        .where('scheduled_services.id', scheduledServiceId)
        .whereRaw('scheduled_services.scheduled_date = ?::date', [String(expectSchedule.date)])
        .modify((q) => {
          if (expectStart) q.whereRaw("to_char(scheduled_services.window_start, 'HH24:MI') = ?", [expectStart]);
          else if (hasStartAssertion) q.whereNull('scheduled_services.window_start');
        });
    });
  },

  expectedScheduleTime(expectSchedule) {
    if (!(expectSchedule && expectSchedule.date && expectSchedule.windowStart)) return null;
    const start = String(expectSchedule.windowStart).slice(0, 5);
    const parsed = parseETDateTime(`${String(expectSchedule.date)}T${start}`);
    return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
  },

  resolveRescheduleNoticeGuard(record, { guardsByServiceId, expectSchedule, validExpectedTime }) {
    const guard = guardsByServiceId?.[record.scheduled_service_id] || null;
    const flagTime = guard ? guard.appointmentTime : (validExpectedTime || record.appointment_time);
    return { guard, flagTime, guarded: Boolean(guard || expectSchedule) };
  },

  async markRescheduleNoticeSent(scheduledServiceIds, options = {}) {
    try {
      const ids = Array.isArray(scheduledServiceIds)
        ? [...new Set(scheduledServiceIds.filter(Boolean))]
        : [scheduledServiceIds].filter(Boolean);
      if (!ids.length) return { updated: 0 };

      // Optional per-service guard ({ [serviceId]: { appointmentTime,
      // updatedAt } }): the close lands only while the row still matches the
      // caller's pre-send snapshot, making guard + close one conditional
      // UPDATE — a newer reschedule that re-armed for its own slot keeps its
      // fallback reminders and the zero-row update is the concurrency signal.
      // Optional expectSchedule ({ date, windowStart }): atomic WHERE EXISTS
      // check on scheduled_services so a stale batch notice cannot close
      // reminder windows for a newer appointment slot.
      const guardsByServiceId = options.guardsByServiceId || null;
      const expectSchedule = options.expectSchedule?.date ? options.expectSchedule : null;
      const validExpectedTime = this.expectedScheduleTime(expectSchedule);

      const records = await db('appointment_reminders')
        .whereIn('scheduled_service_id', ids)
        .select('id', 'scheduled_service_id', 'appointment_time', 'suppressed_by_sibling');

      const now = new Date();
      let updated = 0;
      for (const record of records || []) {
        // A sibling-suppressed row must stay fully suppressed — recomputing
        // its flags from the appointment time would put it back in the cron's
        // send set alongside the slot's owner (duplicate reminders).
        if (record.suppressed_by_sibling) continue;
        const { guard, flagTime, guarded } = this.resolveRescheduleNoticeGuard(record, {
          guardsByServiceId, expectSchedule, validExpectedTime,
        });
        const { alreadyInside72hWindow, alreadyInside24hWindow } = reminderFlagsCoveredByNotice(flagTime, now);
        let query = this.applyExpectScheduleGuard(
          db('appointment_reminders').where({ id: record.id }),
          record.scheduled_service_id,
          expectSchedule,
        );
        if (guard) {
          query = query
            .where('appointment_time', guard.appointmentTime)
            .where('updated_at', guard.updatedAt);
        }
        const changed = await query.update({
          reminder_72h_sent: alreadyInside72hWindow,
          reminder_72h_sent_at: alreadyInside72hWindow ? new Date() : null,
          reminder_24h_sent: alreadyInside24hWindow,
          reminder_24h_sent_at: alreadyInside24hWindow ? new Date() : null,
          updated_at: new Date(),
        });
        if (guarded && changed === 0) {
          logger.info(`[appt-remind] reschedule-notice close skipped for ${record.scheduled_service_id} — reminder row moved on under the guard`);
          continue;
        }
        updated += changed;
      }

      return { updated };
    } catch (err) {
      logger.error(`[appt-remind] markRescheduleNoticeSent failed: ${err.message}`);
      return null;
    }
  },

  /**
   * Read-only preview of the text(s) handleCancellation (below) sends when its sendNotification is on: the same
   * reminder row, customer, appointment-contact resolution (resolveNoticeContacts) and per-recipient rendering
   * (renderCancellationBody), with no claim, no send and no audit row. The Intelligence Bar cancel card shows it and
   * pins it; the card's Confirm hands the approved bodies back to handleCancellation (`options.approvedNotice`).
   * The card picks ONE template variant (`template_body`) so the pinned wording is what gets sent; a re-check
   * passes the card's `approved` object to re-render with that same variant. Send-time holds (opt-out, landline,
   * quiet hours) are not previewed. Returns { would_send, body, template_body, recipients, reason }.
   */
  async previewCancellationText(scheduledServiceId, { approved = null } = {}) {
    const none = (reason) => ({ would_send: false, body: null, template_body: null, recipients: [], reason });
    const record = await db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId }).first();
    if (!record) return none('no_reminder_record');
    const { customer } = await getCustomerAndTech(record.customer_id, scheduledServiceId);
    if (!customer) return none('customer_not_found');
    const prefs = await visitPrefsRow(record.customer_id, scheduledServiceId);
    if (prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true) return none('preferences_unavailable');
    // The same purpose the cancel send uses, so the card previews exactly who gets it.
    const { allowedContacts } = await resolveNoticeContacts(customer, prefs || {}, 'appointment_cancelled', 'appointment_cancellation');
    if (!allowedContacts.length) return none('no_recipient');
    const variant = approved ? null : await require('./sms-template-variants').selectVariant('appointment_cancelled').catch(() => null);
    const templateBody = approved ? (approved.template_body ?? null) : (variant?.body ?? null);
    const recipients = [];
    for (const contact of allowedContacts) {
      const body = await renderCancellationBody({ customer, contact, record, scheduledServiceId, templateBody, preview: true });
      if (!body) return none('template_unavailable');
      recipients.push({
        recipient_key: noticeRecipientKey(contact.phone),
        phone_last4: lastTenDigits(contact.phone).slice(-4),
        role: contact.role || 'primary',
        first_name: firstNameFrom(contact.name) || customer.first_name || null,
        body,
      });
    }
    return { would_send: true, body: recipients[0].body, template_body: templateBody, recipients, reason: null };
  },

  // Read-only: who a visit's cancellation text goes to (or its text of another kind), as one key, so linked jobs can share a text. Read from the
  // visit, whether or not it has a reminder row. Unreadable preferences match no other visit.
  async cancellationRecipientKey(scheduledServiceId, messageType = 'appointment_cancelled', purpose = 'appointment_cancellation') {
    const { customer_id: customerId } = await db('scheduled_services').where({ id: scheduledServiceId }).first('customer_id') || {};
    const { customer } = await getCustomerAndTech(customerId, scheduledServiceId);
    const prefs = await visitPrefsRow(customerId, scheduledServiceId);
    if (!customer || prefs === PREFS_UNAVAILABLE || prefs?.__prefsUnavailable === true) return `visit:${scheduledServiceId}`;
    // This home has these texts switched off: it shares none, and its own way decides (it may still get the email).
    const { prefsColumn } = require('./messaging/policy').PURPOSE_POLICY[purpose] || {};
    if ([].concat(prefsColumn || []).some((column) => prefs?.[column] === false)) return `off:${scheduledServiceId}`;
    const { allowedContacts } = await resolveNoticeContacts(customer, prefs || {}, messageType, purpose);
    // A moved text may promise the hour "the day before": homes with that reminder off do not share one with homes that get it.
    const dayBefore = purpose === 'appointment_confirmation' && prefs?.service_reminder_24h === false ? '|no-day-before' : '';
    return allowedContacts.map((contact) => noticeRecipientKey(contact.phone)).sort().join() + dayBefore;
  },

  // Read-only: where the card-approved cancellation text of a visit stands (approvedNoticeStatus, above).
  // Exposed for the real-PostgreSQL race test of the recovery claim.
  claimApprovedNoticeForGeneration,

  async approvedCancellationNoticeStatus(scheduledServiceId, options = {}) {
    return approvedNoticeStatus(scheduledServiceId, options);
  },

  /**
   * Handle appointment cancellation — mark cancelled and notify customer.
   */
  async handleCancellation(scheduledServiceId, options = {}) {
    // Optional out-param: callers that surface send results to the operator
    // pass options.outcome = {} and read notificationSent/notificationError
    // off it afterwards. The return contract (record | null) is unchanged —
    // existing callers ignore the return value.
    const outcome = (options.outcome && typeof options.outcome === 'object') ? options.outcome : null;
    // `partial`: some recipient was texted and another was not. notificationSent stays true (somebody HAS the text, so
    // an operator must not send it again), notificationPartial says not everyone did, notificationError says why.
    // `uncertain`: the provider may have accepted a text whose audit row never persisted. notificationSent stays false
    // (delivery is unproven) but notificationUncertain tells callers NOT to advise a resend.
    const reportOutcome = (sent, error, { partial = false, uncertain = false } = {}) => {
      if (!outcome) return;
      outcome.notificationSent = sent;
      outcome.notificationError = error;
      if (partial) outcome.notificationPartial = true;
      if (uncertain) outcome.notificationUncertain = true;
    };
    try {
      const sendNotification = options.sendNotification !== false;
      // The card-approved send owns a 'pending_approved' claim (job-status.js): no sweep adopts that state, so it is
      // listed here ONLY for the approved send itself, which adopts, stamps and finalizes it.
      const approvedSend = Boolean(options.approvedNotice);
      const claimStates = approvedSend ? ['pending', 'pending_notify', 'pending_approved'] : ['pending', 'pending_notify'];
      const claimStatesWithSent = [...claimStates, 'sent'];
      // Deterministic: a visit can carry several reminder rows, and the live send and the recovery sweep must pick the SAME one, so
      // their claims meet on one row (a later claim replaces the token, which fails the earlier sender's pre-dispatch check).
      const record = await pickCancellationReminderRow(scheduledServiceId, approvedSend);

      if (!record) {
        logger.info(`[appt-remind] Cancellation: no reminder record for ${scheduledServiceId}`);
        reportOutcome(false, 'No reminder record for this visit — no cancellation text was sent');
        return null;
      }

      // A restored visit is LIVE — a stale cancellation worker must not
      // re-close its reminder row or touch claims (codex r13; ordered BEFORE the cancelled flag write — r14).
      const svcNow = await db('scheduled_services')
        .where({ id: scheduledServiceId })
        .first('status');
      if (svcNow && String(svcNow.status) !== 'cancelled') {
        logger.info(`[appt-remind] Cancellation skipped for ${scheduledServiceId} — visit is ${svcNow.status}`);
        reportOutcome(false, `visit is ${svcNow.status} — no cancellation processed`);
        return record;
      }

      // Guarded in ONE statement (codex r20): a restoration committing
      // between the status read above and this write must not be
      // re-closed.
      // The recovery sweep (cancelGeneration) closes the reminder INSIDE its fenced claim transaction instead
      // (claimApprovedNoticeForGeneration): this statement, run on an older snapshot after a concurrent restore, could
      // re-close the live visit's reminder and suppress its future reminders.
      const closed = options.cancelGeneration ? true : await db('appointment_reminders')
        .where({ id: record.id })
        .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
        .update({ cancelled: true, updated_at: new Date() });
      if (!closed) {
        // A restoration won the race after the status read (codex r24) —
        // touch nothing further (a suppressed stamp here would block the
        // NEXT cancellation's notice).
        logger.info(`[appt-remind] Cancellation skipped for ${scheduledServiceId} — visit restored mid-flight`);
        reportOutcome(false, 'visit was restored mid-flight — no cancellation processed');
        return record;
      }

      // Send-once via the dedicated atomic claim. `cancelled` is NOT
      // usable as evidence — the status-sync trigger (20260720000000) sets
      // it during the cancel transition itself, before any caller runs
      // (codex #3233 r1). Whoever takes the claim owns the notice; a
      // sendNotification:false caller claims too, because suppression is a
      // decision that must block a later auto-send regardless of ordering.
      // A stale 'pending' claim (>15 min, i.e. a crash between claim and
      // provider acceptance) is reclaimable so the crash window cannot
      // recreate the silent-cancellation failure (r3); 'suppressed' and
      // 'sent' are terminal and never reclaimed.
      // Captured BEFORE any claim/adoption rewrites it: the pre-existing
      // token identifies this row's GROUP, so a sibling adoption can still
      // recognize a series acceptance linked to the representative (r12).
      const priorClaimToken = record.cancellation_notice_at || null;

      // options.claimToken = the caller already holds the durable claim
      // (job-status trx claim or the stale-claim sweep) — verify ownership
      // by the claim timestamp (fence token, codex r4) instead of
      // re-claiming. Otherwise take the claim atomically here.
      const claimToken = options.claimToken || null;
      const { noticeToken, claimed } = await claimCancellationNotice({
        record, options, claimToken, sendNotification, approvedSend, claimStates,
      });

      if (!sendNotification) {
        await settleSuppressedCancellationNotice({ record, claimToken, claimed, claimStates, noticeToken });
        logger.info(`[appt-remind] Cancellation notice suppressed for ${scheduledServiceId}`);
        return record;
      }

      const acceptedCancellationAudit = makeAcceptedCancellationAudit({ approvedSend, record, scheduledServiceId });

      if (!claimed) {
        await reportUnclaimedCancellationNotice({ record, scheduledServiceId, acceptedCancellationAudit, reportOutcome });
        return record;
      }

      // Pre-stamp state (codex r23): the retryable revert must restore
      // pending_notify for caller-owned claims, not plain pending.
      const preStampState = (await db('appointment_reminders')
        .where({ id: record.id })
        .first('cancellation_notice_state'))?.cancellation_notice_state || 'pending';

      if (await alreadyAcceptedByPriorAttempt({ approvedSend, acceptedCancellationAudit, record, priorClaimToken })) {
        await db('appointment_reminders')
          .where({ id: record.id }).whereIn('cancellation_notice_state', claimStates)
          .where('cancellation_notice_at', noticeToken)
          .update({ cancellation_notice_state: 'sent', updated_at: new Date() });
        // The customer DID get the text (prior attempt, provider-accepted)
        // — report success so bulk/single operators don't see a phantom
        // notification failure (codex r9).
        reportOutcome(true, null);
        logger.info(`[appt-remind] Cancellation notice already accepted for ${scheduledServiceId} — reconciled as sent`);
        return record;
      }

      const finalizeClaim = makeCancellationFinalizer({
        record, scheduledServiceId, options, noticeToken, claimToken, claimStates, claimStatesWithSent, preStampState, acceptedCancellationAudit,
      });

      await sendCancellationNotice({
        record, scheduledServiceId, options, noticeToken, claimStatesWithSent, finalizeClaim, reportOutcome,
      });
      return record;
    } catch (err) {
      logger.error(`[appt-remind] handleCancellation failed: ${err.message}`);
      reportOutcome(false, err.message);
      return null;
    }
  },

  /**
   * Handle a no-show — notify the customer that we missed them and invite
   * them to get back on the schedule. Fired from the dispatch "Mark as
   * no-show" action. Unlike handleCancellation this reads the appointment
   * timing straight off scheduled_services (a no-show may not have an
   * appointment_reminders row) so the notice still sends. Best-effort:
   * landline/opt-out guards and template-missing all degrade to no send,
   * never throw.
   */
  async handleNoShow(scheduledServiceId, options = {}) {
    try {
      // Supersede any reminder row for this visit so a deferred
      // confirmation still queued for the same-day appointment can't fire
      // after it's been no-showed — the deferred-confirmation path
      // suppresses on cancelled/confirmation_sent. Runs regardless of the
      // notify preference: the visit is terminal either way. Best-effort.
      try {
        await db('appointment_reminders')
          .where({ scheduled_service_id: scheduledServiceId })
          .update({ cancelled: true, updated_at: new Date() });
      } catch (e) {
        logger.warn(`[appt-remind] no-show reminder supersede failed: ${e.message}`);
      }

      const sendNotification = options.sendNotification !== false;
      if (!sendNotification) {
        logger.info(`[appt-remind] No-show notice suppressed for ${scheduledServiceId}`);
        return null;
      }

      const svc = await db('scheduled_services')
        .where({ 'scheduled_services.id': scheduledServiceId })
        .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
        .select(
          'scheduled_services.customer_id',
          'scheduled_services.scheduled_date',
          'scheduled_services.window_start',
          'scheduled_services.service_type',
          'technicians.name as tech_name',
        )
        .first();
      if (!svc) {
        logger.info(`[appt-remind] No-show: scheduled service ${scheduledServiceId} not found`);
        return null;
      }

      const { customer } = await getCustomerAndTech(svc.customer_id, scheduledServiceId);
      if (!customer) return null;

      const prefs = await visitPrefsRow(svc.customer_id, scheduledServiceId);

      // scheduled_date is a DATE, window_start a TIME — compose into the
      // naive 'YYYY-MM-DDTHH:MM:SS' shape parseETDateTime expects so the
      // displayed time lands in ET.
      const datePart = svc.scheduled_date instanceof Date
        ? svc.scheduled_date.toISOString().slice(0, 10)
        : String(svc.scheduled_date || '').slice(0, 10);
      const timePart = svc.window_start ? String(svc.window_start).slice(0, 8) : null;
      const apptDate = (datePart && timePart) ? parseETDateTime(`${datePart}T${timePart}`) : null;
      const time = apptDate ? formatTime(apptDate) : 'your scheduled time';
      const techFirst = (svc.tech_name ? String(svc.tech_name).trim().split(/\s+/)[0] : '') || 'the team';

      // The status route only blocks FUTURE no-shows, so a back-dated visit
      // can still be marked — "today" would then be wrong. Render "today"
      // only for a same-day miss; otherwise name the actual day/date.
      let when = 'today';
      if (datePart && datePart !== etDateString()) {
        const dayDate = apptDate || parseETDateTime(`${datePart}T00:00`);
        when = `on ${formatDay(dayDate)}, ${formatDate(dayDate)}`;
      }

      const noShowOutcome = {};
      const noShowSent = await safeSendAppointment(customer, prefs || {}, async (contact) => {
        const customerFirst = firstNameFrom(contact.name) || customer?.first_name || 'there';
        return renderTemplate('appointment_no_show', {
          first_name: customerFirst,
          tech_name: techFirst,
          when,
          time,
        }, {
          workflow: 'appointment_no_show',
          entity_type: 'scheduled_service',
          entity_id: scheduledServiceId,
        });
        // messageType keeps the no-show label for analytics; the messaging
        // policy `purpose` reuses the registered transactional
        // 'appointment_cancellation' profile (a no-show notice is the same
        // class of "your appointment isn't happening — let's rebook" comms,
        // and 'appointment_no_show' is not a registered MessagePurpose).
      }, 'appointment_no_show', 'appointment_cancellation', { scheduled_service_id: scheduledServiceId, templateKey: 'appointment_no_show' }, {
        // Authenticated dispatcher click with an explicit notify choice —
        // exempt from the send window (rain-out/quick-move contract).
        // options.operatorInitiated is threaded by the (only) route
        // caller; an autonomous caller added later must bring its own
        // held-delivery rail with it — none is carried speculatively
        // (codex r25).
        operatorInitiated: options.operatorInitiated === true,
        sendOutcome: noShowOutcome,
      });
      if (noShowSent) {
        logger.info(`[appt-remind] No-show notice sent for customer ${svc.customer_id}`);
      } else if (noShowOutcome.retryable === true) {
        await alertHeldNoShowSms({ customer, scheduledServiceId, customerId: svc.customer_id, outcome: noShowOutcome });
      } else {
        logger.warn(`[appt-remind] No-show notice not sent for ${scheduledServiceId} (no eligible recipient, opted out, or blocked)`);
      }

      // Email twin (appointment.no_show template) — second channel like the
      // other appointment notices. Best-effort: an email failure never
      // fails the SMS leg or the status flip. `when` is the same composed
      // same-day/back-dated phrase the SMS used; the fee outcome comes
      // from the dispatch route (options.feeCharged) so the charge line
      // is always truthful.
      try {
        const AppointmentEmail = require('./appointment-email');
        const noShowEmail = await AppointmentEmail.sendAppointmentNoShowEmail({
          customerId: svc.customer_id,
          scheduledServiceId,
          serviceLabel: svc.service_type,
          missedWhen: when,
          noShowReason: options.noShowReason || '',
          feeOutcome: options.feeOutcome
            || (options.feeCharged === true ? 'charged' : 'none'),
        });
        await alertHeldNoShowEmail({ customer, scheduledServiceId, customerId: svc.customer_id, noShowEmail });
      } catch (e) {
        logger.error(`[appt-remind] no-show email failed for ${scheduledServiceId}: ${e.message}`);
      }

      return { customer_id: svc.customer_id };
    } catch (err) {
      logger.error(`[appt-remind] handleNoShow failed: ${err.message}`);
      return null;
    }
  },

  /**
   * Handle recurring appointment cancellation — mark all reminder records
   * cancelled, then send one series-level notice through the same guarded
   * contact path as single-appointment cancellation.
   */
  // Durable-retry sweep for the shared-writer cancellation-notice hook
  // (codex #3233 r4). The job-status trx commits a 'pending' claim with
  // the cancel transition; the immediate post-commit worker only sends
  // when delivery evidence already exists. This sweep — run from the
  // 15-minute reminder cron — reclaims stale pending leases and settles
  // them: evidence by now (late audit persist, crashed worker) → send;
  // still none → terminal silent suppression. Fenced by the reclaim token.
  async sweepStaleCancellationClaims() {
    try {
      // Stamp the linkage epoch on the FIRST sweep tick of a
      // linkage-capable instance (codex r32): the migration seeds the row
      // with NULL (everything legacy) because it runs preDeploy while the
      // old instance still owns sending. By the first tick here, this
      // deploy owns sending, so now() is a true capability boundary.
      // Idempotent — only ever fills NULL.
      await db('ops_email_send_state')
        .where({ email_key: 'cancel-notice-linkage-epoch' })
        .whereNull('last_sent_at')
        .update({ last_sent_at: db.fn.now(), updated_at: db.fn.now() })
        .catch(() => {});

      // Late-claim fallback (codex r25) — claim CREATION is gated like
      // every other creation path (codex r26): a dark feature must not
      // mint new obligations; settlement of existing ones stays ungated.
      const { isEnabled: gateEnabled } = require('../config/feature-gates');
      if (!gateEnabled('cancelNoticeHook')) {
        // Segment the enable boundary (codex r36): while the gate is off,
        // keep the boundary cleared so re-enabling stamps a fresh one and
        // gate-off cancellations never backfill late claims.
        // Generation guard (codex r37): only clear a marker stamped
        // BEFORE this process booted — during an off→on rolling deploy a
        // draining gate-off pod must not delete the boundary the new
        // gate-on pod just stamped.
        await db('ops_email_send_state')
          .where({ email_key: 'cancel-notice-hook-enabled-at' })
          .where('last_sent_at', '<', PROCESS_BOOT_AT)
          .del()
          .catch(() => {});
        // Durable record of the newest observed DISABLE (codex r42): even
        // if a draining gate-on pod recreates the enable boundary after
        // our one-shot clear, the next enable sees enabled < disabled and
        // replaces the stale value instead of ignoring it.
        await db.raw(
          "INSERT INTO ops_email_send_state (email_key, last_sent_at, updated_at) VALUES ('cancel-notice-hook-disabled-at', ?, now()) ON CONFLICT (email_key) DO UPDATE SET last_sent_at = GREATEST(ops_email_send_state.last_sent_at, EXCLUDED.last_sent_at), updated_at = now()",
          [PROCESS_BOOT_AT],
        ).catch(() => {});
      }
      if (gateEnabled('cancelNoticeHook')) {
      // (codex r25): a cancel whose in-trx claim AND
      // in-memory fallback were both lost (savepoint failure + crash)
      // leaves a recent cancelled visit with NO claim. Claim it here,
      // backdated to its cancel time so this same run can settle it.
      // Residual: a suppress-intent cancel hitting that double failure
      // may get a (truthful) notice — accepted, evidence-gated anyway.
      // Durable rollout boundary (codex r34): stamped once, the first
      // time the hook is seen enabled — cancels before it never late-claim.
      // Stamped with THIS POD'S BOOT TIME, not now() (codex r39): a
      // draining gate-on pod that recreates the marker after an on-off
      // deploy writes a value OLDER than the new gate-off pod's boot, so
      // that pod's guarded delete can still remove it — generation
      // ownership works in both directions.
      await db('ops_email_send_state')
        .insert({ email_key: 'cancel-notice-hook-enabled-at', last_sent_at: PROCESS_BOOT_AT, updated_at: db.fn.now() })
        .onConflict('email_key')
        .ignore()
        .catch(() => {});
      // A surviving boundary OLDER than the newest observed disable
      // belongs to a previous enable interval (codex r42) — replace it
      // with this generation's boot instead of ignoring it. A boundary
      // from an uninterrupted enable interval is newer than any disable
      // and is preserved.
      await db.raw(
        "UPDATE ops_email_send_state SET last_sent_at = ?, updated_at = now() WHERE email_key = 'cancel-notice-hook-enabled-at' AND last_sent_at < COALESCE((SELECT ds.last_sent_at FROM ops_email_send_state ds WHERE ds.email_key = 'cancel-notice-hook-disabled-at'), '-infinity'::timestamptz)",
        [PROCESS_BOOT_AT],
      ).catch(() => {});
      // Driven from the (indexed) recent cancellation history, not a scan
      // of every unclaimed reminder row (codex r34). Bounded by the 72h
      // age-out horizon: a claim older than that would be suppressed
      // unsent anyway, so scanning further back buys nothing — and within
      // it, a sweep delayed past the old 25-minute window still recovers.
      await db('appointment_reminders')
        .whereNull('cancellation_notice_at')
        // Current-era guard (codex r47): a draining gate-on pod must not
        // late-claim cancels committed after a NEWER disable was stamped
        // (on→off rolling deploy) — late-claiming is allowed only while
        // the enable boundary postdates the newest observed disable.
        .whereRaw("COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-enabled-at'), '-infinity'::timestamptz) > COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-disabled-at'), '-infinity'::timestamptz)")
        .whereIn('scheduled_service_id', function recentCancels() {
          this.select('h.job_id').from('job_status_history as h')
            .where('h.to_status', 'cancelled')
            .whereNot('h.from_status', 'cancelled')
            .whereRaw("h.transitioned_at >= GREATEST(COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-enabled-at'), 'infinity'::timestamptz), now() - interval '72 hours')");
        })
        .whereRaw(`EXISTS (
          SELECT 1 FROM scheduled_services ss
          WHERE ss.id = appointment_reminders.scheduled_service_id
            AND ss.status = 'cancelled'
        )`)
        .update({
          cancellation_notice_at: db.raw("COALESCE((SELECT ok2.last_sent_at FROM ops_email_send_state ok2 WHERE ok2.email_key = 'cn-ci-' || appointment_reminders.scheduled_service_id::text AND ok2.last_sent_at >= now() - interval '72 hours'), (SELECT MAX(h.transitioned_at) FROM job_status_history h WHERE h.job_id = appointment_reminders.scheduled_service_id AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled'))"),
          // A durable caller-intent outbox row (written in the cancel's
          // own transaction when the in-trx claim savepoint failed —
          // codex #3238 r7/r8) upgrades the late claim to pending_notify
          // AND restores the shared group token stored as its value, so
          // partial series failures rejoin their siblings' group. Only
          // FRESH rows (within the 72h horizon) are honored.
          // Live-sibling survivor check applies here too (codex r11): a
          // merged-slot survivor downgrades the outbox intent to the
          // evidence-gated default rather than texting against a live
          // visit.
          // Survivor rows are TERMINALLY suppressed (codex r13), matching
          // the in-trx and post-commit classifications — a plain pending
          // could still send on prior-reminder evidence (or ride a shared
          // group's callerNotify) despite the live sibling visit.
          cancellation_notice_state: db.raw("CASE WHEN NOT (NOT EXISTS (SELECT 1 FROM appointment_reminders sib3 WHERE sib3.customer_id = appointment_reminders.customer_id AND sib3.appointment_time = appointment_reminders.appointment_time AND sib3.cancelled = false AND sib3.id <> appointment_reminders.id)) THEN 'suppressed' WHEN EXISTS (SELECT 1 FROM ops_email_send_state sup WHERE sup.email_key = 'cn-sup-' || appointment_reminders.scheduled_service_id::text AND sup.last_sent_at >= now() - interval '72 hours') THEN 'suppressed' WHEN EXISTS (SELECT 1 FROM ops_email_send_state ok WHERE ok.email_key = 'cn-ci-' || appointment_reminders.scheduled_service_id::text AND ok.last_sent_at >= now() - interval '72 hours') THEN 'pending_notify' ELSE 'pending' END"),
          updated_at: new Date(),
        });
      // Approved-cancel suppress tombstones (job-status.js, written when a card-approved cancel found no reminder row):
      // the late claim above has just finalized any row inserted since as 'suppressed'; age them out after the horizon.
      await db.raw("DELETE FROM ops_email_send_state WHERE email_key LIKE 'cn-sup-%' AND last_sent_at < now() - interval '72 hours'").catch(() => {});
      // Consume outbox rows only once their intent is APPLIED — marker
      // present and no longer plain 'pending' (codex r8/r9) — and age out
      // anything past the 72h horizon.
      // Consume only TERMINALLY SUPPRESSED intent (codex r11/r12): even a
      // 'pending_notify' marker can be mid-flight — an active sender that
      // cached plain 'pending' before the upgrade would revert to that
      // cached state on a retryable failure, and a consumed outbox could
      // not re-upgrade it. Keys for notify/sent cycles are removed by the
      // restoration transaction, the live-visit void, or the 72h age-out;
      // the upgrade pass is idempotent in the meantime.
      await db.raw(
        "DELETE FROM ops_email_send_state ok WHERE ok.email_key LIKE 'cn-ci-%' AND (ok.last_sent_at < now() - interval '72 hours' OR EXISTS (SELECT 1 FROM appointment_reminders ar WHERE 'cn-ci-' || ar.scheduled_service_id::text = ok.email_key AND ar.cancellation_notice_state = 'suppressed'))",
      ).catch(() => {});
      }

      // Apply outstanding caller intent to plain 'pending' markers BEFORE
      // ungated settlement (codex r9, ungated by r17): the route's own
      // tokenless claim writes plain pending — if the route then dies, the
      // outbox is the only record of the operator's notify intent and must
      // upgrade the marker, not be consumed past it. This runs OUTSIDE the
      // gate check: settlement below intentionally settles residue with the
      // gate off, and durable intent recorded while the gate was on must be
      // applied before that residue is judged — otherwise a gate-off sweep
      // could terminally suppress an operator-requested notice.
      try {
        // Outbox-backed rows classify BOTH ways (codex r15): survivor-free
        // upgrades to pending_notify; a live-sibling survivor stamps
        // terminal suppressed so evidence-gated settlement cannot text
        // against the surviving visit.
        await db.raw(
          "UPDATE appointment_reminders SET cancellation_notice_state = CASE WHEN NOT EXISTS (SELECT 1 FROM appointment_reminders sib3 WHERE sib3.customer_id = appointment_reminders.customer_id AND sib3.appointment_time = appointment_reminders.appointment_time AND sib3.cancelled = false AND sib3.id <> appointment_reminders.id) THEN 'pending_notify' ELSE 'suppressed' END, updated_at = now() WHERE cancellation_notice_state = 'pending' AND EXISTS (SELECT 1 FROM ops_email_send_state ok WHERE ok.email_key = 'cn-ci-' || appointment_reminders.scheduled_service_id::text AND ok.last_sent_at >= now() - interval '72 hours')",
        );
      } catch (upgradeErr) {
        // Un-applied caller intent must never reach settlement (codex
        // r14): a plain-pending row with no delivery evidence would be
        // terminally suppressed and its outbox consumed. Abort this tick;
        // everything retries in 15 minutes.
        logger.warn(`[appt-remind] outbox upgrade failed — aborting sweep tick: ${upgradeErr.message}`);
        return;
      }

      // Repair pass (codex r22): a restoration whose in-trx marker clear
      // failed leaves a stale terminal marker on a LIVE visit — shed it
      // here so a later real cancellation notices normally.
      // Driven from the LIVE-visit population (codex r35 perf, r46
      // durability): a marker on a LIVE visit is the anomaly this
      // repairs, and that population is small and bounded — unlike the
      // ever-growing terminal-marker history (r35) or a time-bounded
      // restoration window that a >7-day cron outage would out-age (r46).
      // Eligibility persists until the stale marker is actually cleared.
      // Marker clear and outbox void commit or fail TOGETHER (codex
      // r10/r14): clearing the marker while the void transiently fails
      // would let a restore-and-recancel inherit the old cycle's intent.
      await db.transaction(async (rtrx) => {
        await rtrx('appointment_reminders')
          .whereNotNull('cancellation_notice_state')
          .whereIn('scheduled_service_id', function liveVisits() {
            this.select('ss.id').from('scheduled_services as ss')
              .whereIn('ss.status', ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
          })
          .update({ cancellation_notice_at: null, cancellation_notice_state: null, updated_at: new Date() });
        await rtrx.raw(
          "DELETE FROM ops_email_send_state ok WHERE ok.email_key LIKE 'cn-ci-%' AND EXISTS (SELECT 1 FROM scheduled_services ss WHERE 'cn-ci-' || ss.id::text = ok.email_key AND ss.status IN ('pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'))",
        );
      });

      // Age-out runs regardless of the gate (r12): a notice older than
      // 72h is moot — texting "your visit was cancelled" days later is
      // worse than silence, and claims born before a gate-off period must
      // not replay on re-enable. Released to NULL so a future re-cancel
      // evaluates fresh.
      await db('appointment_reminders')
        .whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
        // Aged from the ORIGINAL cancellation (r14): reclaims refresh the
        // claim token every 15 minutes during an outage, so the token
        // cannot carry the age — the visit's latest real cancelled
        // transition can. Terminal 'suppressed' (r13): releasing let a
        // cancelled→cancelled retry text a days-old cancellation.
        .whereRaw(
          "COALESCE((SELECT MAX(h.transitioned_at) FROM job_status_history h WHERE h.job_id = appointment_reminders.scheduled_service_id AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled'), (SELECT ss2.updated_at FROM scheduled_services ss2 WHERE ss2.id = appointment_reminders.scheduled_service_id), appointment_reminders.cancellation_notice_at) < now() - interval '72 hours'",
        )
        .update({ cancellation_notice_state: 'suppressed', updated_at: new Date() });
      // No gate check for SETTLEMENT (codex r20): pending leases only
      // exist if the gate was on when the cancel committed — settling
      // that residue (send or close) is finishing owed work, not new
      // feature activity. Claim CREATION remains gated in job-status.
      const stale = await db('appointment_reminders as ar')
        .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
        .whereIn('ar.cancellation_notice_state', ['pending', 'pending_notify'])
        .where('ar.cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"))
        .where('ss.status', 'cancelled')
        .orderBy('ar.cancellation_notice_at', 'asc')
        .limit(20)
        .select('ar.id as reminder_id', 'ar.scheduled_service_id', 'ar.customer_id',
          'ar.cancellation_notice_state as claim_state',
          'ar.cancellation_notice_at as claim_at');
      // Group by (customer, original claim timestamp): a series
      // cancellation claims every target with ONE shared token, so rows
      // sharing both are one obligation. Recovering them independently
      // would send N per-visit texts where the customer was owed one
      // combined notice (codex #3233 r6) — instead the group settles as a
      // unit: one representative message (or silent close), siblings
      // finalized as suppressed. Single visits form groups of one and
      // behave exactly as before.
      const seeds = new Map();
      for (const row of stale) {
        const key = `${row.customer_id || 'none'}|${new Date(row.claim_at).toISOString()}`;
        if (!seeds.has(key)) seeds.set(key, row);
      }
      let settled = 0;
      for (const seed of seeds.values()) {
        // Re-fetch the COMPLETE group for this (customer, claim token):
        // the row-level LIMIT above can split a >20-visit series across
        // ticks, and a partial group loses the representative linkage the
        // accepted-send check needs (codex r7). Groups are settled whole.
        let group = await db('appointment_reminders as ar')
          .join('scheduled_services as ss', 'ss.id', 'ar.scheduled_service_id')
          .whereIn('ar.cancellation_notice_state', ['pending', 'pending_notify'])
          .where('ar.cancellation_notice_at', seed.claim_at)
          .where('ss.status', 'cancelled')
          .modify((q) => {
            if (seed.customer_id) q.where('ar.customer_id', seed.customer_id);
            else q.whereNull('ar.customer_id');
          })
          .select('ar.id as reminder_id', 'ar.scheduled_service_id', 'ar.cancellation_notice_state as claim_state');
        if (!group.length) continue;
        // A caller-owned notify claim (route crashed before its awaited
        // handler) sends on recovery regardless of prior reminder
        // evidence — the operator explicitly asked for the text (r11).
        const callerNotify = group.some((g) => g.claim_state === 'pending_notify');
        const token = new Date();
        const reminderIds = group.map((g) => g.reminder_id);
        const serviceIds = group.map((g) => String(g.scheduled_service_id));
        const reclaimed = await db('appointment_reminders')
          .whereIn('id', reminderIds)
          .whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
          .where('cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"))
          .update({ cancellation_notice_at: token, updated_at: token });
        if (!reclaimed) continue;
        // A stale lease can already carry an ACCEPTED cancellation send
        // (provider acceptance is audited before the claim finalizes — a
        // crash or failed marker update in that window leaves pending +
        // accepted; series sends stamp their representative visit).
        // Finalize WITHOUT redispatching (codex r5).
        const alreadyAccepted = Boolean(await db('messaging_audit_log')
          .where({ purpose: 'appointment_cancellation' })
          .whereNotNull('sent_at')
          .whereRaw("(provider_message_id ~ '^(SM|MM)' OR channel IN ('email', 'push'))")
          .where(function linkedOrGroupEra() {
            this.whereIn('appointment_id', serviceIds)
              // A restored representative leaves the pending group but its
              // acceptance still proves THIS group's send (codex r18):
              // same customer, accepted at/after the group claim.
              .orWhere(function customerScoped() {
                // Restored-representative audits only (codex r19): the
                // visit must be LIVE again — an audit linked to a
                // still-cancelled other visit is that visit's own notice,
                // not this group's.
                this.whereRaw(
                  "appointment_id IN (SELECT ss3.id::text FROM scheduled_services ss3 WHERE ss3.customer_id = ? AND ss3.status <> 'cancelled')",
                  [seed.customer_id],
                ).where('sent_at', '>=', seed.claim_at)
                  // 30-min bound (r20): an unrelated cancel-then-restored
                  // visit's own notice outside this group's send window
                  // must not reconcile it. Residual overlap within the
                  // window is accepted and documented.
                  .whereRaw("sent_at <= ?::timestamptz + interval '30 minutes'", [seed.claim_at]);
              });
          })
          // Current cancellation cycle only (codex r9) — see
          // acceptedCancellationAudit.
          .whereRaw(
            "sent_at >= (SELECT COALESCE(MAX(h.transitioned_at), '-infinity') FROM job_status_history h WHERE h.job_id = messaging_audit_log.appointment_id::uuid AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled')",
          )
          .first('id'));
        if (alreadyAccepted) {
          await db('appointment_reminders')
            .whereIn('id', reminderIds)
            .whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
            .where('cancellation_notice_at', token)
            .update({ cancellation_notice_state: 'sent', updated_at: new Date() });
          settled += group.length;
          continue;
        }
        let delivered = await hasDeliveredAppointmentAudit(serviceIds, seed.customer_id);
        if (!delivered) {
          // Appointment EMAILS audit into customer_interactions (r23).
          delivered = Boolean(await db('customer_interactions')
            .where({ interaction_type: 'email_outbound' })
            .whereRaw("metadata->>'scheduled_service_id' = ANY(?)", [serviceIds])
            .whereRaw("metadata->>'status' = 'sent'")
            .first('id'));
        }
        if (!delivered) {
          // Legacy-grace (r15): pre-epoch rows have unlinked audits.
          delivered = Boolean(await db('appointment_reminders')
            .whereIn('id', reminderIds)
            // Self-calibrating epoch (codex r27): "legacy" = created
            // before the first appointment-linked audit row ever written,
            // so a late deploy or rolling old pod cannot misclassify.
            .whereRaw("created_at < (SELECT COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-linkage-epoch'), 'infinity'))")
            .where(function announced() {
              this.where('reminder_72h_sent', true)
                .orWhere('reminder_24h_sent', true)
                .orWhere('confirmation_sent', true);
            })
            // Flags are bookkeeping (registration pre-sets confirmation_sent;
            // closed windows mark sent without sending — codex r29): also
            // require a REAL customer-level reminder/confirmation SMS
            // (genuine SID), the best obtainable evidence for
            // pre-linkage rows.
            .whereRaw(`EXISTS (
              SELECT 1 FROM sms_log lsl
              WHERE lsl.customer_id = appointment_reminders.customer_id
                AND lsl.direction = 'outbound'
                AND lsl.twilio_sid ~ '^(SM|MM)'
                -- Per-FLAG correlation (codex r35): a confirmation flag is
                -- only announced by a confirmation SMS near registration
                -- (real bookings text within minutes; seeded rows never
                -- do), a reminder flag only by a reminder SMS inside the
                -- visit's own reminder window — an overlapping visit's
                -- SMS months apart can no longer be borrowed.
                AND (
                  (appointment_reminders.confirmation_sent = true
                    AND lsl.message_type = 'confirmation'
                    AND lsl.created_at BETWEEN appointment_reminders.created_at - interval '5 minutes'
                                           AND appointment_reminders.created_at + interval '1 hour')
                  OR ((appointment_reminders.reminder_72h_sent = true OR appointment_reminders.reminder_24h_sent = true)
                    AND lsl.message_type IN ('reminder_72h', 'appointment_reminder')
                    AND lsl.created_at BETWEEN appointment_reminders.appointment_time - interval '80 hours'
                                           AND appointment_reminders.appointment_time)
                )
            )`)
            .first('id'));
        }
        group = await splitByRecipient(group, token);
        if (group.length > 1) {
          // Multi-visit group = a series obligation: recovery must send the
          // COMBINED series template, not a single-visit "your visit on X
          // was cancelled" text (codex r8). handleSeriesCancellation adopts
          // the pending claims, sends the series copy, finalizes retryable-aware.
          await this.handleSeriesCancellation(
            group.map((g) => g.scheduled_service_id),
            group[0].scheduled_service_id,
            // No scope passed (codex r13): recovery cannot know series-vs-
            // following; the default wording covers both truthfully.
            { sendNotification: delivered || callerNotify, claimToken: token },
          );
          settled += group.length;
          continue;
        }
        const [representative] = group;
        await this.handleCancellation(representative.scheduled_service_id, {
          sendNotification: delivered || callerNotify,
          claimToken: token,
        });
        settled += group.length;
      }
      if (settled) logger.info(`[appt-remind] cancellation-claim sweep settled ${settled} stale lease(s)`);
      return { swept: settled };
    } catch (err) {
      logger.warn(`[appt-remind] cancellation-claim sweep failed: ${err.message}`);
      return { swept: 0, error: true };
    }
  },

  async handleSeriesCancellation(scheduledServiceIds, representativeScheduledServiceId, options = {}) {
    // Same optional out-param contract as handleCancellation — callers that
    // surface send results pass options.outcome = {} and read
    // notificationSent/notificationError afterwards.
    const outcome = (options.outcome && typeof options.outcome === 'object') ? options.outcome : null;
    const reportOutcome = (sent, error) => {
      if (!outcome) return;
      outcome.notificationSent = sent;
      outcome.notificationError = error;
    };
    try {
      const ids = [...new Set((scheduledServiceIds || []).filter(Boolean))];
      if (!ids.length) {
        reportOutcome(false, 'No appointments to notify about');
        return null;
      }

      await db('appointment_reminders')
        .whereIn('scheduled_service_id', ids)
        // Restored (live) targets keep their re-armed reminders (r16).
        .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
        .update({ cancelled: true, updated_at: new Date() });

      const sendNotification = options.sendNotification !== false;

      // Claim every target's cancellation-notice marker (codex #3233 r4):
      // the combined series message IS these visits' notice (or its
      // deliberate suppression) — without the claim, a later same-status
      // retry through a single-cancel route could take a target's null
      // marker and send an unwanted per-visit text. Suppression claims
      // terminally in one update; a notifying series claims 'pending' and
      // finalizes only after the combined send is attempted (r5 — marking
      // 'sent' upfront made a failed send unretryable). Unclaimed rows
      // only: never clobber an existing terminal state.
            // Shared monotonic generator (r17): the sweep groups on THIS value —
      // an inline new Date() could collide across independent series.
      const seriesToken = require('./job-status').nextClaimTs();
      const priorGroupToken = options.claimToken instanceof Date ? options.claimToken : null;
      await db('appointment_reminders')
        .whereIn('scheduled_service_id', ids)
        // Still-cancelled applies to EVERY adoption branch (codex r39) —
        // prior-token and stale-lease rows restored mid-flight must not
        // be stamped (especially not terminally suppressed).
        .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
        .where(function claimable() {
          // Adopt unclaimed rows, rows under OUR provided group token
          // (route trx claim / sweep reclaim), and stale leases — never a
          // fresh foreign single-visit lease mid-send (codex r13): those
          // must stay visible to the handoff fence.
          this.where(function unclaimedStillCancelled() {
            this.whereNull('cancellation_notice_at')
              // Restoration deliberately cleared this marker — a live
              // target must not be re-claimed by the series sender (r14).
              .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')");
          });
          if (priorGroupToken) this.orWhere('cancellation_notice_at', priorGroupToken);
          this.orWhere(function staleLease() {
            this.whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
              .where('cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"));
          });
        })
        .update({
          cancellation_notice_at: seriesToken,
          cancellation_notice_state: sendNotification
            ? db.raw("CASE WHEN cancellation_notice_state = 'pending_notify' THEN 'pending_notify' ELSE 'pending' END")
            : 'suppressed',
          updated_at: seriesToken,
        });
      // Fenced (token) bulk finalize: sent on acceptance, released for
      // retry otherwise. Rows another owner reclaimed are left alone.
      const finalizeSeriesClaims = async (accepted, { retryable = false } = {}) => {
        try {
          if (!accepted && retryable) {
            // Revert OUR pre-dispatch stamps to pending first (r22).
            await db('appointment_reminders')
              .whereIn('scheduled_service_id', ids)
              .where({ cancellation_notice_state: 'sent' })
              .where('cancellation_notice_at', seriesToken)
              .update({ cancellation_notice_state: 'pending', updated_at: new Date() });
            const notifyRowIds = seriesSendOutcome.notifyRowIds || [];
            if (notifyRowIds.length) {
              await db('appointment_reminders')
                .whereIn('id', notifyRowIds)
                .where({ cancellation_notice_state: 'pending' })
                .where('cancellation_notice_at', seriesToken)
                .update({ cancellation_notice_state: 'pending_notify', updated_at: new Date() });
            }
            // Keep the leases REGARDLESS of the hook gate (r14): a series
            // has no manual retry, so the sweep's ungated settlement is
            // the only recovery. But with cronJobs disabled NO sweep will
            // ever run (codex r42) — release to NULL instead so the
            // late-claim fallback recovers the obligation once cron
            // returns, rather than stranding pending leases forever.
            const { isEnabled: cronGate } = require('../config/feature-gates');
            if (!cronGate('cronJobs')) {
              // Plain 'pending' only (codex r43) — 'pending_notify' keeps
              // its lease so the caller-notify intent survives for the
              // sweep to settle without re-deriving delivery evidence.
              // AND only as a UNIT (codex r44): a mixed group (one
              // target's savepoint failed and was re-adopted plain) must
              // not split — released members would late-claim into a
              // second group and the customer would get two combined
              // texts. Any pending_notify sibling retains the whole group.
              await db('appointment_reminders')
                .whereIn('scheduled_service_id', ids)
                .where('cancellation_notice_state', 'pending')
                .where('cancellation_notice_at', seriesToken)
                .whereRaw("NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.cancellation_notice_state = 'pending_notify')")
                .update({ cancellation_notice_at: null, cancellation_notice_state: null, updated_at: new Date() });
            }
            return;
          }
          await db('appointment_reminders')
            .whereIn('scheduled_service_id', ids)
            // Includes the pre-dispatch 'sent' stamp under OUR token so a
            // definite failure reverts it (codex r21).
            .whereIn('cancellation_notice_state', ['pending', 'pending_notify', 'sent'])
            .where('cancellation_notice_at', seriesToken)
            // Still-cancelled (codex r40), same as the singleton finalize.
            .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
            .update(accepted
              ? { cancellation_notice_state: 'sent', updated_at: new Date() }
              // Terminal, same as the singleton finalize (codex r39) —
              // released rows would be re-minted by the late-claim
              // fallback and re-attempted indefinitely.
              : { cancellation_notice_state: 'suppressed', updated_at: new Date() });
        } catch (finalizeErr) {
          logger.warn(`[appt-remind] series notice-claim finalize failed: ${finalizeErr.message}`);
        }
      };
      if (!sendNotification) {
        logger.info(`[appt-remind] Series cancellation notices suppressed for ${ids.length} appointment(s)`);
        return { cancelledCount: ids.length };
      }

      const seriesSendOutcome = {};
      try {
      let record = null;
      if (representativeScheduledServiceId) {
        record = await db('appointment_reminders')
          .where({ scheduled_service_id: representativeScheduledServiceId })
          .first();
      }
      if (!record) {
        record = await db('appointment_reminders')
          .whereIn('scheduled_service_id', ids)
          .orderBy('appointment_time', 'asc')
          .first();
      }
      if (!record) {
        logger.info(`[appt-remind] Series cancellation: no reminder records for ${ids.length} appointment(s)`);
        reportOutcome(false, 'No reminder records for these visits — no cancellation text was sent');
        await finalizeSeriesClaims(false);
        return { cancelledCount: ids.length };
      }

      const { customer } = await getCustomerAndTech(record.customer_id, representativeScheduledServiceId || record.scheduled_service_id);
      if (customer) {
        const prefs = await visitPrefsRow(record.customer_id, representativeScheduledServiceId || record.scheduled_service_id);
        const notice = await combinedCancelNotice(ids, record, options, seriesToken);
        Object.assign(seriesSendOutcome, {});
        const sendOutcome = seriesSendOutcome;
        const noticeSent = await safeSendAppointment(customer, prefs || {}, async (contact) => {
          const firstName = firstNameFrom(contact.name) || customer?.first_name || 'there';
          return renderTemplate(
            notice.templateKey,
            { first_name: firstName, ...notice.words },
            { workflow: notice.templateKey, entity_type: 'scheduled_service', entity_id: representativeScheduledServiceId || record.scheduled_service_id },
          );
        }, notice.messageType, 'appointment_cancellation',
        // Representative-visit linkage: the sweep's accepted-cancellation
        // check recognizes the combined send through this audit row.
        // Row-backed linkage (codex r13): record always has a reminder
        // row, so acceptance reconciliation can find the group through it
        // even when the preferred representative lacks one.
        { scheduled_service_id: record.scheduled_service_id, templateKey: notice.templateKey, ...notice.stamp }, {
          sendOutcome,
          // Ownership fence at the provider handoff (codex r7): if the
          // sweep reclaimed this series while we rendered, stand down —
          // its group recovery owns the notice now.
          preDispatchCheck: async () => {
            // Full-group ownership (codex r8): any target's pending claim
            // held under a FOREIGN token means a single-visit worker
            // adopted it — sending the combined notice too would
            // double-text. Own at least one target AND no foreign claims.
            const own = await db('appointment_reminders')
              .whereIn('scheduled_service_id', ids)
              // Includes our own pre-dispatch 'sent' stamps so contact
              // fanout continues (codex r25).
              .whereIn('cancellation_notice_state', ['pending', 'pending_notify', 'sent'])
              .where('cancellation_notice_at', seriesToken)
              .first('id');
            const foreign = await db('appointment_reminders')
              .whereIn('scheduled_service_id', ids)
              .where(function notOurToken() {
                this.whereNot('cancellation_notice_at', seriesToken)
                  // A restored target's marker was cleared to NULL — the
                  // series no longer describes reality (r12).
                  .orWhereNull('cancellation_notice_at');
              })
              .where(function foreignOwner() {
                // A pending foreign claim = an adopter mid-send; a SENT
                // row stamped after our claim = an adopter that already
                // texted (codex r9). Either way the combined send would
                // double-text.
                this.whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
                  .orWhere(function freshSent() {
                    this.where('cancellation_notice_state', 'sent')
                      .where('updated_at', '>=', seriesToken);
                  });
              })
              .first('id');
            if (!own || foreign) {
              return { ok: false, code: 'notice_claim_lost', reason: 'series notice lease was reclaimed or partially adopted' };
            }
            // A restored target's claim columns are fully NULL and its
            // visit is live — the combined copy would be wrong (r17).
            const restored = await db('scheduled_services')
              .whereIn('id', ids)
              .whereNot('status', 'cancelled')
              .first('id');
            if (restored) {
              return { ok: false, code: 'appointment_restored', reason: 'a series target is live again' };
            }
            // Pre-stamp notify set (codex r23): the retryable revert must
            // restore pending_notify per row.
            // Captured ONCE (codex r27): the second contact's check runs
            // after the stamp and would overwrite the set with [].
            if (!Array.isArray(seriesSendOutcome.notifyRowIds)) {
              const notifyRows = await db('appointment_reminders')
                .whereIn('scheduled_service_id', ids)
                .where({ cancellation_notice_state: 'pending_notify' })
                .where('cancellation_notice_at', seriesToken)
                .select('id');
              seriesSendOutcome.notifyRowIds = notifyRows.map((r) => r.id);
            }
            // Durable pre-dispatch stamp for the group (codex r21/r22):
            // accepts our own prior stamp; zero rows = cleared mid-flight.
            const stamped = await db('appointment_reminders')
              .whereIn('scheduled_service_id', ids)
              .whereIn('cancellation_notice_state', ['pending', 'pending_notify', 'sent'])
              .where('cancellation_notice_at', seriesToken)
              .update({ cancellation_notice_state: 'sent', updated_at: new Date() });
            if (!stamped) {
              return { ok: false, code: 'notice_claim_lost', reason: 'group claims cleared before dispatch' };
            }
            // Post-stamp restored re-check (codex r23): a restoration
            // landing between the status scan and the stamp cleared one
            // target's claim without failing the multi-row stamp.
            const restoredLate = await db('scheduled_services')
              .whereIn('id', ids)
              .whereNot('status', 'cancelled')
              .first('id');
            if (restoredLate) {
              return { ok: false, code: 'appointment_restored', reason: 'a series target went live after the stamp' };
            }
            seriesSendOutcome.dispatchStarted = true;
            return { ok: true };
          },
        });
        if (noticeSent) {
          logger.info(`[appt-remind] Series cancellation notice sent for customer ${record.customer_id} - ${ids.length} appointment(s)`);
        }
        const emailed = !noticeSent && await notice.email(sendOutcome);
        await finalizeSeriesClaims(Boolean(noticeSent), { retryable: sendOutcome.retryable === true });
        reportOutcome(...cancellationNoticeReport(noticeSent, emailed));
      } else {
        await finalizeSeriesClaims(false);
        reportOutcome(false, 'Customer not found');
      }

      return { ...record, cancelledCount: ids.length };
      } catch (sendErr) {
        // Thrown lookup/pref/validation errors are retryable; a
        // dispatch-uncertain throw finalizes sent (r16) — silence beats a
        // double combined text.
        if (seriesSendOutcome
          && (seriesSendOutcome.dispatchUncertain === true || seriesSendOutcome.providerAccepted === true)) {
          await finalizeSeriesClaims(true);
        } else {
          await finalizeSeriesClaims(false, { retryable: true });
        }
        throw sendErr;
      }
    } catch (err) {
      logger.error(`[appt-remind] handleSeriesCancellation failed: ${err.message}`);
      reportOutcome(false, err.message);
      return null;
    }
  },
};

// Exposed so other appointment send paths (e.g. the en-route send in
// services/twilio.js, which has no Twilio delivery callback when the SMS is
// skipped locally) can raise the same deduped "no reachable channel" admin alert.
AppointmentReminders.alertNoReachableChannel = alertNoReachableChannel;

// Exposed so self-service booking paths (booking, estimate acceptance,
// call-created) can route their own confirmation SMS through the customer's
// account-level confirmation channel preference.
AppointmentReminders.deliverConfirmationByChannel = deliverConfirmationByChannel;

// Exposed so the tech-tracking send paths in services/twilio.js can honor the
// customer's account-level delivery channel (en_route_channel /
// tech_arrived_channel) with the same normalization and primary-profile
// resolution the appointment reminders use.
AppointmentReminders.apptChannel = apptChannel;
AppointmentReminders.resolveChannelPrefsRow = resolveChannelPrefsRow;
// Shared re-arm boundaries (see each function's own comment) — the dispatch
// and reschedule-sms compensating re-arms consult these instead of hardcoding
// the cron's 24.25h / start-in-the-future cutoffs.
AppointmentReminders.reminder72hStillReachable = reminder72hStillReachable;
AppointmentReminders.reminder24hStillReachable = reminder24hStillReachable;
AppointmentReminders.reminderFlagsCoveredByNotice = reminderFlagsCoveredByNotice;
AppointmentReminders.visitServiceNames = visitServiceNames;
// Shared appointment-notice fanout (recipient routing, opt-in holds,
// landline guard) — the admin reschedule notice sends through this instead
// of texting customers.phone directly, so appointment_notify_primary and
// service-contact routing always apply.
AppointmentReminders.safeSendAppointment = safeSendAppointment;
AppointmentReminders.handOffToOffice = handOffToOffice;
// Sanitized customer-facing service label (strips admin suffixes; the
// reminder row's stored value already folds in add-on lines) — shared so
// the admin reschedule notice renders the same label as every reminder.
AppointmentReminders.smsServiceLabelStored = smsServiceLabelStored;
// The email version of a reschedule or cancellation text that reached nobody
// (GATE_MOVE_NOTICE_EMAIL) — shared so the admin reschedule notice follows a
// failed text the same way handleReschedule does.
AppointmentReminders.deliverMoveNoticeEmail = deliverMoveNoticeEmail;
AppointmentReminders.confirmationDayOnly = confirmationDayOnly;

AppointmentReminders._test = {
  holdFreshCallBookedRow,
  FRESH_CALL_BOOKED_ROW_MS,
  confirmationDayOnly,
  isBookedAfterNoPick,
  render72hReminder,
  NO_PICK_REMINDER_KEY,
  safeSend,
  maskPhone,
  sanitizeLookupError,
  acceptedMixServiceName,
  estimateBackedServiceName,
  apptChannel,
  resolve72hChannel,
  resolve24hChannel,
  recheckFenced24hChannel,
  resolveConfirmationChannel,
  isOneTimeVisit,
  deliverAppointmentNotice,
  withReminderSendFence,
  sameDayDigestHelpers,
  deliverConfirmation,
  reminder24hWillSend,
  dayOnlyNow,
  deliverConfirmationByChannel,
  scheduledServiceApptTime,
  sendAppointmentNoticeEmail,
  getReminderPrefs,
  visitPrefsRow,
  liveReminderServiceLabel,
  buildMergedServiceLabel,
  appendHeldEstimateAcceptLine,
  callbackNumberHoldActiveForVisit,
  callbackNumberHoldConfirmedForVisit,
  moveNoticeStillCurrent,
  moveNoticeEmailAllowed,
  moveNoticeEmailKey,
  cancellationNoticeStamp,
  rescheduleWindowPhrase,
  rescheduleEmailWindow,
  bouncedNoticeKind,
  bouncedNoticeTime,
  cancellationNoticeReport,
};

// Exposed for unit tests (e.g. the shared line-type cache consolidation).
AppointmentReminders._internals = { isLandline };

// Shared with the OTHER booking-confirmation senders (estimate acceptance,
// call pipeline) so gate-on means link-first copy everywhere, not only for
// this service's own confirmation path.
AppointmentReminders.renderAppointmentPageTemplate = renderAppointmentPageTemplate;
// Exported for the other two confirmation senders (call-recording-processor,
// estimate-public) so all three quote the arrival window identically.
AppointmentReminders.confirmationArrivalWindow = confirmationArrivalWindow;
// Per-row customer-facing label (parent + add-ons) — the grouped appointment
// page / calendar list members with it (codex #3609 r15/r16).
AppointmentReminders.buildServiceLabel = buildServiceLabel;
AppointmentReminders.stopServiceNames = stopServiceNames;
// The visit's ET start instant, shared with BOTH card-fee rails
// (estimate-card-holds, appointment-card-request) and the deferred-replay
// registry. It lived only in _test until 2026-09-03, so every prod
// destructure got undefined and the cancel previews fell into their
// fail-closed "fee may apply" branch for every secured visit.
AppointmentReminders.scheduledServiceApptTime = scheduledServiceApptTime;
// Same composition for callers that already hold the row (joined reads).
AppointmentReminders.composeScheduledApptTime = composeScheduledApptTime;

// The visit-aware prefs row for the call-booking confirmation email and the
// deferred-replay recheck (app property scope, PR 3).
AppointmentReminders.visitPrefsRow = visitPrefsRow;
// GATE_DAY_ONLY_PROMISE part B2: the move-notice senders (services/day-only-move-notice.js) ask whether the customer's
// 24-hour reminder will really be sent before promising only the day.
AppointmentReminders.getReminderPrefs = getReminderPrefs;
AppointmentReminders.resolveConfirmationChannel = resolveConfirmationChannel;
AppointmentReminders.reminder24hWillSend = reminder24hWillSend;
// GATE_DAY_ONLY_PROMISE part E: the office's bulk read of the same answer (the phone-script hint).
AppointmentReminders.loadReminder24hAnswers = loadReminder24hAnswers;
AppointmentReminders.loadVisitReminder24hAnswers = loadVisitReminder24hAnswers;
AppointmentReminders.loadBookingReminder24hAnswers = loadBookingReminder24hAnswers;

// The 72-hour reminder's effective channel (email-first for one-time visits
// under GATE_REMINDER_72H_EMAIL_FIRST), for the make-room check
// (scheduling/booking-make-room.js), which reads the settings through
// getReminderPrefs above.
AppointmentReminders.resolve72hChannel = resolve72hChannel;
AppointmentReminders.resolve24hChannel = resolve24hChannel;

// classifyDeliveryCertainty verdict -> replay result.
const REPLAY_DELIVERY_RESULT = Object.freeze({
  sent: { sent: true },
  not_sent: { sent: false, reason: 'not_sent' },
  unknown: { sent: false, reason: 'delivery_uncertain' },
});

// Has a confirmation text for this visit been logged to this phone? The one
// per-visit check shared by the replay below and the call pipeline's contact
// fan-out, so neither sender repeats the other. sms_log carries the visit on
// every send made with appointmentId (twilio.js stamps
// metadata.scheduled_service_id through noticeScope); a queued copy writes it
// itself. Matches the phone on its last 10 digits (sms_log holds the E.164
// the sender normalized; a slot phone may be stored formatted), ignores a
// definitively failed attempt (it delivered nothing) and spans the visit's
// lifetime (a reprocess days later must not resend). Throws on an unreadable
// log: each caller picks its own failure posture.
async function confirmationLoggedForVisitPhone({ scheduledServiceId, phone }) {
  const contactKey = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!scheduledServiceId || !contactKey) return false;
  const priorSend = await db('sms_log')
    .where({ message_type: 'confirmation' })
    .whereRaw("right(regexp_replace(coalesce(to_phone, ''), '\\D', '', 'g'), 10) = ?", [contactKey])
    .whereRaw('metadata::text like ?', [`%${scheduledServiceId}%`])
    .whereRaw("coalesce(status, '') not in ('failed', 'undelivered', 'canceled')")
    .first('id');
  return !!priorSend;
}
AppointmentReminders.confirmationLoggedForVisitPhone = confirmationLoggedForVisitPhone;

// Send ONE service contact the same appointment confirmation text the primary
// got, for a visit that is still confirmed and ahead. Used when an on-site
// recipient answers YES to the opt-in ask AFTER the booking confirmation went
// out (owner 2026-10-02: the caller and the on-site person both get it). When
// it answers the recipient's own YES (inReplyToYes) it rides
// conversationalContext like the other inbound-reply senders; a retry honors
// the send window with the service-contact trust floor. It renders the SAME
// `appointment_confirmation` template ladder as deliverConfirmation and honors
// the same holds (the visit's callback-number hold, the account's confirmation
// choices, the visit's own pending confirmation). The slot, window, reminders
// and the primary's own confirmation are untouched. Deduped on sms_log for the
// visit's lifetime: the same phone (last 10), message_type 'confirmation' and
// visit is never re-sent. Returns { sent, reason }; the caller decides which
// reasons are final (recipient-optin's REPLAY_TERMINAL_REASONS).
// Replay stage 1 — the visit: { reason } when nothing can be sent for it now,
// else its rows. Throws on an unreadable read (the replay retries).
async function replayVisit({ customerId, scheduledServiceId }) {
  const [svc, reminder = {}, acct, apptTime] = await Promise.all([
    // Only a confirmed visit (not over, called off, under way or being rescheduled).
    db('scheduled_services').where({ id: scheduledServiceId, customer_id: customerId, status: 'confirmed' })
      .first('id', 'service_type'),
    // A CANCELLED reminder row means the slot was pulled.
    db('appointment_reminders').where({ scheduled_service_id: scheduledServiceId })
      .first('cancelled', 'service_type', 'confirmation_sent'),
    db('customers').where({ id: customerId }).first(),
    // The canonical customer-promised arrival (reservation arrival: a
    // combined allocation's later member resolves to the group's arrival,
    // not its own work slot).
    scheduledServiceApptTime(scheduledServiceId, { throwOnError: true }),
  ]);
  if (!svc || reminder.cancelled || !(apptTime?.getTime() > Date.now())) return { reason: 'visit_not_live' };
  // The visit's own confirmation is still pending (held for the send window
  // or a move): its fan-out owns this recipient now. Wait for it; once it
  // has gone out the dedupe sees it and ends the replay.
  if (reminder.confirmation_sent === false) return { reason: 'primary_confirmation_pending' };
  // A callback-number hold (the caller disclaimed the number the visit was
  // booked under) holds every appointment text for the visit, exactly as
  // safeSendAppointment holds them; it fails closed, and can clear later.
  if (await callbackNumberHoldActiveForVisit(scheduledServiceId)) return { reason: 'callback_number_hold' };
  return { svc, reminder, acct, apptTime };
}

// Replay stage 2 — the recipient: { reason } when this phone gets no text,
// else the resolved contact. Throws on an unreadable read (the replay retries).
async function replayRecipient({ customerId, scheduledServiceId, contactKey, acct }) {
  // The account's confirmation choices apply to this text exactly as to the
  // primary's: confirmations off or an email-only channel = no text.
  const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
  if (prefs.unavailable) throw new Error('prefs unavailable');
  if (!prefs.appointmentConfirmation || !prefs.smsEnabled || apptChannel(prefs.confirmationChannel) === 'email') return { reason: 'sms_not_chosen' };
  // Revalidated at send time (a retry can run from the sweep days after the
  // YES): the phone must still be one of the account's appointment
  // recipients through the SAME resolver every appointment text uses (slot
  // membership, consent stamp, the per-phone unconsented hold), and its
  // opt-in for this customer must still be confirmed. The opt-in row is read
  // directly so an unreadable one throws (retry), never reads as a refusal.
  const recipient = getAppointmentContacts(acct, prefs.raw).find((c) => String(c.phone).replace(/\D/g, '').slice(-10) === contactKey);
  const optin = await db('recipient_optin').where({ customer_id: customerId, phone_key: contactKey }).first('status');
  if (!recipient || optin?.status !== 'confirmed') return { reason: 'not_a_recipient' };
  // The contact's own choice (contact login): declined confirmations = no text.
  const ContactPrefs = require('./contact-notification-prefs');
  if (ContactPrefs.contactPrefsLive()
    && !ContactPrefs.contactAllows(await ContactPrefs.getContactPrefRow(customerId, contactKey), 'appointment_confirmation', 'sms')) {
    return { reason: 'sms_not_chosen' };
  }
  if (await confirmationLoggedForVisitPhone({ scheduledServiceId, phone: contactKey })) return { reason: 'already_sent' };
  return { recipient };
}

// The day-only decision for a send made NOW outside the reminder scan (the service-contact replay, a bounce's email
// recovery): the SAME shared decision a fresh send uses, on the customer's CURRENT preferences
// (reminder24hWillSend) and the full eligibility. Any error or unreadable preferences: false, and the caller
// sends window copy.
async function dayOnlyNow({ customerId, scheduledServiceId, apptTime, ignoreLevel = false }) {
  try {
    const prefs = await getReminderPrefs(customerId, { scheduledServiceId });
    if (prefs.unavailable) return false;
    return await dayOnlyForSend({ id: scheduledServiceId, startAt: apptTime, reminder24hEnabled: reminder24hWillSend(prefs), ...(ignoreLevel ? { ignoreLevel: true } : {}) });
  } catch {
    return false;
  }
}

async function sendConfirmationToServiceContact({ customerId, scheduledServiceId, phone, inReplyToYes = false } = {}) {
  const contactKey = String(phone || '').replace(/\D/g, '').slice(-10);
  if (!customerId || !scheduledServiceId || !contactKey) return { sent: false, reason: 'missing_input' };
  try {
    const visit = await replayVisit({ customerId, scheduledServiceId });
    if (visit.reason) return { sent: false, reason: visit.reason };
    const { svc, reminder, acct, apptTime } = visit;
    const { recipient, reason } = await replayRecipient({ customerId, scheduledServiceId, contactKey, acct });
    if (reason) return { sent: false, reason };
    const reschedule = await buildRescheduleLink(scheduledServiceId, { customerId });
    // GATE_DAY_ONLY_PROMISE: the replay tells the same story as the primary's confirmation (a visit whose latest promise
    // is an hour reads 'hour' and keeps the window copy).
    const dayOnly = await dayOnlyNow({ customerId, scheduledServiceId, apptTime });
    const ladder = {};
    const body = await renderConfirmationBody({
      scheduledServiceId,
      customerId,
      ladder,
      dayOnly,
      rescheduleUrl: reschedule.url,
      firstName: firstNameFrom(recipient.name),
      // Same words as the primary's confirmation: every service of the stop.
      serviceLabel: await liveReminderServiceLabel({ ...reminder, service_type: reminder.service_type || svc.service_type }, { phrase: true }),
      date: formatDate(apptTime),
      time: formatTime(apptTime),
      day: formatDay(apptTime),
      rescheduleLine: reschedule.line,
    });
    if (!body) return { sent: false, reason: 'template_unavailable' };
    const result = await sendCustomerMessage({
      to: recipient.phone,
      body,
      channel: 'sms',
      audience: 'customer',
      purpose: 'appointment_confirmation',
      customerId,
      appointmentId: scheduledServiceId,
      renderedSlotMs: apptTime.getTime(),
      // A day-only text quoted no window: the audit records no slot, only the day marker (DAY_PROMISE_META).
      ...(ladder.dayOnly === true ? { promisedWindowUnknown: true } : {}),
      identityTrustLevel: 'service_contact_authorized',
      // Only the immediate answer to the recipient's own YES is a reply; a
      // sweep retry honors the send window (a held send stays retryable).
      conversationalContext: inReplyToYes === true,
      metadata: {
        original_message_type: 'confirmation',
        appointment_contact_role: recipient.role,
        scheduled_service_id: scheduledServiceId,
        entry_point: 'recipient_optin_confirmed_replay',
        ...(ladder.dayOnly === true ? { ...require('./time-promise').DAY_PROMISE_META, ...dayGuardMeta(apptTime.getTime()) } : {}),
      },
    });
    // The shared delivery verdict (disabled template / owner-silence sentinels
    // read as not_sent even with sent:true): definitely not sent = retryable;
    // uncertain may have reached the person = final, never resent.
    return REPLAY_DELIVERY_RESULT[classifyDeliveryCertainty(result)];
  } catch (err) {
    // A send that threw AFTER the provider took it (err.providerOutcome) may
    // have reached the person: final, never resent.
    if (err?.providerOutcome && classifyDeliveryCertainty(err.providerOutcome) !== 'not_sent') {
      logger.warn(`[appt-remind] confirmation replay threw after the provider handoff (${err.name}); not retried`);
      return { sent: false, reason: 'delivery_uncertain' };
    }
    // An unreadable visit / prefs / dedupe read fails CLOSED and retries.
    logger.warn(`[appt-remind] confirmation replay to service contact failed (${err.name})`);
    return { sent: false, reason: 'error' };
  }
}
// The call pipeline closes the 24h reminder after its own confirmation text (see the function).
AppointmentReminders.closeDayBeforeForBookingText = closeDayBeforeForBookingText;
AppointmentReminders.sendConfirmationToServiceContact = sendConfirmationToServiceContact;
AppointmentReminders.revalidateDelayedDaySend = revalidateDelayedDaySend;
// GATE_DAY_ONLY_PROMISE part B2: the move-notice senders (services/day-only-move-notice.js) build their day fields with the same helper.
AppointmentReminders.dayGuardMeta = dayGuardMeta;

// Shared with twilio.js's en-route/arrival senders (owner ruling
// 2026-09-25) — see the function's own comment.
AppointmentReminders.callbackNumberHoldActiveForVisit = callbackNumberHoldActiveForVisit;
// Tri-state reader for appointment-card-request's email-only path (finding
// #1, round 4) — see the function's own comment for why a fail-closed
// boolean is wrong there.
AppointmentReminders.callbackNumberHoldConfirmedForVisit = callbackNumberHoldConfirmedForVisit;

// The statuses the send loop skips: auto-dispatch's post-move reminder check
// reads the same list (Codex #6208 r23 P2).
AppointmentReminders.REMINDER_BLOCKING_STATUSES = REMINDER_BLOCKING_STATUSES;
// Can this reminder row still send? Not when it is cancelled, or carries a
// non-delivering marker: sibling-suppressed (its slot owner carries the
// messaging) or a pre-closed windowless placeholder. One rule for callers
// that judge a stale appointment_time (Codex #6208 r24 P2).
AppointmentReminders.reminderRowCanSend = (row) => !!row
  && row.cancelled !== true && row.suppressed_by_sibling !== true && row.windows_preclosed !== true;

function describeHeldNoShowSms(outcome, name, scheduledServiceId) {
  const isCallbackHold = outcome.lastCode === 'CALLBACK_NUMBER_HOLD' || outcome.blockedCode === 'CALLBACK_NUMBER_HOLD';
  const isPrefsUnavailable = outcome.lastCode === 'PREFERENCES_UNAVAILABLE' || outcome.blockedCode === 'REMINDER_PREFERENCES_HOLD';
  const { fitAction } = require('./admin-alert-names');
  if (isCallbackHold) {
    return {
      reason: 'callback_number_hold',
      logReason: 'callback number check hold',
      action: fitAction('Schedule', name, [
        (w) => `verify ${w}'s number for no-show`,
        () => 'verify number before no-show text',
      ]),
      why: 'A callback-number check held the no-show text; verify the number and preferences before reaching out.',
      doneWhen: 'callback_number_verified',
      detail: `The no-show text for ${name} (visit ${scheduledServiceId}) was held by a callback-number check. Verify the customer's phone number and contact preferences before contacting them.`,
    };
  }
  if (isPrefsUnavailable) {
    return {
      reason: 'preferences_unavailable',
      logReason: 'notification preferences unreadable',
      action: fitAction('Schedule', name, [
        (w) => `check ${w}'s no-show text settings`,
        (w) => `check ${w}'s settings for no-show`,
        () => 'check settings before no-show text',
      ]),
      why: 'Preferences could not be read, so the no-show text was held; verify the number and SMS permissions first.',
      doneWhen: 'preferences_verified',
      detail: `The no-show text for ${name} (visit ${scheduledServiceId}) was held because notification preferences were unreadable. Verify the customer's phone number and channel permissions before sending a no-show text.`,
    };
  }
  return {
    reason: outcome.lastCode || outcome.blockedCode || 'delivery_failed',
    logReason: `delivery failed (${outcome.lastCode || outcome.blockedCode || 'unknown'})`,
    action: fitAction('Schedule', name, [
      (w) => `check ${w}'s no-show text delivery`,
      () => 'check no-show text delivery',
    ]),
    why: 'The no-show text could not be delivered automatically; check delivery and contact permissions first.',
    doneWhen: 'delivery_checked',
    detail: `The no-show text for ${name} (visit ${scheduledServiceId}) could not be delivered automatically${outcome.lastCode ? ` (${outcome.lastCode})` : ''}. Check delivery status and contact permissions before reaching out.`,
  };
}

async function alertHeldNoShowSms({ customer, scheduledServiceId, customerId, outcome }) {
  const isIntentionalHold = outcome.blockedCode === 'STREET_LEVEL_HOLD'
    || outcome.blockedCode === 'VISIT_ON_HOLD'
    || outcome.blockedCode === 'MOVE_HOLD';
  if (isIntentionalHold) {
    logger.info(`[appt-remind] No-show notice intentionally held for ${scheduledServiceId} (${outcome.blockedCode})`);
    return;
  }
  const { fullName } = require('./admin-alert-names');
  const name = fullName(customer) || 'the customer';
  const copy = describeHeldNoShowSms(outcome, name, scheduledServiceId);
  // No retry rail carries a no-show notice (the dispatcher's one click
  // is the send): say so loudly and bell the office rather than log
  // "sent" over a hold (in-session review on f9945dc89).
  logger.warn(`[appt-remind] No-show notice NOT sent for ${scheduledServiceId}: ${copy.logReason} — office to follow up`);
  try {
    const { raiseAdminAlert } = require('./admin-alert-compose');
    await raiseAdminAlert('appointment', {
      area: 'Schedule',
      action: copy.action,
      why: copy.why,
      severity: 'needs-you',
      link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
      subject: { type: 'visit', id: String(scheduledServiceId) },
      doneWhen: copy.doneWhen,
      who: 'person',
    }, {
      bell: true,
      refreshOnDedupe: true,
      dedupeKey: `no-show-notice-held:${scheduledServiceId}`,
      detail: copy.detail,
      metadata: { scheduledServiceId, customerId, reason: copy.reason },
    });
  } catch (bellErr) {
    logger.error(`[appt-remind] no-show hold bell failed for ${scheduledServiceId}: ${bellErr.message}`);
  }
}

// A HELD email due to unreadable preferences has no retry rail here either —
// bell the office (GitHub codex r4 P1). Intentional holds (street_level_hold /
// visit_on_hold / move_hold) deliberately suppress delivery and must not ask
// staff to contact the customer.
async function alertHeldNoShowEmail({ customer, scheduledServiceId, customerId, noShowEmail }) {
  if (!noShowEmail?.held || noShowEmail.reason !== 'preferences_unavailable') return;
  logger.warn(`[appt-remind] no-show email for ${scheduledServiceId} held: ${noShowEmail.reason}`);
  try {
    const { raiseAdminAlert } = require('./admin-alert-compose');
    const { fullName, fitAction } = require('./admin-alert-names');
    const name = fullName(customer) || 'the customer';
    await raiseAdminAlert('appointment', {
      area: 'Schedule',
      action: fitAction('Schedule', name, [
        (w) => `check ${w}'s no-show email settings`,
        (w) => `check ${w}'s settings for no-show`,
        () => 'check settings before no-show email',
      ]),
      why: 'Preferences could not be read, so the no-show email was held; verify the email and permissions first.',
      severity: 'needs-you',
      link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
      subject: { type: 'visit', id: String(scheduledServiceId) },
      doneWhen: 'preferences_verified',
      who: 'person',
    }, {
      bell: true,
      dedupeKey: `no-show-email-held:${scheduledServiceId}`,
      detail: `The no-show email for ${name} (visit ${scheduledServiceId}) was held because notification preferences were unreadable. Verify the customer's email address and channel permissions before sending a no-show email.`,
      metadata: { scheduledServiceId, customerId },
    });
  } catch (bellErr) {
    logger.error(`[appt-remind] no-show email hold bell failed for ${scheduledServiceId}: ${bellErr.message}`);
  }
}

AppointmentReminders.renderConfirmationBody = renderConfirmationBody;
AppointmentReminders._alertHeldNoShowSms = alertHeldNoShowSms;
AppointmentReminders._alertHeldNoShowEmail = alertHeldNoShowEmail;
module.exports = AppointmentReminders;
