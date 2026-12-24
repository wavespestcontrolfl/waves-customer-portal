const twilio = require("twilio");
const config = require("../config");
const db = require("../models/db");
const logger = require("./logger");
const smsTemplatesRouter = require("../routes/admin-sms-templates");
const { shortenOrPassthrough } = require("./short-url");
const { redactOfferLinks } = require("../utils/offer-link-redaction");
const { normalizeGsmPunctuation } = require("./messaging/gsm-normalize");
const { stripSmsUrlScheme } = require("./messaging/sms-link-policy");
const { formatTechnicianForCustomer } = require("../utils/technician-name");
const { publicPortalUrl } = require("../utils/portal-url");
const { lockSmsPhone } = require("../utils/customer-comms-lock");

function standaloneMetadataPatch(options) {
  if (!options?.standaloneContact && !options?.onsiteContact) return {};
  return {
    standalone_contact: true,
    ...(options.onsiteContact ? { onsite_contact: true } : {}),
    ...(options.onSiteVisitId ? { scheduled_service_id: options.onSiteVisitId } : {}),
  };
}

function touchpointMetadataPatch(options, sentToKnownOwnerPhone) {
  const standalone = Boolean(options?.standaloneContact || options?.onsiteContact);
  const meta = { ...(sentToKnownOwnerPhone ? { to_owner_phone_at_send: true } : {}), ...standaloneMetadataPatch(options) };
  return {
    ...(standalone ? { standaloneContact: true } : {}),
    ...(Object.keys(meta).length ? { metadata: meta } : {}),
  };
}

// Owner/admin SMS controls.
//
// 25+ places in the codebase send SMS to the operator's personal phone
// — new-lead alerts, billing crons, BI briefings, SEO digests, missed
// appointments, etc. — and most of them have hardcoded phone fallbacks
// like '+19413187612' / '+19415993489'. Legacy internal/admin alert SMS
// to those phones is redirected to Waves admin notifications before Twilio.
// When OWNER_SMS_DISABLED='true', sendSMS() also suppresses any remaining
// non-alert send whose recipient matches a known owner phone.
//
// Toggleable via env var so the kill switch is reversible without a
// deploy: set OWNER_SMS_DISABLED=true on Railway → silence; unset
// or set to anything else → restore.
const HARDCODED_OWNER_FALLBACKS = ["+19413187612", "+19415993489"];

// The arrival text names the visit ("has arrived for your Pest Control
// Re-Service"), not a bare "your service" (owner directive 2026-09-24).
// The label comes from the reminder path's own resolver (buildServiceLabel:
// strips admin suffixes, joins add-ons) so the arrival text reads like the
// reminders the customer already received. Best-effort: a failed lookup
// falls back to "service" rather than dropping the arrival notice.
async function arrivedServiceLabel(scheduledServiceId, override) {
  if (override) return override;
  if (!scheduledServiceId) return "service";
  try {
    const visit = await db("scheduled_services").where({ id: scheduledServiceId }).first("service_type");
    if (!visit) return "service";
    const label = await require("./appointment-reminders").buildServiceLabel(scheduledServiceId, visit.service_type);
    return label || "service";
  } catch (err) {
    logger.warn(`[twilio] tech_arrived service label lookup failed for ${scheduledServiceId}: ${err.message}`);
    return "service";
  }
}

function smsHandoffContext(reservation) {
  return { reservationId: (reservation && reservation.reservationId) || null };
}

async function buildVisitRecipientTrackUrl(origin, recipientToken) {
  try {
    const { shortUrl } = await require('./short-url').createShortCode(`${origin}/track/${recipientToken}`, {
      kind: 'tracking', entityType: 'visit_text_recipients', expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    return shortUrl || null;
  } catch (err) {
    logger.warn(`[twilio] visit recipient tracker link not shortened (code=${(err && err.code) || 'none'})`);
    return null;
  }
}

function mergeCoveredPhones(target, served) {
  if (!target) return null;
  for (const p of served || []) target.add(p);
  return target;
}

function attemptFloorOf(svcs, fallback) {
  const times = svcs.filter((s) => s.track_state === 'en_route' && s.en_route_at).map((s) => new Date(s.en_route_at).getTime());
  if (!times.length && fallback) times.push(new Date(fallback).getTime());
  const valid = times.filter((t) => Number.isFinite(t));
  return valid.length ? new Date(Math.min(...valid) - 5000) : null;
}

async function seedGroupEnRouteCovered(row) {
  const { dateOnlyString } = require('../utils/date-only');
  const svcs = await db('scheduled_services').where({ visit_id: row.visit_id }).select('id', 'scheduled_date', 'window_start', 'en_route_at', 'track_state');
  if (!svcs.length) return new Set();
  const seen = new Set();
  const claimKeyById = new Map(svcs.map((s) => [String(s.id), `en_route:${dateOnlyString(s.scheduled_date) || ''}T${s.window_start ? String(s.window_start).slice(0, 5) : ''}`]));
  const ids = svcs.map((s) => s.id);
  const recs = await db('visit_text_recipients').whereIn('scheduled_service_id', ids).select('scheduled_service_id', 'phone_e164', 'deliveries');
  for (const r of recs) {
    const val = r.deliveries && typeof r.deliveries === 'object' ? r.deliveries[claimKeyById.get(String(r.scheduled_service_id))] : null;
    if (val && val !== 'preclaimed_past_stage') seen.add(r.phone_e164);
  }
  const floor = attemptFloorOf(svcs, row.en_route_at);
  if (floor) {
    const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
    const logs = await excludeUnresolvedSendReservations(
      db('sms_log').where({ customer_id: row.customer_id, message_type: 'tech_en_route' }),
    )
      .where('created_at', '>=', floor)
      .whereRaw("(metadata->>'scheduled_service_id' = ANY(?) OR metadata->>'notificationEventKey' LIKE ?)", [ids.map(String), `visit:${row.visit_id}:en-route:%`])
      .whereRaw("coalesce(status, '') not in ('failed', 'undelivered', 'canceled', 'sending')").pluck('to_phone');
    for (const p of logs) if (p) seen.add(p);
  }
  return seen;
}

async function resolveSiblingEnRouteInputs(row, ctx) {
  if (ctx?.coveredPhones) return { coveredPhones: ctx.coveredPhones, techName: ctx.techName || null, etaMinutes: ctx.etaMinutes ?? null };
  try {
    const coveredPhones = await seedGroupEnRouteCovered(row);
    const tech = row.technician_id ? await db('technicians').where({ id: row.technician_id }).first('name').catch(() => null) : null;
    return { coveredPhones, techName: ctx?.techName || tech?.name || null, etaMinutes: ctx?.etaMinutes ?? null };
  } catch (err) {
    logger.warn(`[twilio] grouped en-route covered lookup failed for ${row.id}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

async function dispatchAdminOnSiteEnRoute({ scheduledServiceId, customerId, techName, etaMinutes, callbackNumberHoldActive, coveredPhones = null }) {
  const vr = require('./call-visit-recipient');
  if (!scheduledServiceId || !vr.onsiteAutoTextsGateLive()) return;
  const holdFn = callbackNumberHoldActive === undefined ? require('./appointment-reminders').callbackNumberHoldActiveForVisit : null;
  if (callbackNumberHoldActive === true || (typeof holdFn === 'function' && await holdFn(scheduledServiceId))) return;
  const origin = publicPortalUrl();
  const context = { techName: formatTechnicianForCustomer({ name: techName }), etaMinutes, trackUrlFor: (t) => buildVisitRecipientTrackUrl(origin, t) };
  await vr.notifyVisitRecipients({ scheduledServiceId, kind: 'en_route', customerId, excludePhones: [], adminOnSiteOnly: true, context, coveredPhones });
}

// Who among the people named for one visit gets its on-the-way text. A quiet home that speaks for its run of homes
// (run_lent, first-stop-run.js) keeps its own rule for them: on-site contacts only.
const visitPeopleMode = (prefs, accountContacts) => require('./call-visit-recipient').dispatchModeForContacts(prefs.run_lent ? 0 : accountContacts);

// A visit whose on-the-way text an earlier home of the same run already sent (first-stop-run.js): the people named for
// THIS visit alone were not on that text, so they still get their own, exactly when the home's own rules allow it.
// notifyVisitRecipients sends once per visit and person, so the on-site dispatch that follows repeats nothing.
async function dispatchVisitPeopleEnRoute({ scheduledServiceId, customerId, techName, etaMinutes, coveredPhones = null }) {
  const vr = require('./call-visit-recipient');
  try {
    const prefs = await TwilioService._visitPrefsFor(customerId, scheduledServiceId, 'en_route');
    if (!prefs?.tech_en_route || visitPeopleMode(prefs, 1) !== 'all') return;
    if (await require('./appointment-reminders').callbackNumberHoldActiveForVisit?.(scheduledServiceId)) return;
    const origin = publicPortalUrl();
    const context = { techName: formatTechnicianForCustomer({ name: techName }), etaMinutes, trackUrlFor: (t) => buildVisitRecipientTrackUrl(origin, t) };
    await vr.notifyVisitRecipients({ scheduledServiceId, kind: 'en_route', customerId, excludePhones: [], context, coveredPhones });
  } catch (err) {
    logger.error(`[twilio] on-the-way text to the people named for visit ${scheduledServiceId} failed: ${err.message}`);
  }
}

async function dispatchGroupedSiblingEnRoute(row, ctx = null) {
  const vr = require('./call-visit-recipient');
  if (!row?.id || !row.visit_id || !vr.onsiteAutoTextsGateLive()) return;
  const holdFn = require('./appointment-reminders').callbackNumberHoldActiveForVisit;
  if (typeof holdFn === 'function' && await holdFn(row.id)) return;
  const inputs = await resolveSiblingEnRouteInputs(row, ctx);
  if (!inputs) return;
  const origin = publicPortalUrl();
  const context = { techName: formatTechnicianForCustomer({ name: inputs.techName || 'Your Waves technician' }), etaMinutes: inputs.etaMinutes, trackUrlFor: (t) => buildVisitRecipientTrackUrl(origin, t) };
  await vr.notifyGroupedSiblingAdminOnSite({ scheduledServiceId: row.id, kind: 'en_route', customerId: row.customer_id, coveredPhones: inputs.coveredPhones, context, includeSelf: !ctx });
}

function enRouteContactTrackVars(customerContact, customer, contact, trackClause, trackUrl) {
  return customerContact.enRouteTrackerVarsForContact(customer, contact, { trackClause, trackUrl });
}

function normalizePhone(p) {
  if (!p || typeof p !== "string") return "";
  // Canonicalize to bare digits. SMS recipient strings arrive in mixed
  // formats — env-var literals (`+19413187612`), user input
  // (`(941) 318-7612` / `941-318-7612`), JS string concat
  // (`19413187612`) — so reduce both sides of every comparison to a
  // single form. US numbers also vary on whether the country-code `1`
  // is included; strip a leading `1` from 11-digit numbers so the
  // 10-digit and 11-digit forms collide.
  let d = p.replace(/\D/g, "");
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  return d;
}

// Mask a phone for logging: keep only the last 4 digits.
function maskPhone(p) {
  const d = normalizePhone(p);
  return d.length >= 4 ? `***${d.slice(-4)}` : "***";
}

function sanitizeTwilioError(value) {
  if (!value) return "";
  return String(value)
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[redacted-phone]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function formatTwilioSendError(err) {
  if (!err) return "Twilio send failed";
  const parts = [];
  if (err.code) parts.push(`Twilio ${err.code}`);
  if (err.status) parts.push(`HTTP ${err.status}`);
  if (err.message) parts.push(sanitizeTwilioError(err.message));
  return parts.filter(Boolean).join(": ") || "Twilio send failed";
}

function isDefinitiveTwilioRejection(err) {
  const transportSignal = `${err?.code || ""} ${err?.message || ""}`.toLowerCase();
  if (/timeout|timed out|econnreset|etimedout|socket hang up/.test(transportSignal)) return false;
  const status = Number(err?.status);
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408;
}

async function sendCustomerPolicySms(input) {
  if (input.purpose === "marketing" && input.consentBasis?.status !== "opted_in") {
    throw new Error("Marketing SMS requires explicit opted-in consent basis");
  }
  const { consentBasis, metadata, messageType, ...sendFields } = input;
  const { sendCustomerMessage } = require("./messaging/send-customer-message");
  const result = await sendCustomerMessage({
    channel: "sms",
    audience: "customer",
    identityTrustLevel: "phone_matches_customer",
    ...sendFields,
    consentBasis,
    metadata: {
      original_message_type: messageType,
      ...(metadata || {}),
    },
  });
  if (result && result.sent === false && result.blocked !== true) {
    throw new Error(result.reason || result.code || "SMS provider send failed");
  }
  return result;
}

function getOwnerPhoneSet() {
  const candidates = [
    process.env.OWNER_PHONE,
    process.env.ADAM_PHONE,
    process.env.ADAM_CELL,
    process.env.ADMIN_PHONE,
    process.env.WAVES_OFFICE_PHONE,
    process.env.WAVES_ADMIN_PHONE,
    ...HARDCODED_OWNER_FALLBACKS,
  ];
  return new Set(candidates.map(normalizePhone).filter(Boolean));
}

function isKnownOwnerPhone(to) {
  return getOwnerPhoneSet().has(normalizePhone(to));
}

function isOwnerSmsSilenced(to) {
  if (process.env.OWNER_SMS_DISABLED !== "true") return false;
  return isKnownOwnerPhone(to);
}

function isInternalAdminAlertType(messageType) {
  const type = String(messageType || "").toLowerCase();
  return type === "internal_alert" || type === "admin_alert";
}

function buildInternalAlertPayload(body, options = {}) {
  const text = String(body || "").trim();
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const title = String(options.notificationTitle || lines[0] || "Internal admin alert").slice(0, 180);
  const notificationBody = options.notificationBody || (lines.length > 1 ? lines.slice(1).join("\n") : text);
  return {
    title,
    body: notificationBody ? String(notificationBody).slice(0, 1500) : null,
    link: options.link || "/admin/dashboard",
    originalMessageType: options.messageType || null,
  };
}

function internalAlertNotificationDelivered(stats) {
  if (!stats || stats.error) return false;
  if (stats.bellWritten) return true;
  return Number(stats.push?.sent || 0) > 0;
}

function auditInternalAlertDeliveryIssue(details) {
  try {
    const { auditInternalAdminAlertDeliveryIssue } = require("./audit-log");
    auditInternalAdminAlertDeliveryIssue(details);
  } catch (err) {
    logger.error(`[twilio] internal alert delivery audit failed: (code=${err?.code || 'none'})`);
  }
}

async function notifySmsGuardBlocked({ to, body, reason, messageType }) {
  try {
    const { triggerNotification } = require("./notification-triggers");
    await triggerNotification("internal_admin_alert", {
      title: "SMS guard blocked outbound message",
      body: [
        `Reason: ${reason}`,
        `Message type: ${messageType || "n/a"}`,
        `Recipient: ${maskPhone(to)}`,
        `Body length: ${body?.length || 0}`,
      ].join("\n"),
      link: "/admin/communications#tab=templates",
      originalMessageType: "sms_guard_blocked",
      originalToMasked: maskPhone(to),
    });
  } catch (err) {
    logger.error(`[sms-guard] blocked-send admin notification failed: (code=${err?.code || 'none'})`);
  }
}

async function redirectInternalAdminSmsToNotification(to, body, options = {}) {
  if (options.allowOwnerSms === true) return null;
  if (!isKnownOwnerPhone(to) || !isInternalAdminAlertType(options.messageType)) return null;

  const payload = buildInternalAlertPayload(body, options);
  try {
    const { triggerNotification } = require("./notification-triggers");
    const stats = await triggerNotification("internal_admin_alert", {
      ...payload,
      originalToMasked: maskPhone(to),
    });
    if (stats?.suppressed || stats?.policySilenced) {
      // An intentional preference/policy stop is not a delivery outage.
      return { success: true, sid: 'internal-admin-notification-suppressed', suppressed: true };
    }
    if (!internalAlertNotificationDelivered(stats)) {
      logger.warn(
        `[twilio] internal alert notification redirect did not deliver; suppressed owner/admin SMS fallback (messageType=${options.messageType || "n/a"}, to=${maskPhone(to)}, bodyLen=${body?.length || 0})`,
      );
      auditInternalAlertDeliveryIssue({
        outcome: "undelivered",
        message_type: options.messageType || null,
        to_masked: maskPhone(to),
        body_length: body?.length || 0,
        title: payload.title,
        link: payload.link,
        reason: "notification_redirect_undelivered",
        stats,
      });
      return {
        success: true,
        sid: "internal-admin-notification-undelivered",
        suppressed: true,
        notificationRedirected: false,
        notificationUndelivered: true,
      };
    }
    logger.info(
      `[twilio] redirected owner/admin SMS to Waves notification (messageType=${options.messageType || "n/a"}, to=${maskPhone(to)}, bodyLen=${body?.length || 0})`,
    );
    return {
      success: true,
      sid: "internal-admin-notification",
      suppressed: true,
      notificationRedirected: true,
    };
  } catch (err) {
    logger.error(`[twilio] internal alert notification redirect failed; suppressed owner/admin SMS fallback: (code=${err?.code || 'none'})`);
    auditInternalAlertDeliveryIssue({
      outcome: "error",
      message_type: options.messageType || null,
      to_masked: maskPhone(to),
      body_length: body?.length || 0,
      title: payload.title,
      link: payload.link,
      reason: err.message,
      stats: null,
    });
    return {
      success: true,
      sid: "internal-admin-notification-error",
      suppressed: true,
      notificationRedirected: false,
      notificationError: true,
    };
  }
}

// Lazy-initialize Twilio client — don't crash if creds are missing
let _client;
function getClient() {
  if (_client) return _client;
  if (!config.twilio.accountSid || !config.twilio.authToken) {
    logger.warn(
      "[twilio] TWILIO_ACCOUNT_SID or TWILIO_AUTH_TOKEN not set — SMS/voice disabled",
    );
    return null;
  }
  _client = twilio(config.twilio.accountSid, config.twilio.authToken);
  return _client;
}
// Keep backward-compatible reference for any code that reads `client` directly
const client = null;

// ── Tech Arrived delivery (channel-aware) ───────────────────────────────────
// Kept out of sendTechArrived so the sender reads as: load → gate → build the
// SMS leg → deliver by channel. Each channel handler is one short function.

// notification_prefs.tech_arrived_channel through the same account-level
// resolver the reminder channels use; unknown values / lookup failures → sms.
async function resolveArrivalChannel(customerId, prefs, customer) {
  const AppointmentReminders = require("./appointment-reminders");
  try {
    const channelRow = await AppointmentReminders.resolveChannelPrefsRow(customerId, prefs, customer);
    return AppointmentReminders.apptChannel(channelRow?.tech_arrived_channel);
  } catch (e) {
    logger.warn(`[twilio] tech-arrived channel lookup failed for customer ${customerId}: ${e.message} — defaulting to SMS`);
    return "sms";
  }
}

// One arrival email per appointment OCCURRENCE: live rescheduling reuses the
// scheduled_services row (LIVE_LIFECYCLE_RESET clears arrival_sms_sent_at),
// so the scheduled date AND window start ride in the key — a same-day move
// to another window is a new occurrence, while retries of the same
// occurrence still dedupe.
// The row's arrived_at for THIS arrival rides in the key too: a lifecycle
// rewind (reschedule back to a used slot, tech reassignment) clears it and the
// next arrival stamps a new one, while retries of the same arrival keep it.
function arrivalOccurrenceKey({ scheduledServiceId, scheduledDate, scheduledWindowStart, arrivedAt, customerId }) {
  if (!scheduledServiceId) return String(customerId);
  const day = scheduledDate instanceof Date
    ? scheduledDate.toISOString().slice(0, 10)
    : String(scheduledDate || "").slice(0, 10);
  const start = String(scheduledWindowStart || "").slice(0, 5);
  const when = [day, start].filter(Boolean).join("T");
  const attempt = arrivedAt ? new Date(arrivedAt).toISOString() : "";
  return [scheduledServiceId, when, attempt].filter(Boolean).join(":");
}

// The email leg. Honors the portal-wide email opt-out (a deterministic
// "skipped" so fallbacks and classification treat it like a missing address).
async function sendArrivalEmailLeg({ customerId, scheduledServiceId, scheduledDate, scheduledWindowStart, arrivedAt, techName, emailAllowed }) {
  if (!emailAllowed) return { ok: false, skipped: true, reason: "email_disabled" };
  try {
    const AppointmentEmail = require("./appointment-email");
    const res = await AppointmentEmail.sendTechArrivedEmail({
      customerId,
      scheduledServiceId,
      techName,
      occurrence: arrivalOccurrenceKey({ scheduledServiceId, scheduledDate, scheduledWindowStart, arrivedAt, customerId }),
    });
    // The template is archived (the migration's rollback / kill switch): a
    // deterministic refusal, not a transient failure — retrying can't change it.
    if (res?.code === "EMAIL_TEMPLATE_DISABLED") return { ok: false, skipped: true, reason: "template_disabled" };
    return res;
  } catch (e) {
    if (e?.code === "EMAIL_TEMPLATE_DISABLED") return { ok: false, skipped: true, reason: "template_disabled" };
    logger.warn(`[twilio] tech-arrived email send failed for customer ${customerId}: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

// Neither leg can reach the customer for an Email/Both arrival: ring the same
// staff bell the en-route notice rings (dedupes per customer + visit for 24h).
async function alertArrivalUnreachable({ customerId, scheduledServiceId, emailRes }) {
  try {
    const AppointmentReminders = require("./appointment-reminders");
    await AppointmentReminders.alertNoReachableChannel({
      customerId,
      kind: "tech_arrived",
      scheduledServiceId,
      emailReason: emailRes?.blocked ? "suppressed" : "missing",
    });
  } catch (e) {
    logger.warn(`[twilio] tech-arrived no-channel alert failed for customer ${customerId}: ${e.message}`);
  }
}

// Staff get paged only for a genuinely unreachable email (no address /
// suppressed) — the same test the en-route sender applies. A customer's
// email opt-out or the rolled-back template is a deliberate skip, not a
// contact-repair job.
function emailLegUnreachable(emailRes) {
  return !!emailRes && !emailRes.ok && (emailRes.blocked === true || emailRes.reason === "missing_email");
}

// classifyArrivalMiss + the staff alert when the miss is terminal.
async function settleArrivalMiss(ctx, emailRes) {
  const verdict = classifyArrivalMiss({ results: ctx.results, emailRes, smsLegAvailable: ctx.smsLegAvailable });
  if (verdict.suppressed && verdict.reason === "blocked" && emailLegUnreachable(emailRes)) {
    await alertArrivalUnreachable({ ...ctx, emailRes });
  }
  return verdict;
}

// Nothing delivered. Decide whether the caller releases its arrival guard.
//  - send-window hold is HANDLED, never retryable, whatever the email leg did:
//    "has arrived" is only true at arrival time, and a released guard would
//    let the next morning's GPS re-fire text "has arrived" hours late.
//  - retryable: a transient email error, or an SMS leg that existed and
//    transiently failed (results empty → template missing → re-seed fixes it).
//  - suppressed: every attempt was deterministic (blocked / no address / no
//    leg) — the arrival is handled and the guard stays stamped.
function classifyArrivalMiss({ results, emailRes, smsLegAvailable }) {
  if (results.some((r) => r?.code === "QUIET_HOURS_HOLD")) {
    return { success: false, suppressed: true, reason: "send_window_hold", results };
  }
  // Transient = not delivered, not a deterministic skip, and either a
  // provider error is present (even alongside a suppressed sibling recipient)
  // or nothing at all was blocked.
  const emailTransient = !!emailRes && !emailRes.ok && !emailRes.skipped && (!!emailRes.error || !emailRes.blocked);
  const smsRetryable = smsLegAvailable && (results.length === 0 || results.some((r) => r?.retryable));
  if (emailTransient || smsRetryable) return { success: false, results };
  return { success: false, suppressed: true, reason: "blocked", results };
}

const ARRIVAL_DELIVERY = {
  // email first; when no usable email exists fall back to SMS so the arrival
  // notice still lands.
  async email(ctx) {
    const emailRes = await sendArrivalEmailLeg(ctx);
    if (emailRes?.ok) return { success: true, results: ctx.results, emailSent: true };
    if (ctx.smsLegAvailable && (await ctx.attemptSmsLegs())) return { success: true, results: ctx.results };
    // SMS leg absent ONLY because the hold emptied a non-empty list: stay
    // retryable — a YES mid-job restores the SMS leg (#2956 r11).
    if (ctx.heldAllSms) return { success: false, results: ctx.results };
    return settleArrivalMiss(ctx, emailRes);
  },
  // SMS and email; success when either lands. Exception: when the opt-in
  // hold emptied a NON-empty SMS list, an email success alone stays a
  // retryable miss (idempotent email dedupes repeats) so a YES while the tech
  // is on-property still gets the SMS (#2956 r10).
  async both(ctx) {
    const smsDelivered = ctx.smsLegAvailable ? await ctx.attemptSmsLegs() : false;
    const emailRes = await sendArrivalEmailLeg(ctx);
    if (smsDelivered || (emailRes?.ok && !ctx.heldAllSms)) return { success: true, results: ctx.results, emailSent: !!emailRes?.ok };
    if (ctx.heldAllSms) return { success: false, results: ctx.results, emailSent: !!emailRes?.ok };
    return settleArrivalMiss(ctx, emailRes);
  },
  // sms (default). When the opt-in hold emptied a NON-empty recipient list
  // there is no SMS leg at all: send the email fallback and return a
  // retryable miss so a later same-job signal can text the newly confirmed
  // recipient — the email's idempotency key dedupes repeats (#2956 r8/r9).
  async sms(ctx) {
    // callback_number_needed hold (codex round-2 P2): unlike the opt-in
    // case above, an accepted email here IS the notice — a DEFINITIVE
    // handled outcome, not a retryable miss. Reporting false previously
    // made track-transitions retry and could send a stale "arrived" text
    // once the hold cleared. Checked before heldAllSms so the two holds'
    // different retry semantics can never collide.
    if (ctx.callbackNumberHoldActive) {
      // Codex round 7 P2: an App-push arrival is not a text to the held
      // number — deliver it to the holder's app first; only a miss (its
      // SMS fallback refused at the boundary) falls to email. A push still
      // in flight defers like any push-channel miss instead of doubling up
      // with an email.
      if (ctx.appLegUnderHold) {
        if (await ctx.attemptSmsLegs({ primaryAppOnly: true })) return { success: true, results: ctx.results };
        if (ctx.results.some((r) => r?.deferred)) return { success: false, results: ctx.results };
      }
      const emailRes = await sendArrivalEmailLeg(ctx);
      if (emailRes?.ok) return { success: true, results: ctx.results, emailSent: true };
      return settleArrivalMiss(ctx, emailRes);
    }
    if (ctx.heldAllSms) {
      const emailRes = await sendArrivalEmailLeg(ctx);
      return { success: false, results: ctx.results, emailSent: !!emailRes?.ok };
    }
    if (await ctx.attemptSmsLegs()) return { success: true, results: ctx.results };
    return classifyArrivalMiss({ results: ctx.results, emailRes: null, smsLegAvailable: ctx.smsLegAvailable });
  },
};

function deliverArrival(channel, ctx) {
  return (ARRIVAL_DELIVERY[channel] || ARRIVAL_DELIVERY.sms)(ctx);
}

const TwilioService = {
  isKnownOwnerPhone,
  // =========================================================================
  // PHONE VERIFICATION (Login via OTP)
  // =========================================================================

  /**
   * Provider-side reconciliation: did an outbound message to `to` carrying
   * `bodyFragment` (case-insensitive) reach Twilio after `sentAfter`? Used
   * where the local sms_log cannot be trusted as proof of absence (a
   * post-accept log insert failure is swallowed by sendSMS). Answers
   * { found } when the provider could be consulted, { unavailable: true }
   * when it could not (no creds, API error) — callers must treat that as
   * "unknown", never as "not sent". A search that hits the page bound is
   * also reported unavailable — a truncated result set is not proof of
   * absence either.
   */
  async findOutboundMessageSince({ to, sentAfter, bodyFragment, limit = 1000 }) {
    const twilioClient = getClient();
    if (!twilioClient) return { unavailable: true };
    // `to` may be omitted deliberately (Codex #4311 r32 P1): a recipient that
    // changed or merged after the claim means the number this send actually
    // used is no longer on the customer, so the caller asks about the whole
    // window and relies on the body fragment — a unique ask token — to
    // identify the message. A truncated page still reports `unavailable`, so
    // the wider search can only fail closed.
    if (!to && !bodyFragment) return { unavailable: true };
    try {
      // The SDK serializes dateSentAfter to whole seconds as a STRICT
      // DateSent> filter, so an acceptance in the same second as the claim
      // would be excluded — search from a minute earlier; the recipient +
      // body-fragment checks below keep the match exact.
      const from = sentAfter ? new Date(new Date(sentAfter).getTime() - 60 * 1000) : undefined;
      const messages = await twilioClient.messages.list({
        ...(to ? { to } : {}),
        dateSentAfter: from,
        limit,
      });
      const frag = String(bodyFragment || "").toLowerCase();
      // TERMINAL NON-DELIVERY IS NOT EVIDENCE (Codex #4311 r43 P1): Twilio
      // records failed/undelivered/canceled messages too, and a caller asking
      // "did this ask reach the customer?" would otherwise read one of those
      // as proof, stamp the request sent and advance the cadence on a message
      // nobody received. The local sms_log evidence excludes exactly these.
      const TERMINAL_TWILIO_STATUSES = new Set(["failed", "undelivered", "canceled", "cancelled"]);
      const found = messages.some(
        (m) => m.direction !== "inbound"
          && !TERMINAL_TWILIO_STATUSES.has(String(m.status || "").toLowerCase())
          && String(m.body || "").toLowerCase().includes(frag),
      );
      if (found) return { found: true };
      if (messages.length >= limit) return { unavailable: true, truncated: true };
      return { found: false };
    } catch (err) {
      // Twilio error text can echo the destination number — log the class/code only.
      logger.warn(`[twilio] outbound message reconcile failed (code=${err?.code || err?.status || err?.name || "unknown"})`);
      return { unavailable: true };
    }
  },

  /**
   * Send a verification code via SMS for phone-based login
   */
  async sendVerificationCode(phone) {
    try {
      const c = getClient();
      if (!c) throw new Error("Twilio not configured");
      const verification = await c.verify.v2
        .services(config.twilio.verifyServiceSid)
        .verifications.create({ to: phone, channel: "sms" });

      logger.info(
        `Verification sent to ${maskPhone(phone)}: ${verification.status}`,
      );
      return { success: true, status: verification.status };
    } catch (err) {
      // Twilio Verify throws 60203 when a single phone hits the max send
      // attempts window (e.g. rapid retries or automated review attempts).
      // That is a caller rate-limit outcome, not a Verify infrastructure
      // outage; returning success:false keeps routes/auth.js returning its
      // uniform anti-enumeration response without paging Sentry.
      if (err?.code === 60203) {
        logger.info(
          `Verification send for ${maskPhone(phone)}: max_send_attempts_reached`,
        );
        return { success: false, status: "max_send_attempts_reached" };
      }
      logger.error(`Twilio verification send failed: (code=${err?.code || 'none'})`);
      throw new Error("Failed to send verification code");
    }
  },

  /**
   * Check a verification code
   */
  async checkVerificationCode(phone, code) {
    try {
      const c = getClient();
      if (!c) throw new Error("Twilio not configured");
      const check = await c.verify.v2
        .services(config.twilio.verifyServiceSid)
        .verificationChecks.create({ to: phone, code });

      logger.info(
        `Verification check for ${maskPhone(phone)}: ${check.status}`,
      );
      return { success: check.status === "approved", status: check.status };
    } catch (err) {
      // Twilio Verify throws 20404 (verification not found) when the code
      // is EXPIRED (10-min TTL), already consumed, or was never sent — a
      // wrong-code outcome for the caller, not an infrastructure failure.
      // 60202 is max check attempts reached. Both must come back as
      // success:false so the route answers 401 "Invalid or expired
      // verification code" instead of throwing into the 500 handler
      // (customers retrying stale codes were getting server errors).
      // Only the Twilio-coded 20404 is suppressed — a 404 without a Twilio
      // error code is not a RestException and still throws. A misconfigured
      // Verify service SID also surfaces as 20404 here (Twilio's response is
      // identical), but that misconfig breaks the SEND leg first, which
      // throws loudly — the warn below keeps the check-side pattern visible.
      if (err.code === 20404) {
        logger.warn(
          `Verification check for ${maskPhone(phone)}: 20404 expired_or_not_found (${err.message})`,
        );
        return { success: false, status: "expired_or_not_found" };
      }
      if (err.code === 60202) {
        logger.info(
          `Verification check for ${maskPhone(phone)}: max_attempts_reached`,
        );
        return { success: false, status: "max_attempts_reached" };
      }
      logger.error(`Twilio verification check failed: (code=${err?.code || 'none'})`);
      throw new Error("Verification check failed");
    }
  },

  // =========================================================================
  // SERVICE NOTIFICATIONS
  // =========================================================================

  /**
   * Send a single SMS message — routes through the customer's location number
   * options: { customerId, customerLocationId, fromNumber, messageType, adminUserId }
   */
  // The canonical outbound From-number derivation for a send with no
  // explicit fromNumber: customerLocationId → the customer's city →
  // Bradenton. Exported so display surfaces (the Pending Drafts queue's
  // Communications deep link) can show the SAME number the send path will
  // pick instead of maintaining a parallel derivation (Codex #3700 r5 P1).
  // `customer` is an optional preloaded row for callers that already hold it
  // (the drafts list joins customers for a whole page; it must carry the
  // address and home_line_* columns) — it skips the per-call lookup without
  // changing the derivation.
  // GATE_HOME_LINE: a known customer's home line (homeLineLocationId) wins
  // over customerLocationId, so every text to one customer leaves one line.
  async deriveOutboundNumber({ customerLocationId, customerId, customer } = {}) {
    const TWILIO_NUMBERS = require("../config/twilio-numbers");
    const { resolveLocation, resolveServiceLocation, homeLineLocationId } = require("../config/locations");
    const { gateEnvValue, homeLineLive } = require("../config/feature-gates");
    const homeLine = homeLineLive();
    let locationId = customerLocationId;
    if ((homeLine || !locationId) && (customer || customerId)) {
      try {
        const row = customer || await db("customers")
          .where({ id: customerId })
          .first();
        if (row) {
          // GATE_SMS_LINE_ADDRESS_FALLBACK: a blank/unmapped city falls
          // through ZIP → geocode instead of straight to the default office.
          // Mapped cities resolve identically either way.
          if (homeLine) locationId = homeLineLocationId(row);
          else if (gateEnvValue("GATE_SMS_LINE_ADDRESS_FALLBACK")) locationId = resolveServiceLocation(row).id;
          else locationId = resolveLocation(row.city).id;
        }
      } catch {}
    }
    return TWILIO_NUMBERS.getOutboundNumber(locationId || "bradenton");
  },

  async sendSMS(to, body, options = {}) {
    // Re-anchored immediately before messages.create below; the entry-time
    // value only covers early-exit throws. The sync-21610 recorder orders a
    // concurrent START against this instant (messaging/sync-optout.js).
    let smsAttemptAt = new Date();
    let attemptedFrom = options.fromNumber || null;
    // Provenance for callers that must decide whether a retry can duplicate
    // an SMS. Status codes alone are insufficient here because this method's
    // broad catch also sees preparation failures before the SDK call.
    let deliveryOutcome = "not_sent";
    let acceptedMessage = null;
    let handoffAt = null;
    const providerCoordination = require('./messaging/provider-handoff-reservation');
    const suppliedProviderHandoffReservation = options.providerHandoffReservation;
    let providerHandoffReservation = providerCoordination.isProviderHandoffHandle(suppliedProviderHandoffReservation)
      ? suppliedProviderHandoffReservation
      : null;
    let ownsProviderHandoffReservation = false;
    try {
      const internalRedirect = await redirectInternalAdminSmsToNotification(to, body, options);
      if (internalRedirect) return internalRedirect;

      // SMS link formatting and GSM-7 normalization at the Twilio boundary:
      // legacy callers
      // reach sendSMS directly without going through sendCustomerMessage,
      // and one typographic character (curly quote, em dash) flips the
      // whole body to UCS-2 — 67 chars/segment instead of 153. AFTER the
      // internal-redirect check on purpose: a bell/push notification is not
      // an SMS, so redirected internal alerts keep their original bullets
      // and punctuation. Media sends (MMS) are exempt — MMS is not
      // segment-encoded, so a human-authored caption stays verbatim.
      // Idempotent, so bodies already normalized upstream pass through
      // unchanged.
      const sendIsMms = (Array.isArray(options.mediaUrls) && options.mediaUrls.length > 0)
        || !!options.mediaUrl;
      if (!sendIsMms) body = normalizeGsmPunctuation(stripSmsUrlScheme(body));

      // Round 8 P1: mirrors send-customer-message.js's own withheldLinkPolicy
      // 'rewrite' (estimate-deposits.js's deposit receipt SMS, sent through
      // that wrapper) for RAW/direct callers of sendSMS that bypass it
      // entirely. Same placement rationale as that wrapper: before msgPayload
      // is built below, before sms_log/conversations later write THIS body
      // (on success), and before the guard's own content-derivation runs
      // inside dispatch() further down — so a body opted into 'rewrite'
      // never has its estimate link refused outright when whatever the
      // message proves (a receipt) is owed regardless of the offer's state.
      // Text-only: SMS has no html leg (rewriteWithheldEstimateLinks accepts
      // html as undefined).
      let withheldLinksRewritten;
      if (options.withheldLinkPolicy === 'rewrite' && typeof body === 'string') {
        try {
          const { rewriteWithheldEstimateLinks } = require('./estimate-annual-guard');
          const rewritten = await rewriteWithheldEstimateLinks({ db, text: body });
          if (rewritten.rewrittenIds.length) {
            body = rewritten.text;
            withheldLinksRewritten = rewritten.rewrittenIds;
            logger.warn(`[twilio] rewrote ${rewritten.rewrittenIds.length} withheld estimate link(s) to the portal home for ${maskPhone(to)} (messageType=${options.messageType || "n/a"})`);
          }
        } catch (err) {
          // Fail OPEN to the unrewritten body — dispatch()'s own guard below
          // still runs on whatever body reaches it and fails CLOSED on its
          // own lookup error, so a rewrite-lookup hiccup degrades to
          // "refused this one time", never to "sent the raw withheld link".
          logger.warn(`[twilio] withheld-link rewrite failed for ${maskPhone(to)}: (code=${err?.code || 'none'})`);
        }
      }

      // Owner-SMS kill switch: when OWNER_SMS_DISABLED=true, suppress
      // every send addressed to one of the operator's known phones.
      // Push and bell still fire normally — only Twilio is silenced.
      // See HARDCODED_OWNER_FALLBACKS / getOwnerPhoneSet above.
      //
      // Logged with metadata only — no body preview, no full recipient.
      // Internal alerts contain customer PII (names, addresses) and the
      // AGENTS.md PII-in-logs rule applies even on the suppression path.
      if (isOwnerSmsSilenced(to)) {
        logger.info(
          `[OWNER_SMS_DISABLED] suppressed SMS to ${maskPhone(to)} (messageType=${options.messageType || "n/a"}, bodyLen=${body?.length || 0})`,
        );
        return { success: true, sid: "owner-sms-disabled", suppressed: true };
      }

      if (
        isInternalAdminAlertType(options.messageType) &&
        !isKnownOwnerPhone(to) &&
        options.allowUnknownInternalAlertRecipient !== true
      ) {
        logger.error(
          `[twilio] blocked internal/admin alert to unknown recipient ${maskPhone(to)} (messageType=${options.messageType || "n/a"}, bodyLen=${body?.length || 0})`,
        );
        return {
          success: false,
          sid: null,
          blocked: true,
          guardBlocked: true,
          error: "Internal/admin alert recipient is not a known owner/admin phone",
        };
      }

      // A Waves-owned number is never a customer. A public-form submission
      // carrying our own main line (lead "Waves", 2026-08-29) queued a
      // booking-invite text whose To equalled its From — Twilio failed it
      // with 21266 and the queue row settled as blocked with no SID, so the
      // watch saw a provider failure with no local row. Every SMS funnels
      // through this method (the only messages.create in the repo), so this
      // is the one seam that covers all 69 direct callers. Internal alerts
      // were already redirected to a bell above; anything left addressed
      // to a tracking/office/main line is a wrong-recipient send.
      const TWILIO_NUMBERS = require("../config/twilio-numbers");
      if (TWILIO_NUMBERS.isOwnedNumber(to)) {
        logger.error(
          `[twilio] blocked SMS to a Waves-owned number ${maskPhone(to)} (messageType=${options.messageType || "n/a"}, bodyLen=${body?.length || 0})`,
        );
        return {
          success: false,
          sid: null,
          blocked: true,
          guardBlocked: true,
          code: "OWNED_NUMBER_RECIPIENT",
          error: "Recipient is a Waves-owned Twilio number, not a customer (would fail Twilio 21266)",
        };
      }

      // A missing recipient is only ever legitimate for a push-only leg —
      // send-customer-message.js's App-only billing leg calls sendSMS(null,
      // …, { explicitPushOnly: true }) precisely because the customer has no
      // phone, and PushRouting.attemptPushFirst below tolerates `to: null`
      // by design. Any other caller reaching here with no `to` would
      // otherwise fall through every guard/handoff step below and hand
      // Twilio's SDK a `to: null` request it cannot fulfill — a wasted API
      // call, not a customer send, but refused here rather than left to a
      // provider-boundary failure downstream.
      if (!to && !options.explicitPushOnly) {
        logger.warn(
          `[twilio] Cannot send SMS — no recipient (messageType=${options.messageType || "n/a"}, bodyLen=${body?.length || 0})`,
        );
        return {
          success: false,
          sid: null,
          blocked: true,
          guardBlocked: true,
          code: "MISSING_RECIPIENT",
          error: "SMS recipient is required",
        };
      }

      const { isEnabled } = require("../config/feature-gates");
      if (!isEnabled("twilioSms")) {
        logger.info(
          `[GATE BLOCKED] SMS to ${maskPhone(to)} (messageType=${options.messageType || "n/a"}, bodyLen=${body?.length || 0}, gate=twilioSms)`,
        );
        return { success: true, sid: "gate-blocked", gateBlocked: true };
      }

      // Pre-send guard — rejects messages that look like a template
      // rendering bug (stale month, unsubstituted variables, "undefined",
      // etc.) before they ship to customers. See services/sms-guard.js.
      try {
        const { validateOutbound } = require("./sms-guard");
        const hasMedia =
          Array.isArray(options.mediaUrls) && options.mediaUrls.length > 0;
        const guard =
          hasMedia && !String(body || "").trim()
            ? { ok: true }
            : validateOutbound(body, {
                messageType: options.messageType,
                humanAuthored: options.humanAuthored === true,
              });
        if (!guard.ok) {
          logger.warn(
            `[SMS-GUARD BLOCKED] to=${maskPhone(to)} reason=${guard.reason} messageType=${options.messageType || "n/a"} bodyLen=${body?.length || 0}`,
          );
          // Best-effort alert to the operator so a blocked send gets human eyes.
          // Non-blocking — if the alert path breaks we still refuse the send.
          notifySmsGuardBlocked({
            to,
            body,
            reason: guard.reason,
            messageType: options.messageType,
          });
          return {
            success: false,
            sid: null,
            guardBlocked: true,
            error: guard.reason,
          };
        }
      } catch (gErr) {
        // If the guard itself blows up, fail open — missing a legit send is
        // worse than shipping a message the guard would've rejected.
        logger.warn(
          `[sms-guard] validator failed (failing open): ${gErr.message}`,
        );
      }

      // Check if this message type has been disabled via SMS Templates admin
      if (options.messageType && options.messageType !== "internal_alert") {
        try {
          const templates = require("../routes/admin-sms-templates");
          const active = await templates.isTemplateActive(options.messageType);
          if (!active) {
            logger.info(
              `[SMS DISABLED] Template "${options.messageType}" is off — skipping SMS to ${maskPhone(to)}`,
            );
            return {
              success: true,
              sid: "template-disabled",
              templateDisabled: true,
            };
          }
        } catch {
          /* template check failed — send anyway */
        }
      }

      // Determine FROM number — always the customer's location number
      let fromNumber = options.fromNumber;

      if (!fromNumber) {
        fromNumber = await TwilioService.deriveOutboundNumber({
          customerLocationId: options.customerLocationId,
          customerId: options.customerId,
        });
      }
      attemptedFrom = fromNumber;

      const c = getClient();
      if (!c && !options.explicitPushOnly) {
        logger.warn(
          `[twilio] Cannot send SMS — client not initialized. To: ${maskPhone(to)}`,
        );
        return { success: false, sid: null, deliveryOutcome: "not_sent", error: "Twilio not configured" };
      }

      const acquiredProviderHandoff = await providerCoordination.acquireProviderHandoffReservation({
        existingHandle: providerHandoffReservation,
        applies: providerCoordination.directCoordinationApplies({
          messageType: options.messageType,
          reservationOwner: options.providerReservationOwner,
          to,
          explicitPushOnly: options.explicitPushOnly === true,
        }),
        reservation: {
          to: providerCoordination.normalizeRecipient(to),
          customerId: options.customerId,
          fromNumber,
          body,
          messageType: options.messageType || 'manual',
          adminUserId: options.adminUserId,
        },
      });
      providerHandoffReservation = acquiredProviderHandoff.handle;
      ownsProviderHandoffReservation = acquiredProviderHandoff.owns;
      if (acquiredProviderHandoff.block) {
        return {
          success: false,
          sid: null,
          preSendBlocked: true,
          deliveryOutcome: acquiredProviderHandoff.block.deliveryOutcome,
          retryable: acquiredProviderHandoff.block.retryable,
          code: acquiredProviderHandoff.block.code,
          error: acquiredProviderHandoff.block.reason,
          validator: acquiredProviderHandoff.block.validator,
        };
      }
      if (ownsProviderHandoffReservation) to = providerCoordination.normalizeRecipient(to);

const fallbackProvenanceStamp = (opts) => ({
  ...(opts.sms30007Fallback === true ? { sms_30007_fallback: true } : {}),
  ...(opts.fallbackForTwilioSid ? { fallback_for_twilio_sid: opts.fallbackForTwilioSid } : {}),
});

      const providerSmsMetadata = () => ({
        pre_handoff_stamp: true,
        ...(options.notificationEventKey ? { notificationEventKey: options.notificationEventKey } : {}),
        // Mirrors the same key on the primary sms_log insert below — a
        // provider-handoff reservation this context captures is promoted
        // in place (sms-suggest-mode.js's settleReplyHoldingReservation,
        // metadata merged onto the SAME row) when the primary insert fails
        // after Twilio already accepted. Without this here too, that
        // promoted row would carry notificationEventKey but not
        // billingDeliveryLeg, and a later replay's dedupe lookup
        // (messaging/billing-text-leg-dedupe.js, scoped to
        // billingDeliveryLeg==='sms') would never find it — reading a
        // genuinely accepted send as unsent and re-texting the customer.
        ...(options.billingDeliveryLeg ? { billingDeliveryLeg: options.billingDeliveryLeg } : {}),
        // Same template evidence as buildSmsLogRow, so a promoted
        // reservation row stays attributable to the row that rendered it.
        ...(options.templateKey ? { template_key: options.templateKey } : {}),
        ...(options.templateVariantId ? { template_variant_id: options.templateVariantId } : {}),
        // Durable provenance: the operator typed (or edited) this body in the
        // Comms composer. message_type 'manual' alone is overloaded across
        // automated senders, so readers that need "a human wrote this"
        // (gratitude manual closures) key on this flag, never on the type.
        ...(options.humanAuthored === true ? { human_authored: true } : {}),
        ...fallbackProvenanceStamp(options),
        ...(isKnownOwnerPhone(to) ? { to_owner_phone_at_send: true } : {}),
        // A typed send with no media option (the /schedule-sms dispatch)
        // records explicit zero media when none was sent, so readers can
        // tell "no attachment" from "unknown" (gratitude manual closures).
        ...(options.media ? { media: options.media } : (options.humanAuthored === true && !sendIsMms ? { media: [] } : {})),
        ...(options.agentDecisionId ? { agent_decision_id: options.agentDecisionId } : {}),
        ...(Array.isArray(options.parkedDecisionIds) && options.parkedDecisionIds.length
          ? { parked_decision_ids: options.parkedDecisionIds }
          : {}),
        ...(options.scheduledSmsLogId ? { scheduled_sms_log_id: options.scheduledSmsLogId } : {}),
        ...(options.reviewRequestId ? { review_request_id: options.reviewRequestId } : {}),
      });
      providerCoordination.captureProviderContext(providerHandoffReservation, {
        to,
        fromNumber,
        body,
        messageType: options.messageType || 'manual',
        channel: 'sms',
        metadata: providerSmsMetadata(),
      });

      const domain =
        process.env.SERVER_DOMAIN ||
        process.env.RAILWAY_PUBLIC_DOMAIN ||
        "portal.wavespestcontrol.com";
      const msgPayload = {
        from: fromNumber,
        to,
        statusCallback: `https://${domain}/api/webhooks/twilio/status`,
      };
      if (body && String(body).trim()) msgPayload.body = body;
      // Admin composer can attach multiple images via `mediaUrls` (plural) —
      // preserve the legacy single-image `mediaUrl` path for existing callers.
      // Do not attach default media to automated SMS. If Twilio cannot fetch
      // the media URL, the whole outbound message can fail before carrier handoff.
      const urls = [];
      let explicitMedia = [];
      if (Array.isArray(options.mediaUrls) && options.mediaUrls.length > 0) {
        for (const u of options.mediaUrls.slice(0, 10)) {
          if (typeof u === "string" && u) urls.push(u);
        }
        explicitMedia = urls.map((url, index) => ({ url, index }));
      } else if (options.mediaUrl) {
        urls.push(options.mediaUrl);
        explicitMedia = [{ url: options.mediaUrl, index: 0 }];
      }
      if (urls.length > 0) msgPayload.mediaUrl = urls;
      // Caller-supplied final gate, awaited as the LAST step before the
      // Twilio handoff. The canonical messaging pipeline passes its
      // send-window boundary re-check here: every await above (redirect
      // check, template lookup, customer/location query) can straddle the
      // 20:00 ET cutoff, so checking any earlier lets a 19:59 send reach
      // Twilio at 20:01. Fail closed: a throwing check blocks the send.
      // Legacy direct sendSMS callers don't pass it and are unaffected.
      const runPreSendCheck = async () => {
        if (typeof options.preSendCheck !== "function") return null;
        let verdict;
        try {
          verdict = await options.preSendCheck();
        } catch (err) {
          verdict = {
            ok: false,
            code: "PRE_SEND_CHECK_FAILED",
            reason: err.message,
          };
        }
        if (!verdict || verdict.ok !== true) {
          logger.warn(
            `[twilio] SMS to ${maskPhone(to)} blocked at provider handoff: ${verdict?.code || "PRE_SEND_CHECK_FAILED"} — ${verdict?.reason || "pre-send check did not pass"}`,
          );
          return {
            success: false,
            sid: null,
            preSendBlocked: true,
            code: verdict?.code || "PRE_SEND_CHECK_FAILED",
            error: verdict?.reason || "pre-send check did not pass",
            retryable: verdict?.retryable === true,
            deferred: verdict?.deferred === true,
            nextAllowedAt: verdict?.nextAllowedAt,
          };
        }
        return null;
      };
      const preSendBlockedResult = await runPreSendCheck();
      if (preSendBlockedResult) return preSendBlockedResult;
      // Push channel routing (GATE_PUSH_CHANNEL_ROUTING, default OFF).
      // Placed HERE — after owner silence, feature gates, the per-template
      // kill switch, validateOutbound, and the caller's send-window
      // boundary re-check above — so a push obeys every guard an SMS does
      // (same precedent as the internal-alert redirect at the top of this
      // method). push_first with proven device delivery skips Twilio; the
      // routing layer writes sms_log + conversations history itself.
      // push_and_sms fires AFTER messages.create succeeds (below), so a
      // retried SMS failure can never duplicate the push leg.
      const PushRouting = require("./messaging/push-channel-routing");
      const pushRoute = options.explicitPushOnly ? 'push_first' : PushRouting.decidePushRoute({
        gateOn: !options.skipPushRouting && PushRouting.gatePushRoutingOn(),
        customerId: options.customerId || null,
        messageType: options.messageType,
        hasMedia: urls.length > 0 || Boolean(options.media),
        humanAuthored: options.humanAuthored === true,
        operatorInitiated: options.operatorInitiated === true,
        // The sender's "keep the customer's channel" mark (a technician's
        // On-my-way tap): it lifts the
        // operator lock above (push-channel-routing.js decidePushRoute).
        useCustomerChannel: options.useCustomerChannel === true,
        // IB send_sms / comms composer stamp adminUserId without the
        // operatorInitiated flag — admin attribution is operator provenance.
        adminAttributed: Boolean(options.adminUserId),
        bundledReview: Boolean(options.bundledReviewRequestId),
      });
      // Companion push starts only after the locked Twilio leg is accepted.
      if (typeof options.withSmsHandoff === 'function' && pushRoute === 'push_first') {
        return { success: false, preSendBlocked: true, code: 'UNSUPPORTED_SMS_HANDOFF',
          error: 'Locked lead handoff requires SMS routing', validator: 'check_sms_handoff_authority' };
      }
      if (pushRoute === "push_first") {
        deliveryOutcome = 'uncertain';
        providerCoordination.recordProviderOutcome(providerHandoffReservation, { deliveryOutcome: 'uncertain' });
        const pushed = await PushRouting.attemptPushFirst({
          customerId: options.customerId,
          to,
          body,
          messageType: options.messageType,
          // The visit this message is about — the push link opens its house.
          appointmentId: options.appointmentId || null,
          fromNumber,
          // Proof-of-send linkage for the scheduled-SMS recovery sweep —
          // without it a crash window makes the sweep resend the message.
          scheduledSmsLogId: options.scheduledSmsLogId,
          explicitPushOnly: options.explicitPushOnly,
          notificationEventKey: options.notificationEventKey,
          invoiceId: options.invoiceId,
          billingDeliveryCategory: options.billingDeliveryCategory,
          requestNotification: options.requestNotification,
          // Per-leg send-window gate inside the fan-out (round-4 P1).
          preSendCheck: options.preSendCheck,
          // Same rendering-template evidence the SMS leg's sms_log row gets
          // (buildSmsLogRow below) — a push-delivered notice is the SAME
          // logical send, so its proof row carries the same key.
          templateKey: options.templateKey,
          templateVariantId: options.templateVariantId,
        });
        if (pushed.delivered) {
          deliveryOutcome = 'accepted';
          providerCoordination.captureProviderContext(providerHandoffReservation, {
            fromNumber: 'push',
            channel: 'push',
            providerAcceptedAt: pushed.acceptedAt,
            metadata: {
              channel: 'push',
              requestedChannel: options.explicitPushOnly ? 'push' : 'sms',
              providerAccepted: true,
              ...(pushed.notificationId ? { push_notification_id: pushed.notificationId } : {}),
              ...(options.scheduledSmsLogId ? { scheduled_sms_log_id: options.scheduledSmsLogId } : {}),
              provider_from_number: fromNumber,
            },
          });
          providerCoordination.recordProviderOutcome(providerHandoffReservation, {
            deliveryOutcome: 'accepted', providerMessageId: pushed.sid, channel: 'push',
          });
          logger.info(
            `[push-routing] ${options.messageType} delivered as push to customer ${options.customerId} — SMS skipped`,
          );
          return { success: true, sid: pushed.sid, fromNumber, pushRouted: true };
        }
        deliveryOutcome = pushed.deliveryOutcome === 'uncertain' ? 'uncertain' : 'not_sent';
        providerCoordination.recordProviderOutcome(providerHandoffReservation, { deliveryOutcome });
        if (options.explicitPushOnly) {
          const bell = pushed.bellPersisted ? { bellPersisted: true } : {};
          if (pushed.blocked) return { success: false, guardBlocked: true, error: pushed.reason, ...bell };
          if (pushed.pending) return { success: false, appPending: true, deliveryOutcome: pushed.deliveryOutcome, error: pushed.reason, ...bell };
          if (pushed.retryable) return { success: false, appRetryable: true, deliveryOutcome: pushed.deliveryOutcome, error: pushed.reason, retryAfterMs: pushed.retryAfterMs, ...bell };
          if (pushed.deliveryOutcome === 'uncertain') {
            return { success: false, appRetryable: true, deliveryOutcome: 'uncertain',
              error: pushed.reason || 'push_attempt_failed', retryAfterMs: pushed.retryAfterMs, ...bell };
          }
          return { success: false, appUnavailable: true, error: pushed.reason || 'push_unavailable', ...bell,
            ...(pushed.eventVisibleAt ? { eventVisibleAt: pushed.eventVisibleAt } : {}) };
        }
        if (pushed.deliveryOutcome === 'uncertain') {
          return { success: false, appRetryable: true, deliveryOutcome: 'uncertain',
            error: pushed.reason || 'push_attempt_failed', retryAfterMs: pushed.retryAfterMs };
        }
        // The push attempt consumed real time (each leg is bounded at 8s but
        // a multi-device fan-out adds up) — the 20:00 ET boundary can pass
        // mid-attempt, so the fallback SMS re-checks the window before the
        // Twilio handoff exactly like a fresh send.
        const postPushBlocked = await runPreSendCheck();
        if (postPushBlocked) return postPushBlocked;
      }
      // Captured BEFORE the provider handoff and stamped as created_at
      // below: the delayed-callback paths (21610 / 30006) compare a START
      // clearance's cleared_at against this row to decide whether the
      // clearance outranks the bounced send — an insert-time default is
      // post-handoff and can postdate a START that raced the log write,
      // wrongly re-suppressing an opted-in recipient (hook P1 ×2).
      // Re-anchor the 21610 ordering timestamp at the ACTUAL provider
      // handoff (codex #3495): entry-time capture predates template/
      // customer lookups and the push-first attempt, so a START received
      // during that preparation wrongly outranked the rejection.
      // The visit and its property snapshotted BEFORE the provider handoff:
      // a property switch that commits while the send is in flight must not
      // re-scope an SMS already handed off (Codex #4816 r49/r50). Not inside
      // dispatch(): the provider call stays the handoff's last await.
      const noticeScopeStamp = await require('./messaging/notice-scope').noticeScope(options.appointmentId);
      // Moved up from just after the withSmsHandoff block (codex #5018 r15
      // pre-push P1) so dispatch() below can stamp the sms_log row with it
      // — a pure, side-effect-free read of `to`, safe this early.
      const sentToKnownOwnerPhone = isKnownOwnerPhone(to);
      let message;
      let dispatchStarted = false;
      // sms_log row shape shared by dispatch()'s own in-transaction insert
      // and the post-handoff-rollback recovery insert below (codex #5018
      // round-2 P1) — one field list, never two hand-maintained copies that
      // could drift. Reads `message`/`handoffAt` at CALL time, so it is
      // safe to define here, before dispatch() ever sets either — this
      // function is only ever invoked once both are set.
      const buildSmsLogRow = () => ({
        customer_id: options.customerId || null,
        direction: "outbound",
        from_phone: fromNumber,
        to_phone: to,
        message_body: redactOfferLinks(body),
        twilio_sid: message.sid,
        status: "sent",
        created_at: handoffAt,
        message_type: options.messageType || "manual",
        admin_user_id: options.adminUserId || null,
        // Decision linkage makes the sent row recoverable: if the process
        // dies after Twilio accepts but before the caller resolves the
        // Agent Review decisions (composer send or scheduled-SMS cron),
        // the nightly suggest sweep resolves the used decision and ignores
        // the parked ones from this linkage instead of reopening cards on
        // an answered thread.
        // scheduled_sms_log_id ties this provider row back to the queued
        // row that dispatched it, so stale-claim recovery can prove the
        // send happened instead of retrying (double-send) or reopening.
        // pre_handoff_stamp marks created_at as the PRE-handoff capture
        // above — the delayed-callback readers (21610/30006 ordering)
        // apply their race grace only to rows WITHOUT it (hook P1: the
        // grace exists for legacy post-handoff writers; backdating a
        // pre-stamped row misorders a START received between handoff and
        // the carrier verdict).
        metadata: JSON.stringify({
          pre_handoff_stamp: true,
          ...(options.notificationEventKey ? { notificationEventKey: options.notificationEventKey } : {}),
          // Which explicit billing-channel leg this accepted send IS
          // (billing-channel-routing.js's sendBillingLeg) — scopes a later
          // replay's notificationEventKey dedupe lookup
          // (messaging/billing-text-leg-dedupe.js) to an explicit billing
          // Text leg, never a legacy send or another producer's own reuse
          // of the same-shaped key.
          ...(options.billingDeliveryLeg ? { billingDeliveryLeg: options.billingDeliveryLeg } : {}),
          ...(options.humanAuthored === true ? { human_authored: true } : {}), ...standaloneMetadataPatch(options),
        ...fallbackProvenanceStamp(options),
          ...(sentToKnownOwnerPhone ? { to_owner_phone_at_send: true } : {}),
          ...(options.media ? { media: options.media } : (options.humanAuthored === true && !sendIsMms ? { media: [] } : {})),
          ...(options.agentDecisionId ? { agent_decision_id: options.agentDecisionId } : {}),
          ...(Array.isArray(options.parkedDecisionIds) && options.parkedDecisionIds.length
            ? { parked_decision_ids: options.parkedDecisionIds }
            : {}),
          ...(options.scheduledSmsLogId ? { scheduled_sms_log_id: options.scheduledSmsLogId } : {}),
          ...(options.reviewRequestId ? { review_request_id: options.reviewRequestId } : {}),
          // The sms_templates key requested for this body — never inferred
          // from messageType (a guessed key is worse than none). Callers
          // that render through router.getTemplate / renderSmsTemplate /
          // renderRequiredSmsTemplate pass the exact key they requested;
          // omitted when the send wasn't template-rendered (hand-typed
          // composer text, etc.). getTemplate may render a variant of that
          // key and does not report which, so template_variant_id stays
          // empty until a caller can supply it.
          ...(options.templateKey ? { template_key: options.templateKey } : {}),
          ...(options.templateVariantId ? { template_variant_id: options.templateVariantId } : {}),
          // The visit this send is about, on the primary row itself: the
          // messaging audit is best-effort, and readers that scope by
          // property (SMS commitment evidence) must not depend on it
          // (Codex #4816 r41). Same key the push proof row uses.
          // The visit and its send-time property (Codex #4816 r41/r49).
          ...noticeScopeStamp,
        }),
      });
      // Pre-push audit P2 (twilio.js:953, round 12): dispatch() takes an
      // OPTIONAL trx — send-customer-message.js's own withSmsHandoff bridge
      // (the sole path every withSmsHandoff caller in the repo funnels
      // through) already holds a transaction from the caller's lock
      // (lead-response-tools.js's withSmsConsentLock, reschedule-link-
      // promises.js's, visit-completion-summary.js's, etc.) by the time it
      // invokes this function — reading the guard through the plain root
      // db instead requires a SECOND pool connection while the first is
      // still held open, and under a small pool (DB_POOL_MAX=2 is an
      // explicitly supported production config) concurrent handoffs can
      // each hold one connection while waiting on another, starving the
      // pool. Falls back to the plain db for the handoff-less path (a bare
      // `await dispatch()`, no trx to reuse).
      const dispatch = async (trx) => {
        // Codex round 3 on #4608 (P1 PRRT_kwDOR3YQi86j8Ydm — structural
        // move): the annual-offer guard must run at the TRUE provider
        // boundary — dispatch() is invoked either from INSIDE a caller's
        // locked withSmsHandoff (after its own suppression/consent/window
        // rechecks, right below), or, for handoff-less callers, directly —
        // either way this is the LAST await before messages.create(). A
        // preSendCheck alone is not enough: it runs BEFORE a caller's own
        // withSmsHandoff acquires its lock (lead-response-tools'
        // send_lead_response is exactly that gap), so a state change
        // between the check and the lock could still reach Twilio.
        //
        // Guarded BEFORE dispatchStarted flips true / deliveryOutcome
        // becomes "uncertain": a blocked verdict must read as "never
        // attempted", not a failed attempt, both to this method's own
        // outer catch and to the withSmsHandoff catch below. Lazy-required:
        // estimate-annual-guard.js's own chain (estimate-offer-version.js /
        // feature-gates.js / estimate-termite-program-rows.js) does not
        // require twilio.js back today, but a top-level require here would
        // make this module's load order hostage to that chain's regardless.
        const { annualHandoffGuard } = require('./estimate-annual-guard');
        // A rewrite already stripped the withheld link's literal text out
        // of `body` above — an explicit id surviving past that would still
        // union into this check and refuse a body that no longer carries
        // the link at all, defeating the rewrite entirely (mirrors the
        // email mechanism's own sendEstimateIds = [] override).
        // Pre-push audit P1: under the rewrite policy the explicit id never
        // refuses — links are stripped instead — even when the body had none.
        const explicitEstimateIds = (withheldLinksRewritten || options.withheldLinkPolicy === 'rewrite') ? [] : (Array.isArray(options.estimateIds) && options.estimateIds.length
          ? options.estimateIds
          : (options.estimateId ? [options.estimateId] : []));
        // Pre-push audit P1 (round 13, twilio.js:964): a LOOKUP failure here
        // (the guard's own DB read throwing — e.g. a transient Postgres
        // error) is a pre-send infrastructure failure, never a provider
        // outcome. Tagged the same shape as every other guard-failure
        // sentinel in this codebase (annualOfferGuardFailed) so BOTH catch
        // sites below — the withSmsHandoff catch and the outer no-handoff
        // catch — can map it to a retryable, provider-NEVER-attempted
        // refusal instead of letting it fall into the generic Twilio-error
        // classification (formatTwilioSendError / isDefinitiveTwilioRejection),
        // which treats an unrecognized error code as retryable:false and
        // would permanently fail an unsent scheduled message over a purely
        // transient DB blip.
        // ORDER (Codex #5334 P1): every caller-owned PREDICATE runs first; the SUPPRESSION gates (annual-offer withhold,
        // callback_number_needed hold, then the synchronous send-window check) run LAST, with nothing asynchronous between
        // them and the SDK request — a hold armed or a window closed while a predicate was reading can never be raced past.
        // The gates are re-run after the durable attempt marker (below) for the same reason.
        const runAnnualGate = async () => {
          let verdict;
          try {
            verdict = await annualHandoffGuard({
              db: trx || db, estimateIds: explicitEstimateIds, texts: [body],
            })();
          } catch (guardErr) {
            const err = new Error(`annual offer guard failed: ${guardErr.message}`);
            err.code = 'ANNUAL_OFFER_GUARD_FAILED';
            err.annualOfferGuardFailed = true;
            err.retryable = true;
            err.cause = guardErr;
            throw err;
          }
          if (verdict.blocked) {
            const err = new Error('annual_offer_withheld');
            err.code = 'ANNUAL_OFFER_WITHHELD';
            err.annualOfferWithheld = true;
            throw err;
          }
        };
        const runDisclaimedGate = async () => {
          // callback_number_needed — disclaimed-number hold (PR #4807 codex
          // round 6, structural). The LAST await before messages.create()
          // for EVERY SMS, on the caller's handoff transaction when there is
          // one: sendCustomerMessage checks the same predicate earlier (its
          // audited step 6.45 and providerPreparationCheck), but legacy
          // callers reach sendSMS directly, and a hold committed during any
          // await above must still stop the send. Fails CLOSED (an unreadable
          // hold reads as held). Internal staff alerts are exempt — they only
          // ever reach known owner/admin phones (the guard above) and are not
          // texts to a caller. Mapped through the providerPreSendCheckFailed
          // shape both catch sites below already translate into a retryable,
          // never-attempted refusal.
          if (!isInternalAdminAlertType(options.messageType)) {
            const { disclaimedNumberBlocksSend } = require('./disclaimed-number-holds');
            if (await disclaimedNumberBlocksSend({ to, conn: trx || db })) {
              const err = new Error('Caller disclaimed this number (callback_number_needed)');
              err.code = 'CALLBACK_NUMBER_HOLD';
              err.retryable = true;
              err.providerPreSendCheckFailed = true;
              throw err;
            }
          }
        };
        const runWebsiteLineGate = async () => {
          // A website-only line texts only someone who already called or
          // texted it (website-line-contact.js). The send routes, the queue
          // and the scheduled dispatcher refuse earlier with their own
          // message; this is the seam every SMS crosses, so a path that
          // keeps a thread's line (a dashboard reply that falls back to the
          // customer's current phone, an applicant reply, an approved agent
          // draft) cannot give the line to a number that never contacted it.
          // Any other line returns at once, with no read. Read on the
          // caller's handoff transaction when there is one. Fails CLOSED: an
          // unreadable check refuses, and the send may be tried again. It
          // runs BEFORE the suppression gates, so the disclaimed-number hold
          // stays the last read before the SDK (a hold committed during this
          // read is still seen). It does not repeat after the attempt marker
          // below: a contact is never taken back, so a pass here cannot turn
          // into a refusal.
          const { websiteLineRefusal } = require('./website-line-contact');
          let refusal;
          try {
            refusal = await websiteLineRefusal(fromNumber, to, { database: trx || db });
          } catch (checkErr) {
            const err = new Error('The website-only line could not be checked before the send');
            err.code = 'WEBSITE_LINE_UNVERIFIED';
            err.retryable = true;
            err.providerPreSendCheckFailed = true;
            err.cause = checkErr;
            throw err;
          }
          if (refusal) {
            const err = new Error(refusal);
            err.code = 'WEBSITE_LINE_FIRST_CONTACT';
            err.retryable = false;
            err.providerPreSendCheckFailed = true;
            throw err;
          }
        };
        // The caller-owned provider-boundary predicate runs FIRST (Codex #5334 P1 reverses the round-43 placement: it used to
        // sit after the disclaimed-number hold; the hold is a suppression gate and now closes the window instead).
        if (typeof options.providerPreSendCheck === 'function') {
          let providerVerdict;
          try {
            providerVerdict = await options.providerPreSendCheck({
              channel: 'sms',
              dbi: trx || db,
            });
          } catch (checkErr) {
            const err = new Error(checkErr?.message || 'provider pre-send check failed');
            err.code = checkErr?.code || 'PROVIDER_PRE_SEND_CHECK_FAILED';
            err.retryable = checkErr?.retryable === true;
            err.providerPreSendCheckFailed = true;
            err.cause = checkErr;
            throw err;
          }
          if (!providerVerdict || providerVerdict.ok !== true) {
            const err = new Error(providerVerdict?.reason || 'provider pre-send check did not pass');
            err.code = providerVerdict?.code || 'PROVIDER_PRE_SEND_CHECK_FAILED';
            err.retryable = providerVerdict?.retryable === true;
            err.deferred = providerVerdict?.deferred === true;
            err.nextAllowedAt = providerVerdict?.nextAllowedAt;
            err.providerPreSendCheckFailed = true;
            throw err;
          }
        }
        await runWebsiteLineGate();
        await runAnnualGate();
        await runDisclaimedGate();
        // Pre-push audit P1 (round 5): the guard above just awaited its own
        // DB reads — real time the send-window boundary re-check (the
        // caller's own preSendCheck, run once, earlier, before this
        // handoff even started) never accounted for. Mirrors send-
        // customer-message.js's own pattern for exactly this class of gap
        // (push-channel-routing.js's post-attempt recheck): a caller
        // wired through that pipeline exposes a synchronous, DB-free
        // isStillValid() on its preSendCheck for precisely this — the
        // LAST synchronous operation before the SDK request, so nothing
        // async can follow it and reopen the race. A caller with no
        // isStillValid (this legacy path bypasses sendCustomerMessage
        // entirely for some direct callers) is unaffected — nothing to
        // recheck without it.
        if (typeof options.preSendCheck?.isStillValid === 'function'
            && options.preSendCheck.isStillValid() !== true) {
          const err = new Error('send window closed before the provider handoff');
          err.code = 'QUIET_HOURS_HOLD';
          err.sendWindowClosed = true;
          err.retryable = true;
          throw err;
        }
        // The REAL attempt boundary (codex #5018 r15 P1) — the LAST
        // synchronous point before dispatchStarted flips true and
        // messages.create() runs; providerPreSendCheck above and
        // disclaimedNumberBlocksSend/preSendCheck.isStillValid still ahead
        // of it can each block or throw, so a caller's durable "this attempt
        // may have reached the provider" marker must not commit until here,
        // or a block/crash in that gap would leave a marker for an unsent
        // SMS. Optional and additive — a no-op for every caller that
        // doesn't pass it, byte-identical to before.
        if (typeof options.onDispatchStart === 'function') {
          await options.onDispatchStart();
          // The marker is committed from here: EVERY refusal below must undo it (onDispatchAbort, the same optional/additive
          // shape) — otherwise recoverAbandonedClaim would treat a send that never reached dispatchStarted/messages.create()
          // as ambiguous forever, when it is provably safe to retry.
          const abortMarker = async (why) => {
            if (typeof options.onDispatchAbort === 'function') {
              try { await options.onDispatchAbort(); } catch (undoErr) { logger.error(`[twilio] onDispatchAbort failed after ${why}: (code=${undoErr?.code || 'none'})`); }
            }
          };
          // Predicates that declare themselves safe to repeat (`afterMarker`, the live-ETA checks) run ONCE MORE after the
          // durable attempt marker's await (round-43 P2). Predicates without `afterMarker` keep their once-only contract.
          if (typeof options.providerPreSendCheck?.afterMarker === 'function') {
            let repeatVerdict;
            let repeatError = null;
            try {
              repeatVerdict = await options.providerPreSendCheck.afterMarker({ channel: 'sms', dbi: trx || db });
            } catch (checkErr) {
              repeatError = checkErr;
            }
            if (repeatError || !repeatVerdict || repeatVerdict.ok !== true) {
              await abortMarker('a post-marker provider pre-send refusal');
              const err = new Error(repeatError?.message || repeatVerdict?.reason || 'provider pre-send check did not pass');
              err.code = repeatError?.code || repeatVerdict?.code || 'PROVIDER_PRE_SEND_CHECK_FAILED';
              err.retryable = (repeatError?.retryable ?? repeatVerdict?.retryable) === true;
              err.providerPreSendCheckFailed = true;
              throw err;
            }
          }
          // SUPPRESSION GATES LAST (Codex #5334 P1): the marker write and the repeat above are real awaits, so the annual-offer
          // withhold and the disclaimed-number hold are read AGAIN after them, then the synchronous send-window check (codex #5018 r15
          // pre-push P1: the marker write is wall-clock time that can carry the window's close) — the LAST operation before the
          // SDK request, nothing asynchronous after it. A throw undoes the marker like every other refusal here.
          try {
            await runAnnualGate();
            await runDisclaimedGate();
          } catch (gateErr) {
            await abortMarker('a post-marker suppression refusal');
            throw gateErr;
          }
          if (typeof options.preSendCheck?.isStillValid === 'function'
              && options.preSendCheck.isStillValid() !== true) {
            await abortMarker('a post-marker window close');
            const err = new Error('send window closed during the provider handoff marker write');
            err.code = 'QUIET_HOURS_HOLD';
            err.sendWindowClosed = true;
            err.retryable = true;
            throw err;
          }
        }
        handoffAt = new Date();
        smsAttemptAt = handoffAt;
        dispatchStarted = true;
        // A timeout/reset/5xx after this point may have reached Twilio even
        // though no SID made it back to us. Only a concrete 4xx response can
        // move the outcome back to definitive non-delivery in the catch.
        deliveryOutcome = "uncertain";
        providerCoordination.captureProviderContext(providerHandoffReservation, {
          to, fromNumber, body, messageType: options.messageType || 'manual',
          channel: 'sms', providerAcceptedAt: handoffAt, metadata: providerSmsMetadata(),
        });
        providerCoordination.recordProviderOutcome(providerHandoffReservation, { deliveryOutcome: 'uncertain' });
        try {
          message = await c.messages.create(msgPayload);
        } catch (createErr) {
          // codex #5196 r4 P2: a definitive rejection here still has the
          // caller's withSmsHandoff transaction open — lockSmsPhone is
          // still held. Give the caller a chance to clear its own
          // pre-provider marker (onDispatchAbort's sibling for THIS
          // outcome) before that lock releases, instead of only after
          // sendCustomerMessage returns. Same predicate as the outer catch
          // below, so the two can never disagree. Best-effort: never lets
          // a hook failure change the original error.
          // 21610 is excluded: its opt-out is recorded only in the outer
          // catch (recordSyncProviderOptOut), after this lock releases, so
          // the marker must stay until then or a queued sender could see
          // neither and text an opted-out number. The caller's post-return
          // cleanup removes it after that write.
          if (typeof options.onDispatchRejected === 'function' && isDefinitiveTwilioRejection(createErr)
              && String(createErr.code) !== '21610') {
            try {
              await options.onDispatchRejected();
            } catch (hookErr) {
              logger.error(`[twilio] onDispatchRejected failed: (code=${hookErr?.code || 'none'})`);
            }
          }
          throw createErr;
        }
        if (!message?.sid) throw new Error("Twilio messages.create returned no SID");
        acceptedMessage = message;
        deliveryOutcome = "accepted";
        providerCoordination.recordProviderOutcome(providerHandoffReservation, {
          deliveryOutcome: 'accepted', providerMessageId: message.sid, channel: 'sms',
        });
        // codex #5018 structural fix (post-r7): the in-transaction insert
        // below is now OPT-IN (`options.logInHandoff`). r15 moved it inside
        // dispatch() unconditionally so linkSentRecently and its siblings
        // could see the evidence before a caller's phone lock released —
        // but every OTHER withSmsHandoff caller in the repo already holds
        // its own row locks (customers, call_log, etc.) when this insert
        // takes sms_log's customer_id FK's KEY SHARE lock, and each new
        // caller found so far (reschedule links, review requests, executeMerge)
        // needed its own lock-order fix to avoid an inversion against THIS
        // insert. Narrowing it to only the callers whose evidence actually
        // needs to commit before the lock releases stops that from
        // recurring for every future withSmsHandoff caller. Non-opt-in
        // callers get main's original post-handoff, plain-`db`, out-of-
        // transaction insert further down (`if (!options.logInHandoff)`),
        // byte-identical to origin/main's behavior.
        if (options.logInHandoff) {
          // codex #5018 r15/r16 P1 follow-up: take the SAME advisory key
          // the recovery insert below already does
          // (hashtextextended('sms_log_sid:'||sid, 0)) — on `trx` itself,
          // never inside a savepoint: pg_advisory_xact_lock releases only
          // at REAL transaction end (COMMIT/ROLLBACK), never at a savepoint
          // boundary, so one acquisition here covers every attempt below.
          // Only when a real trx is held: an xact-scoped lock taken on a
          // bare `db` call (no transaction) would release the instant that
          // single query finished, guarding nothing — the ORIGINAL window
          // this closes only exists for the opt-in, transaction-scoped path
          // this whole block already requires. See the recovery lock's own
          // comment, below, for what taking it HERE too actually closes: if
          // the COMMIT here succeeded but its acknowledgement was lost,
          // recovery's own lock acquisition now genuinely blocks until this
          // transaction ends, then its SELECT sees the committed row and
          // skips inserting; if this transaction instead rolled back,
          // recovery finds nothing and inserts once, itself.
          const sidLockKey = `sms_log_sid:${message.sid}`;
          if (trx) {
            await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [sidLockKey]);
          }
          const insertLogRow = (conn) => conn('sms_log').insert(buildSmsLogRow());
          try {
            // codex #5196 P1-B: SAVEPOINT-wrapped — `trx.transaction(...)`
            // called on an already-open `trx` is a nested SAVEPOINT in knex
            // (the same idiom routes/booking.js and others already use),
            // never a new top-level transaction. Before this fix, a failed
            // INSERT here left the OUTER transaction aborted (Postgres:
            // once a statement inside a transaction errors, every later
            // statement — including COMMIT — fails too, until a ROLLBACK
            // brings it back), which is exactly why the old code below had
            // to `throw logErr` and force the caller's whole transaction to
            // roll back, releasing its phone lock (lockSmsPhone) before ANY
            // recovery could run — the gap a waiting composer send, Leads
            // send, or this lane's own worker tick could land in. A
            // savepoint failure instead leaves `trx` itself valid, so the
            // catch below can recover WHILE the phone lock is still held.
            if (trx) {
              await trx.transaction((sp) => insertLogRow(sp));
            } else {
              await insertLogRow(db);
            }
          } catch (logErr) {
            logger.error(`SMS log failed: (code=${logErr?.code || 'none'})`);
            if (trx) {
              // Recover INSIDE this still-open transaction, on a FRESH
              // savepoint, idempotent on twilio_sid exactly like the
              // post-rollback recovery further below (same check-then-
              // insert shape). Succeeding here means the recovered row
              // commits ATOMICALLY with everything else this handoff
              // writes — by the time the phone lock actually releases
              // (trx's own COMMIT), the row is already visible to any
              // waiter, closing the insert-failure case fully. Only a
              // genuinely broken connection/transaction reaches the
              // rethrow, which falls through to the post-rollback recovery
              // below as the last-resort backstop — the same outcome this
              // whole block produced before this fix, unchanged for that
              // narrow case.
              try {
                await trx.transaction(async (sp) => {
                  const alreadyLogged = await sp('sms_log').where({ twilio_sid: message.sid }).first('id');
                  if (!alreadyLogged) await insertLogRow(sp);
                });
              } catch (recoverErr) {
                logger.error(`SMS log in-handoff recovery also failed, falling back to post-rollback recovery: (code=${recoverErr?.code || 'none'})`);
                throw logErr;
              }
            }
          }
        }
      };
      if (typeof options.withSmsHandoff === 'function') {
        let verdict;
        try {
          verdict = await options.withSmsHandoff(dispatch, smsHandoffContext(providerHandoffReservation));
        } catch (err) {
          if (!acceptedMessage && dispatchStarted) throw err;
          if (err && err.annualOfferWithheld) {
            // Permanent, non-retryable refusal — never the generic
            // "handoff check failed, retryable" shape below, which would
            // tell a retry-on-boundary-failure caller to try again.
            verdict = { ok: false, code: 'ANNUAL_OFFER_WITHHELD', reason: 'annual_offer_withheld', retryable: false };
          } else if (err && err.annualOfferGuardFailed) {
            // Pre-push audit P1 (round 13): the guard's own DB read threw —
            // a pre-send infrastructure failure, not a definite refusal and
            // not a provider outcome. Retryable, same as sendWindowClosed
            // below, and never the generic Twilio-failure-alert/retry path.
            verdict = { ok: false, code: err.code || 'ANNUAL_OFFER_GUARD_FAILED', reason: err.message, retryable: true };
          } else if (err && err.sendWindowClosed) {
            // Round 5 P1: the final isStillValid recheck (inside dispatch,
            // above) closed after the guard's own DB reads — the SAME
            // deferral contract as any other send-window hold (retryable,
            // never treated as a definite failure).
            verdict = { ok: false, code: err.code || 'QUIET_HOURS_HOLD', reason: err.message, retryable: true };
          } else if (err && err.providerPreSendCheckFailed) {
            verdict = {
              ok: false,
              code: err.code || 'PROVIDER_PRE_SEND_CHECK_FAILED',
              reason: err.message,
              retryable: err.retryable === true,
              deferred: err.deferred === true,
              nextAllowedAt: err.nextAllowedAt,
              validator: 'provider_pre_send_check_boundary',
            };
          } else if (!dispatchStarted) {
            verdict = { ok: false, code: 'SMS_HANDOFF_CHECK_FAILED',
              reason: 'SMS handoff authority check failed', retryable: true };
          } else {
            // The read-only guard may fail to commit after Twilio accepts.
            // Preserve that known acceptance so callers cannot retry the SMS.
            logger.warn('[sms] Authority guard failed after provider acceptance', { code: err.code });
            // codex #5018 round-2 P1, now scoped to the opt-in path only:
            // dispatch()'s own sms_log insert only ran INSIDE the caller's
            // handoff transaction when `options.logInHandoff` is set (see
            // dispatch() above) — a non-opt-in caller's insert hasn't
            // happened yet at all (it runs post-handoff, further down,
            // unconditionally, main's original behavior), so there is
            // nothing to recover here for it. For an opt-in caller: if that
            // transaction rolled back, or its own commit itself failed
            // (this catch), the insert rolls back with it even though
            // Twilio genuinely accepted the message. Readers like
            // linkSentRecently and delivery reconciliation would then see
            // no evidence at all and permit a duplicate send. Recreate the
            // row on the base connection, outside the now-dead
            // transaction — never `trx`, which the caller's own rollback
            // may already have released or which never committed at all.
            // Idempotent on twilio_sid: a caller whose commit actually
            // SUCCEEDED and only threw some later, unrelated error (e.g.
            // releasing its own advisory lock after commit) must never get
            // a duplicate row for the one send that already landed.
            if (options.logInHandoff) {
              try {
                // codex #5018 P2: twilio_sid carries no UNIQUE constraint
                // (never added here — a migration on this hot table, which
                // may already hold duplicates, is out of scope) — so a bare
                // SELECT-then-INSERT can still race ITSELF: two recovery
                // attempts for the SAME sid (e.g. this same catch running
                // twice for one send, or two processes each recovering
                // after a lost commit acknowledgement) could both see
                // `alreadyLogged` as false and both insert. Serialize the
                // check-then-insert with a transaction-scoped advisory
                // lock keyed on the sid, in a FRESH transaction on the
                // base connection — never `trx`, the caller's own
                // transaction is already dead by the time this catch
                // runs. Same single-key hashtextextended(key, 0)
                // derivation utils/customer-comms-lock.js's
                // lockCustomerComms uses, in its own namespace so it can
                // never collide with that lock or with lockSmsPhone's
                // separate two-key family.
                //
                // codex #5018 r15/r16 P1 follow-up: the ORIGINAL in-handoff
                // insert above now takes this SAME key, transaction-scoped
                // on its own held trx, right before it inserts — closing
                // the window this comment used to say nothing but a real
                // UNIQUE constraint could close. Before that follow-up, this
                // lock only serialized recovery attempts against EACH
                // OTHER: the original transaction held no lock of its own,
                // so a recovery attempt could run its check-then-insert
                // WHILE the original was still open (its insert made but
                // not yet committed, invisible to this SELECT under READ
                // COMMITTED) and land a genuine duplicate the instant the
                // original then committed. Now, a recovery attempt racing
                // a still-open original genuinely blocks on THIS
                // pg_advisory_xact_lock call until that original's
                // transaction ends: if it committed, the lock's release IS
                // the commit becoming visible, and the SELECT below finds
                // the row and skips; if it rolled back, the SELECT finds
                // nothing and this inserts once, itself. The one case that
                // was never in scope for either lock, before or after this
                // follow-up, is a completely UNRELATED failure this whole
                // `if (options.logInHandoff)` catch is for — the original's
                // commit genuinely lost in flight (a real network partition
                // mid-COMMIT) rather than merely un-acknowledged; ordinary
                // Postgres commit visibility has no such gap on one primary.
                //
                // codex #5196 P1-B: this is the COMMIT-failure case — the
                // caller's own transaction already rolled back (or failed to
                // commit) by the time this catch runs, which means its
                // lockSmsPhone has ALREADY released. Re-acquire it here,
                // BEFORE the sid lock and the check-then-insert, so this
                // recovery competes fairly for the SAME phone lock against
                // any waiter (a composer send, admin-leads' manual send, or
                // this lane's own next worker tick) instead of writing the
                // recovery row unprotected while a waiter already reads
                // linkSentRecently with no evidence.
                //
                // For a consultation-link send specifically, this gap is now
                // fully closed, not merely narrowed: linkSentRecently's own
                // consultation_link_send_attempts check (codex #5196, see
                // that function) reads a row EVERY consultation-link sender
                // (this lane's own worker, admin-leads.js, admin-
                // communications.js) writes at onDispatchStart — BEFORE
                // messages.create() runs, on markerDb()'s own separate,
                // immediately-committed connection — so it is already
                // durably visible to any waiter's read well before this
                // recovery transaction even opens, regardless of how
                // Postgres's own lock queue orders lockSmsPhone
                // re-acquisition here. Re-acquiring the lock is still
                // correct — it is what serializes this sms_log recovery
                // insert itself against a concurrent writer — it is just no
                // longer what closes the consultation-link duplicate-send
                // window.
                await db.transaction(async (trx) => {
                  await lockSmsPhone(trx, to);
                  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`sms_log_sid:${message.sid}`]);
                  const alreadyLogged = await trx('sms_log').where({ twilio_sid: message.sid }).first('id');
                  if (!alreadyLogged) await trx('sms_log').insert(buildSmsLogRow());
                });
              } catch (recoveryErr) {
                logger.error(`SMS log recovery insert failed after handoff rollback: (code=${recoveryErr?.code || 'none'})`);
              }
            }
          }
        }
        if (!acceptedMessage) {
          if (dispatchStarted) throw new Error('SMS handoff ended without confirmed provider acceptance');
          return { success: false, preSendBlocked: true,
            code: verdict?.code || 'SMS_HANDOFF_CHECK_FAILED',
            error: verdict?.reason || 'SMS handoff authority was not established',
            retryable: verdict?.retryable === true,
            ...(verdict?.deferred ? { deferred: true } : {}),
            ...(verdict?.nextAllowedAt ? { nextAllowedAt: verdict.nextAllowedAt } : {}),
            validator: verdict?.validator || 'check_sms_handoff_authority',
            deliveryOutcome: 'not_sent' };
        }
      } else {
        await dispatch();
      }
      logger.info(
        `SMS sent to ${maskPhone(to)} from ${maskPhone(fromNumber)}: ${message.sid}`,
      );
      if (pushRoute === "push_and_sms") {
        // Companion push, best-effort and only now that Twilio accepted the
        // SMS — never awaited into the send path.
        void PushRouting.sendCompanionPush({
          customerId: options.customerId,
          to,
          body,
          messageType: options.messageType,
          appointmentId: options.appointmentId || null,
          preSendCheck: options.preSendCheck,
        }).catch(() => {});
      }

      if (options.logInHandoff) {
        // sms_log was already written INSIDE dispatch() (codex #5018 r15
        // pre-push P1, now opt-in — see dispatch()'s own comment), on the
        // caller's held trx, so the evidence linkSentRecently and its
        // siblings read commits before any lock guarding this send
        // releases. Nothing left to do here for this caller.
      } else {
        // origin/main's original sms_log insert, unchanged: post-handoff,
        // on the plain base connection (never `trx`), log-and-swallow on
        // failure. Every withSmsHandoff caller that does not opt into
        // `logInHandoff` gets exactly this — the transaction it already
        // committed (or rolled back) by this point never sees this insert,
        // so it can hold whatever row locks it needs without a new
        // ordering conflict against sms_log's customer_id FK KEY SHARE.
        try {
          await db("sms_log").insert(buildSmsLogRow());
        } catch (logErr) {
          logger.error(`SMS log failed: (code=${logErr?.code || 'none'})`);
        }
      }
      // The dual-write to unified messages below is unaffected either way —
      // it is a fire-and-forget `.then()`, never awaited into the send
      // path, and not the row linkSentRecently or delivery reconciliation
      // read as evidence.
      require("./conversations")
        .recordTouchpoint({
          customerId: options.customerId || null,
          channel: "sms",
          ourEndpointId: fromNumber,
          contactPhone: to,
          direction: "outbound",
          body: redactOfferLinks(body),
          authorType: options.adminUserId ? "admin" : "system",
          adminUserId: options.adminUserId || null,
          twilioSid: message.sid,
          media: options.media || explicitMedia,
          messageType: options.messageType || "manual",
          deliveryStatus: "sent",
          ...touchpointMetadataPatch(options, sentToKnownOwnerPhone),
        })
        .then((recorded) => {
          if (!recorded?.message) return null;
          return require("./reply-training-capture").captureReplyExampleForMessage(recorded.message, {
            customerId: options.customerId || null,
            metadata: {
              captureSource: "twilio_send_sms",
              originalMessageType: options.messageType || "manual",
              agentDecisionId: options.agentDecisionId || null,
              agentDraft: options.agentDraft || null,
              suggestedReply: options.suggestedReply || null,
            },
          });
        })
        .catch(() => {});

      return { success: true, sid: message.sid, fromNumber, deliveryOutcome: "accepted", ...(withheldLinksRewritten ? { withheldLinksRewritten } : {}) };
    } catch (err) {
      // No withSmsHandoff (a plain `await dispatch()` above): the guard's
      // throw lands here directly. A permanent, non-retryable refusal —
      // never the generic Twilio-failure-alert/retry path below, which
      // would fire a false ops alert and misclassify this as an ambiguous
      // provider failure for a request that was never attempted.
      if (err && err.annualOfferWithheld) {
        return {
          success: false, sid: null, guardBlocked: true, preSendBlocked: true,
          code: 'ANNUAL_OFFER_WITHHELD', error: 'annual_offer_withheld',
          deliveryOutcome: 'not_sent',
        };
      }
      // Round 5 P1: same no-handoff landing spot for the final isStillValid
      // recheck's refusal — retryable (a window hold, not a definite
      // failure), never the Twilio-failure-alert path below.
      if (err && err.sendWindowClosed) {
        return {
          success: false, sid: null, preSendBlocked: true,
          code: err.code || 'QUIET_HOURS_HOLD', error: err.message,
          retryable: true, deliveryOutcome: 'not_sent',
        };
      }
      // Pre-push audit P1 (round 13, twilio.js:964): no withSmsHandoff —
      // the guard's own lookup failure (dispatch()'s wrapped throw) lands
      // here directly. Without this, it would fall into the generic
      // Twilio-failure classification below: formatTwilioSendError treats
      // it as a provider error, and an unrecognized error code (e.g.
      // PostgreSQL 57P01) defaults retryable:false there — permanently
      // failing an unsent scheduled message over a transient DB read, not
      // a real provider rejection. Same retryable/not-attempted shape as
      // sendWindowClosed above; the SDK was never called.
      if (err && err.annualOfferGuardFailed) {
        return {
          success: false, sid: null, preSendBlocked: true,
          code: err.code || 'ANNUAL_OFFER_GUARD_FAILED', error: err.message,
          retryable: true, deliveryOutcome: 'not_sent',
        };
      }
      if (err && err.providerPreSendCheckFailed) {
        return {
          success: false, sid: null, preSendBlocked: true,
          code: err.code || 'PROVIDER_PRE_SEND_CHECK_FAILED', error: err.message,
          retryable: err.retryable === true,
          deferred: err.deferred === true,
          nextAllowedAt: err.nextAllowedAt,
          validator: 'provider_pre_send_check_boundary',
          deliveryOutcome: 'not_sent',
        };
      }
      if (deliveryOutcome === "uncertain" && isDefinitiveTwilioRejection(err)) {
        deliveryOutcome = "not_sent";
      }
      const providerError = formatTwilioSendError(err);
      logger.error(`SMS send failed to ${maskPhone(to)}: ${providerError}`);
      void require("./twilio-failure-alerts")
        .alertTwilioFailure({
          channel: "sms",
          direction: "outbound",
          phase: "send_api",
          status: "failed",
          errorCode: err.code,
          errorMessage: providerError,
          from: attemptedFrom,
          to,
          link: "/admin/communications",
        })
        .catch((alertErr) => {
          logger.error(
            `[twilio-alerts] async notification failed: ${alertErr.message}`,
          );
        });
      // Send-time 21610 = the recipient's carrier opt-out verdict with no
      // SID and no delivery callback to ever record it — persist it HERE,
      // the choke point every sender passes through (codex #3495; the
      // provider wrapper and all direct callers funnel into sendSMS).
      if (String(err.code) === '21610') {
        try {
          await require('./messaging/sync-optout').recordSyncProviderOptOut({
            phone: to, attemptAt: smsAttemptAt, source: 'twilio_send_21610',
          });
        } catch (optoutErr) {
          logger.error(`[twilio] sync-optout recording threw: (code=${optoutErr?.code || 'none'})`);
        }
      }
      const wrapped = new Error(`Failed to send SMS: ${providerError}`);
      wrapped.providerError = providerError;
      wrapped.code = err.code;
      wrapped.status = err.status;
      wrapped.providerOutcome = {
        sent: deliveryOutcome === "accepted",
        provider: "twilio",
        deliveryOutcome,
        ...(acceptedMessage?.sid ? { providerMessageId: acceptedMessage.sid } : {}),
        ...(deliveryOutcome === "accepted" && handoffAt ? { sentAt: handoffAt.toISOString() } : {}),
      };
      throw wrapped;
    } finally {
      await providerCoordination.finalizeProviderHandoffReservation({
        handle: providerHandoffReservation,
        outcome: {
          deliveryOutcome,
          ...(acceptedMessage?.sid ? { providerMessageId: acceptedMessage.sid, channel: 'sms' } : {}),
        },
        settle: ownsProviderHandoffReservation,
      });
    }
  },

  /**
   * Send 24-hour service reminder
   * Called by cron job the day before scheduled service
   */
  // The customer's notification_prefs row as it applies to ONE visit (app
  // property scope, PR 3): a NON-primary saved property's toggles when
  // enforced, shadow-logged otherwise. An unreadable property under
  // enforcement THROWS — the callers map that to a retry — but not silently:
  // en-route / arrived have no scheduler retry lane for an ungrouped visit,
  // so the office is belled first (in-session review on f9945dc89).
  async _visitPrefsFor(customerId, scheduledServiceId, source) {
    const row = await db("notification_prefs").where({ customer_id: customerId }).first();
    try {
      return await require('./property-notification-prefs').prefsForVisit(row, customerId, scheduledServiceId, source, undefined, { trackText: source });
    } catch (err) {
      try {
        const { raiseAdminAlert } = require('./admin-alert-compose');
        const rawLabel = String(source || 'appointment').replace(/_/g, ' ').replace(/\blegacy\b/i, '').replace(/\s+/g, ' ').trim();
        const sourceLabel = rawLabel && rawLabel.length <= 24 ? rawLabel : 'appointment';
        await raiseAdminAlert('appointment', {
          area: 'Schedule',
          action: 'contact customer after blocked visit text',
          why: `The ${sourceLabel} text was not sent because the property notification settings could not be read.`,
          severity: 'needs-you',
          link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
          subject: scheduledServiceId ? { type: 'visit', id: String(scheduledServiceId) } : { type: 'customer', id: String(customerId) },
          doneWhen: 'customer_contacted',
          who: 'person',
        }, {
          bell: true,
          dedupeKey: `property-prefs-unreadable:${scheduledServiceId}:${source}`,
          detail: `The ${String(source || 'appointment').replace(/_/g, ' ')} text for visit ${scheduledServiceId} could not be sent: the property's notification settings were unreadable. Please contact the customer.`,
          metadata: { scheduledServiceId, customerId, source },
        });
      } catch (bellErr) {
        logger.error(`[twilio] unreadable-property bell failed for ${scheduledServiceId}: ${bellErr.message}`);
      }
      throw err;
    }
  },

  async sendServiceReminder(customerId, scheduledServiceId) {
    const customer = await db("customers").where({ id: customerId }).first();
    const service = await db("scheduled_services")
      .where({ id: scheduledServiceId })
      .leftJoin(
        "technicians",
        "scheduled_services.technician_id",
        "technicians.id",
      )
      .select("scheduled_services.*", "technicians.name as tech_name")
      .first();

    if (!customer || !service) return;

    // Check if customer has this notification enabled — for a NON-primary
    // saved property, that property's own toggle (app property scope, PR 3;
    // enforced under GATE_APP_PROPERTY_TEXTS, shadow-logged otherwise).
    const prefs = await this._visitPrefsFor(customerId, scheduledServiceId, 'reminder_24h_legacy');
    if (!prefs?.service_reminder_24h || !prefs?.sms_enabled) return;

    const time = service.window_start
      ? formatTime(service.window_start)
      : "a time to be confirmed";
    // reminder_24h renders {window} (the 2-hour arrival range), and
    // getTemplate suppresses the entire SMS on an unresolved placeholder —
    // this sender must supply it exactly like AppointmentReminders does.
    const { spokenArrivalWindow } = require("../utils/sms-time-format");
    const arrivalWindow = spokenArrivalWindow(service.window_start);

    // Self-serve reschedule deep link clause — reminder_24h renders with
    // {reschedule_line}, and getTemplate suppresses the whole SMS on an
    // unresolved placeholder, so this path must always pass it too.
    const { buildRescheduleLink } = require("./reschedule-link");
    const reschedule = await buildRescheduleLink(scheduledServiceId, { customerId });
    // Card-hold fee policy clause (card-on-file spec Phase 1) — same
    // unresolved-placeholder contract as reschedule_line: '' for non-held
    // bookings, the disclosure for held ones.
    const cardHoldPolicyLine = await require("./estimate-card-holds")
      .cardHoldReminderLine(scheduledServiceId);

    const body =
      typeof smsTemplatesRouter.getTemplate === "function"
        ? await smsTemplatesRouter.getTemplate("reminder_24h", {
            first_name: customer.first_name || "",
            service_type: service.service_type || "service",
            time,
            window: arrivalWindow,
            reschedule_line: reschedule.line,
            card_hold_policy_line: cardHoldPolicyLine,
          }, { workflow: "twilio_reminder_24h", entity_type: "scheduled_service", entity_id: scheduledServiceId })
        : null;
    if (!body) {
      logger.warn(
        `[twilio] reminder_24h template missing/disabled — skipping reminder for customer ${customerId}`,
      );
      return;
    }

    return sendCustomerPolicySms({
      to: customer.phone,
      body,
      purpose: "appointment_reminder_24h",
      customerId,
      identityTrustLevel: "service_contact_authorized",
      messageType: "appointment_reminder",
    });
  },

  /**
   * Send "tech en route" notification
   * Called when tech marks job as started in the field
   *
   * trackToken (optional): when present, body includes the /track/:token
   * link so the customer can tap through to the live tracking page.
   * Phase 1 callers always pass a token (minted by migration backfill);
   * legacy callers that pass nothing still get a sensible bodyless message.
   */
  async sendTechEnRoute(customerId, techName, etaMinutes, trackToken = null, { operatorInitiated = false, notificationEventKey = null, scheduledServiceId = null, onSiteCoveredPhones = null } = {}) {
    const customer = await db("customers").where({ id: customerId }).first();
    // The visit's NON-primary saved property owns the en-route toggle (app
    // property scope, PR 3; enforced under GATE_APP_PROPERTY_TEXTS, shadow-
    // logged otherwise). A failed property read under enforcement throws —
    // the caller retries rather than texting on the customer row's answer.
    const prefs = await this._visitPrefsFor(customerId, scheduledServiceId, 'en_route');
    if (!customer) return;
    if (!prefs?.tech_en_route) { await dispatchAdminOnSiteEnRoute({ scheduledServiceId, customerId, techName, etaMinutes, coveredPhones: onSiteCoveredPhones }); return; }

    // Honor the customer's delivery-channel choice (portal Settings dropdown,
    // notification_prefs.en_route_channel). Account-level — resolved from the
    // primary profile like the appointment-reminder channels; anything
    // unrecognized (or a lookup failure) normalizes to 'sms' so legacy
    // customers see no behavior change.
    const AppointmentReminders = require("./appointment-reminders");
    // callback_number_needed hold (owner ruling 2026-09-25): the caller
    // disclaimed the inbound ANI as not their own with no spoken callback
    // (call-triage-flags.js's callerIdDisclaimedNeedsCallback) — texting
    // the en-route notice to that number would repeat the exact mistake
    // the hold exists to prevent. `attemptSms` below skips every contact
    // while held, so this naturally falls through to the email fallback.
    const callbackNumberHoldActive = typeof AppointmentReminders.callbackNumberHoldActiveForVisit === 'function'
      ? await AppointmentReminders.callbackNumberHoldActiveForVisit(scheduledServiceId)
      // Defensive only: every real caller gets the function from the actual
      // module — this covers a test double that mocks appointment-reminders.js
      // without it, where "not held" is exactly today's pre-existing behavior.
      : false;
    let channel = "sms";
    try {
      const channelRow = await AppointmentReminders.resolveChannelPrefsRow(customerId, prefs, customer);
      channel = AppointmentReminders.apptChannel(channelRow?.en_route_channel);
    } catch (e) {
      logger.warn(`[twilio] en-route channel lookup failed for customer ${customerId}: ${e.message} — defaulting to SMS`);
    }
    const smsAllowed = !!prefs?.sms_enabled;
    // Legacy gate, unchanged for text-first customers: SMS disabled with no
    // email preference means there is nothing to send.
    if (channel === "sms" && !smsAllowed) { await dispatchAdminOnSiteEnRoute({ scheduledServiceId, customerId, techName, etaMinutes, callbackNumberHoldActive, coveredPhones: onSiteCoveredPhones }); return; }

    // No tilde: `~` is a GSM-7 EXTENSION character costing TWO slots
    // instead of one, and it was the only extension char anywhere in the
    // template set. Dropped rather than reworded - the "E" in ETA already
    // carries the approximation.
    const etaLine = etaMinutes ? `ETA: ${etaMinutes} minutes.\n` : "";
    const customerContact = require("./customer-contact");
    const { getAppointmentContacts, getPrimaryContact, isServiceContactRole, firstNameFrom, prefsUnavailable } = customerContact;
    // Recipient double opt-in hold (gated) — same filter as the
    // appointment-reminder fanout: unconfirmed third-party recipients
    // (pending/declined recipient_optin row) don't get en-route texts.
    const { filterRecipientsByOptin } = require("./recipient-optin");
    const enRouteUnfiltered = getAppointmentContacts(customer, prefs);
    let contacts = await filterRecipientsByOptin(enRouteUnfiltered, customer.id);
    // The contact's own choices (contact login, GATE_CONTACT_LOGIN) narrow further.
    contacts = await require("./contact-notification-prefs").filterContactsByOwnPrefs(contacts, customer.id, "tech_en_route", { channel: "sms" });
    // Hold emptied a NON-empty list: fall back to the primary account
    // holder (their own consent is validated at send time) — an email-less
    // customer must still get the en-route notice somewhere (#2956 r9).
    // …but NEVER over an explicit opt-out (codex #2992 P1) — re-adding the
    // holder here would reinstate the very texts the toggle promises to stop.
    // An unreadable preference fails closed too.
    const primaryOptedOut = prefsUnavailable(prefs) || prefs?.appointment_notify_primary === false;
    if (!contacts.length && enRouteUnfiltered.length && !primaryOptedOut) {
      const primary = getPrimaryContact(customer);
      if (primary.phone) contacts = [{ ...primary, role: "primary" }];
    }
    // No early return on an empty contact list: a customer with an email but no
    // appointment phone contacts should still get the en-route notice by email
    // (handled by the fallback below).

    // GATE_CALL_GIVEN_VISIT_TEXTS (owner 2026-11-24, "yes, visit only"): a person the caller named on the
    // call that booked THIS visit also gets this visit's en-route text (informational, no tracker link),
    // sent by call-visit-recipient.js from the dispatch below and kept out of `results`, so it never
    // decides whether the notice counts as delivered for the account holder. Same entry rule as the
    // confirmation and reminders: a notice with no account contact at all sends no visit-only text either,
    // and a callback-number hold keeps every other contact out.
    const visitRecipientMode = scheduledServiceId && !callbackNumberHoldActive ? visitPeopleMode(prefs, enRouteUnfiltered.length) : null;
    const visitRecipients = visitRecipientMode ? require("./call-visit-recipient") : null;

    const origin = publicPortalUrl();
    const longTrackUrl = trackToken ? `${origin}/track/${trackToken}` : null;
    const trackUrl = longTrackUrl
      ? await shortenOrPassthrough(longTrackUrl, {
          kind: "tracking",
          entityType: "scheduled_services",
          customerId,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        })
      : null;

    const trackClause = trackUrl ? `Track live: ${trackUrl}\n\n` : "";
    const customerTechName = formatTechnicianForCustomer({ name: techName });

    const results = [];
    const {
      sendCustomerMessage,
    } = require("./messaging/send-customer-message");
    // Cached-landline shortcut: the customers.line_type cache is the customer's
    // PRIMARY phone (learned from Twilio Lookup or a prior 30006 bounce). If it's
    // a landline, the primary number can't receive SMS, so skip it and let the
    // email fallback carry the notice.
    const digitsOnly = (v) => String(v || "").replace(/\D/g, "").slice(-10);
    const primaryDigits = digitsOnly(customer.phone);
    const cachedPrimaryLandline = customer.line_type === "landline" && !!primaryDigits;
    let attemptedSms = false;
    let landlineSkipped = false;
    // The numbers this notice really texted: the visit-only leg skips exactly these.
    const servedPhones = [];
    const attemptSms = async () => {
      for (const contact of contacts) {
        // callback_number_needed hold — never text the disclaimed ANI (or
        // any other contact) on this visit; the email fallback below
        // carries the notice instead. Codex round 7 P2: an App-push
        // en-route never dials the number, so the account holder's App leg
        // still proceeds; if it falls back to SMS, sendCustomerMessage's
        // 6.45 / provider-boundary check and twilio.js dispatch() refuse it
        // (CALLBACK_NUMBER_HOLD) and the email fallback below runs.
        if (callbackNumberHoldActive && (channel !== 'push' || digitsOnly(contact.phone) !== primaryDigits)) continue;
        if (channel !== 'push' && cachedPrimaryLandline && digitsOnly(contact.phone) === primaryDigits) {
          landlineSkipped = true;
          continue;
        }
        // Service-contact slots store a full name (e.g. "Rhonda Whitney"); the
        // {first_name} template slot wants only the first token, so strip the rest.
        const firstName = firstNameFrom(contact.name) || customer.first_name || "";
        let body = null;
        if (typeof smsTemplatesRouter.getTemplate === "function") {
          body = await smsTemplatesRouter.getTemplate("tech_en_route", {
            first_name: firstName,
            tech_name: customerTechName,
            eta_line: etaLine,
            ...enRouteContactTrackVars(customerContact, customer, contact, trackClause, trackUrl),
          }, { workflow: "tech_en_route", entity_type: "customer", entity_id: customerId });
        }
        if (!body) {
          logger.warn(
            `[twilio] tech_en_route template missing/disabled — skipping en-route SMS for customer ${customerId}`,
          );
          continue;
        }
        attemptedSms = true;
        const enRouteResult = await sendCustomerMessage({
            to: contact.phone,
            body,
            channel: "sms",
            audience: "customer",
            purpose: "tech_en_route",
            customerId,
            // The visit this notice is about: rides provider → push routing →
            // push sink, where the deep link is qualified with the visit's
            // saved property (GitHub codex #4207 r11 P1) — without it an
            // App-delivered en-route push for a secondary house opened the
            // profile's primary and hid the active tracker.
            ...(scheduledServiceId ? { appointmentId: scheduledServiceId } : {}),
            identityTrustLevel:
              isServiceContactRole(contact.role)
                ? "service_contact_authorized"
                : "phone_matches_customer",
            // Send-window operator marker — threaded from markEnRoute for
            // manual tech/admin taps only; geofence/system transitions
            // never set it (validators/send-window.js).
            ...(operatorInitiated ? { operatorInitiated: true } : {}),
            metadata: { original_message_type: "tech_en_route", useCustomerChannel: true, notificationEventKey, templateKey: "tech_en_route" },
          });
        results.push(enRouteResult);
        if (enRouteResult?.sent) servedPhones.push(contact.phone);
      }
      return results.some((r) => r?.sent);
    };
    const sendEnRouteEmail = async () => {
      try {
        const AppointmentEmail = require("./appointment-email");
        const res = await AppointmentEmail.sendTechEnRouteEmail({
          customerId,
          scheduledServiceId,
          techName: customerTechName,
          etaMinutes,
          trackUrl: trackUrl || longTrackUrl,
          idempotencyKey: `appointment.en_route:${trackToken || customerId}`,
        });
        // A HELD email due to unreadable preferences has no retry lane on this
        // path — bell the office so an email-only service contact is not
        // silently skipped (GitHub codex #4299 r4 P1). Intentional holds
        // (street_level_hold / visit_on_hold / move_hold) deliberately block
        // delivery and must not ask staff to contact the customer.
        if (res?.held && res.reason === 'preferences_unavailable') {
          const { raiseAdminAlert } = require('./admin-alert-compose');
          await raiseAdminAlert('appointment', {
            area: 'Schedule',
            action: 'contact customer after held en-route email',
            why: 'Notification preferences could not be read, so the en-route email was not sent.',
            severity: 'needs-you',
            link: `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
            subject: scheduledServiceId ? { type: 'visit', id: String(scheduledServiceId) } : { type: 'customer', id: String(customerId) },
            doneWhen: 'customer_contacted',
            who: 'person',
          }, {
            bell: true,
            dedupeKey: `en-route-email-held:${scheduledServiceId || customerId}`,
            detail: `The en-route email for visit ${scheduledServiceId || customerId} could not be sent: notification preferences were unreadable. Please contact the customer.`,
            metadata: { scheduledServiceId, customerId },
          })
            .catch((bellErr) => logger.error(`[twilio] en-route email hold bell failed for ${customerId}: ${bellErr.message}`));
        }
        return res;
      } catch (e) {
        logger.warn(`[twilio] en-route email send failed for customer ${customerId}: ${e.message}`);
        return { ok: false, error: e.message };
      }
    };
    const alertUnreachable = async () => {
      try {
        // Visit-aware (app property scope, PR 3): reachability is judged on
        // the recipients THIS visit's saved property notifies (GitHub codex r5 P1).
        await AppointmentReminders.alertNoReachableChannel({ customerId, kind: "en_route", scheduledServiceId });
      } catch (e) {
        logger.warn(`[twilio] en-route no-channel alert failed for customer ${customerId}: ${e.message}`);
      }
    };

    // The visit-only leg (see above): dispatched ONCE, after the account holder's own delivery and whatever channel the
    // holder chose (a holder on email still has the named person texted). Its own entry checks, its own outcome:
    // `results` and the return value are the account holder's alone. notifyVisitRecipients never throws.
    try {
    // email — email only; when no usable email exists (none on file /
    // suppressed / provider error) fall back to SMS so the customer still
    // learns the tech is coming (mirrors deliverAppointmentNotice).
    if (channel === "email") {
      const emailRes = await sendEnRouteEmail();
      if (emailRes?.ok) return { success: true, results, emailSent: true };
      const delivered = smsAllowed ? await attemptSms() : false;
      if (!delivered) await alertUnreachable();
      return { success: delivered, results };
    }

    // both — SMS and email; alert a human only when neither lands.
    if (channel === "both") {
      const delivered = smsAllowed ? await attemptSms() : false;
      const emailRes = await sendEnRouteEmail();
      const emailOk = !!emailRes?.ok;
      if (!delivered && !emailOk) await alertUnreachable();
      return { success: delivered || emailOk, results, emailSent: emailOk };
    }

    // sms (default) — unchanged legacy behavior: SMS first, email only as the
    // undeliverable fallback.
    const delivered = await attemptSms();
    if (channel === 'push' && results.some((result) => result?.deferred)) return { success: delivered, results };

    // None of the contacts could receive the en-route text (landline / no mobile /
    // blocked), or there were no phone contacts at all — send the en-route notice
    // by email instead so the customer still knows the tech is on the way.
    let emailFallbackAccepted = false;
    if (!delivered && (attemptedSms || landlineSkipped || contacts.length === 0 || callbackNumberHoldActive)) {
      const emailRes = await sendEnRouteEmail();
      emailFallbackAccepted = emailRes?.ok === true;
      // Unlike confirmation/reminders, a locally-skipped en-route SMS (cached
      // landline / no phone contacts) produces no Twilio delivery callback, so
      // this is the only path that can flag an unreachable customer. If the email
      // also can't land (no address / suppressed), alert a human to call them.
      if (!emailRes?.ok && ((emailRes?.skipped && emailRes.reason === "missing_email") || emailRes?.blocked)) {
        await alertUnreachable();
      }
    }

    // codex round-2 P2 (PR #4807): a successful email fallback under the
    // callback_number_needed hold is a DEFINITIVE handled notice, not a
    // transient miss — reporting success:false here made track-transitions
    // treat it as retryable and could re-fire a stale "on the way" text
    // once the hold cleared. Scoped to the hold specifically; the
    // landline/no-contacts email-fallback cases keep their prior (push-only)
    // success semantics, unchanged.
    return { success: delivered || (channel === 'push' && emailFallbackAccepted) || (callbackNumberHoldActive && emailFallbackAccepted), results, emailSent: emailFallbackAccepted };
    } finally {
      if (visitRecipients) {
        await visitRecipients.notifyVisitRecipients({
          scheduledServiceId,
          kind: "en_route",
          customerId,
          excludePhones: servedPhones,
          ...visitRecipients.adminOnlyOpt(visitRecipientMode, mergeCoveredPhones(onSiteCoveredPhones, servedPhones)),
          // The person's OWN map-only link (a token minted on their row), never the holder's tracker link: that one
          // opens the report, the invoice and the cards after the visit.
          context: {
            techName: customerTechName,
            etaMinutes,
            trackUrlFor: (recipientToken) => buildVisitRecipientTrackUrl(origin, recipientToken),
          },
        });
      }
    }
  },

  /**
   * Send "tech arrived/on property" notification.
   *
   * Gated on its own per-customer opt-in (`notification_prefs.tech_arrived`)
   * so a customer can mute the arrival text independently of the en-route
   * text. Copy must not say "on the way" (that's en-route). Fired from
   * track-transitions markOnProperty when the live tracker flips to on-site.
   */
  async sendTechArrived(customerId, techName, { scheduledServiceId = null, scheduledDate = null, scheduledWindowStart = null, arrivedAt = null, serviceLabel } = {}) {
    const customer = await db("customers").where({ id: customerId }).first();
    // Same per-property toggle as en-route (app property scope, PR 3).
    const prefs = await this._visitPrefsFor(customerId, scheduledServiceId, 'arrived');
    // Deterministic local suppression (opt-out / SMS disabled / missing customer):
    // the arrival is "handled", not a retryable failure. The caller (markOnProperty)
    // keeps its idempotency guard stamped on this signal so no later same-job
    // signal re-fires a stale arrival text if the pref flips while on-site.
    if (!customer) return { success: false, suppressed: true, reason: "no_customer" };
    if (!prefs?.tech_arrived) return { success: false, suppressed: true, reason: "opt_out" };

    // Delivery channel (portal Settings dropdown, notification_prefs
    // .tech_arrived_channel; account-level like the reminder channels). The
    // email leg was retired 2026-08-06 (#3247) and restored 2026-09-06 on the
    // owner's go.
    const channel = await resolveArrivalChannel(customerId, prefs, customer);
    const smsAllowed = !!prefs?.sms_enabled;
    // Portal-wide email opt-out: AppointmentEmail sends on the
    // transactional_required stream and does not enforce this toggle itself
    // (same rule as the reminder promotion, appointment-reminders.js).
    const emailAllowed = prefs?.email_enabled !== false;
    if (channel === "sms" && !smsAllowed) return { success: false, suppressed: true, reason: "sms_disabled" };

    // callback_number_needed hold (owner ruling 2026-09-25) — see the
    // en-route twin above. Folded into heldAllSms/smsLegAvailable below so
    // ARRIVAL_DELIVERY's existing email-fallback branches carry the notice
    // instead of texting the disclaimed ANI.
    const AppointmentReminders = require("./appointment-reminders");
    const callbackNumberHoldActive = typeof AppointmentReminders.callbackNumberHoldActiveForVisit === 'function'
      ? await AppointmentReminders.callbackNumberHoldActiveForVisit(scheduledServiceId)
      // Defensive only: every real caller gets the function from the actual
      // module — this covers a test double that mocks appointment-reminders.js
      // without it, where "not held" is exactly today's pre-existing behavior.
      : false;

    const { getAppointmentContacts, isServiceContactRole, firstNameFrom } = require("./customer-contact");
    // Same recipient double opt-in hold as the en-route path above. When
    // the hold empties a NON-empty recipient list, do NOT early-return —
    // fall through so the email fallback / no-channel handling below still
    // runs (a held recipient must not permanently silence the arrival
    // notice; #2956 codex r5).
    const { filterRecipientsByOptin } = require("./recipient-optin");
    const unfilteredContacts = getAppointmentContacts(customer, prefs);
    const optedInContacts = await filterRecipientsByOptin(unfilteredContacts, customer.id);
    // The contact's own choices (contact login, GATE_CONTACT_LOGIN) narrow
    // further. A list THIS filter empties is a standing preference, not the
    // transient opt-in hold: heldAllSms below keys off the opt-in filter
    // alone, so an opted-out contact reads as handled, never retried
    // (codex #6363 r2 P2).
    const contacts = await require("./contact-notification-prefs").filterContactsByOwnPrefs(
      optedInContacts, customer.id, "tech_arrived", { channel: "sms" },
    );
    if (channel === "sms" && !contacts.length && !unfilteredContacts.length) {
      return { success: false, suppressed: true, reason: "no_contacts" };
    }

    const results = [];
    const { sendCustomerMessage } = require("./messaging/send-customer-message");
    const customerTechName = formatTechnicianForCustomer({ name: techName });
    // serviceLabel: the one-text-per-day rule's merged label when this single text stands for several visits.
    const serviceType = await arrivedServiceLabel(scheduledServiceId, serviceLabel);
    const arrivalDigits = (v) => String(v || "").replace(/\D/g, "").slice(-10);
    const arrivalHolderDigits = arrivalDigits(customer.phone);
    // Codex round 7 P2: under a callback-number hold the App-push arrival
    // still goes to the account holder's app (push never dials the number);
    // primaryAppOnly narrows the legs to that one contact. Its SMS fallback
    // is refused at the send boundary (CALLBACK_NUMBER_HOLD).
    const attemptSmsLegs = async ({ primaryAppOnly = false } = {}) => {
      for (const contact of contacts) {
        if (primaryAppOnly && (!arrivalHolderDigits || arrivalDigits(contact.phone) !== arrivalHolderDigits)) continue;
        // Service-contact slots store a full name (e.g. "Rhonda Whitney"); the
        // {first_name} template slot wants only the first token, so strip the rest.
        const firstName = firstNameFrom(contact.name) || customer.first_name || "";
        let body = null;
        if (typeof smsTemplatesRouter.getTemplate === "function") {
          body = await smsTemplatesRouter.getTemplate("tech_arrived", {
            first_name: firstName,
            tech_name: customerTechName,
            service_type: serviceType,
          }, { workflow: "tech_arrived", entity_type: "customer", entity_id: customerId });
        }
        if (!body) {
          logger.warn(
            `[twilio] tech_arrived template missing/disabled — skipping arrival SMS for customer ${customerId}`,
          );
          continue;
        }
        results.push(
          await sendCustomerMessage({
            to: contact.phone,
            body,
            channel: "sms",
            audience: "customer",
            purpose: "tech_arrived",
            customerId,
            ...(scheduledServiceId ? { appointmentId: scheduledServiceId } : {}),
            identityTrustLevel:
              isServiceContactRole(contact.role)
                ? "service_contact_authorized"
                : "phone_matches_customer",
            metadata: {
              original_message_type: "tech_arrived",
              appointment_progress_event: "tech_arrived",
              useCustomerChannel: true,
              ...(scheduledServiceId ? { notificationEventKey: `scheduled-service:${arrivalOccurrenceKey({ scheduledServiceId, scheduledDate, scheduledWindowStart, arrivedAt, customerId })}:arrived` } : {}),
              templateKey: "tech_arrived",
            },
          }),
        );
      }
      return results.some((r) => r?.sent);
    };

    return deliverArrival(channel, {
      customerId,
      scheduledServiceId,
      scheduledDate,
      scheduledWindowStart,
      arrivedAt,
      techName: customerTechName,
      emailAllowed,
      // The SMS leg exists when texting is enabled and there is someone to
      // text. For email/both this decides whether an SMS miss is retryable
      // ("the leg existed and transiently failed") or deterministic.
      // callback_number_needed hold: no real SMS leg — 'both' would
      // otherwise text the disclaimed ANI directly (it doesn't gate on
      // heldAllSms the way the 'sms'/'email' branches do).
      smsLegAvailable: (smsAllowed || channel === "push") && contacts.length > 0 && !callbackNumberHoldActive,
      // The opt-in hold emptied a NON-empty list: no SMS leg right now, but
      // the hold is TRANSIENT (the recipient may still reply YES) — an
      // email success here stays a RETRYABLE miss so a later same-job
      // signal can still text the newly confirmed recipient (#2956 r10/r11).
      // Deliberately NOT folding callbackNumberHoldActive in here (codex
      // round-2 P2): that hold's "transient" is a different shape (cleared
      // by a durable call_sms_cleared_at stamp, not a reply), and an
      // accepted email under it IS the notice, not a retry candidate — see
      // callbackNumberHoldActive on ctx and ARRIVAL_DELIVERY.sms below.
      heldAllSms: smsAllowed && !optedInContacts.length && unfilteredContacts.length > 0,
      callbackNumberHoldActive,
      // Round 7 P2: the App leg a callback-number hold must NOT suppress.
      appLegUnderHold: callbackNumberHoldActive && channel === "push" && !!arrivalHolderDigits
        && contacts.some((c) => arrivalDigits(c.phone) === arrivalHolderDigits),
      attemptSmsLegs,
      results,
    });
  },

  /**
   * Send service completion summary
   * Called after tech completes service and submits notes
   */
  async sendServiceCompletedSummary(customerId, serviceRecordId) {
    const customer = await db("customers").where({ id: customerId }).first();
    const prefs = await db("notification_prefs")
      .where({ customer_id: customerId })
      .first();
    if (!customer || !prefs?.service_completed) return;
    const channelRow = await require('./appointment-reminders').resolveChannelPrefsRow(customerId, prefs, customer);
    const channel = require('./appointment-reminders').apptChannel(channelRow?.service_complete_channel);
    if (!prefs?.sms_enabled && channel !== 'push') return;

    const service = await db("service_records")
      .where({ id: serviceRecordId })
      .leftJoin(
        "technicians",
        "service_records.technician_id",
        "technicians.id",
      )
      .select("service_records.*", "technicians.name as tech_name")
      .first();

    const products = await db("service_products")
      .where({ service_record_id: serviceRecordId })
      .select("product_name");

    const productList = products.map((p) => p.product_name).join(", ");

    const body =
      typeof smsTemplatesRouter.getTemplate === "function"
        ? await smsTemplatesRouter.getTemplate("service_complete", {
            first_name: customer.first_name || "",
            // The seeded body also needs {portal_url} — passing only
            // first_name left it unresolved, and the renderer suppresses on
            // unresolved placeholders, so this path never sent (it logged
            // "template missing/disabled" for an active template). No live
            // caller today, but keep the method correct.
            service_type: service?.service_type || "service",
            portal_url: publicPortalUrl(),
            // {reservice_line} rides the completion family (EXPAND half —
            // reservice-link.js). '' unless both re-service gates are on and
            // the plan grants a lane; unsupplied would suppress the send once
            // the token lands in the body.
            reservice_line: await require("./reservice-link").reserviceLineForCustomer(customerId),
            // {past_due_line} defense (same suppression rationale as above):
            // this un-billed summary path supplies '' — the line rides only
            // the with-invoice completion texts, but an owner-customized
            // body carrying the token must render blank, not silence the
            // send.
            past_due_line: "",
          }, { workflow: "service_complete", entity_type: "service_record", entity_id: serviceRecordId })
        : null;
    if (!body) {
      logger.warn(
        `[twilio] service_complete template missing/disabled — skipping summary for customer ${customerId}`,
      );
      return;
    }

    return sendCustomerPolicySms({
      to: customer.phone,
      body,
      purpose: "service_completion",
      customerId,
      identityTrustLevel: "service_contact_authorized",
      messageType: "service_complete",
      metadata: { serviceRecordId, templateKey: "service_complete" },
    });
  },

  dispatchAdminOnSiteEnRoute,
  dispatchVisitPeopleEnRoute,
  dispatchGroupedSiblingEnRoute,
  _seedGroupEnRouteCovered: seedGroupEnRouteCovered,

  // sendBillingReminder removed 2026-07-06 — the WaveGuard monthly
  // pre-charge text is retired (autopay pre-charge notice covers it).

  // sendSeasonalAlert removed 2026-07-06 — the seasonal_alert template and
  // its tip-blast flow are retired (seasonal_reactivation is separate).
};

// Helper
function formatTime(timeStr) {
  if (!timeStr) return "";
  const [h, m] = timeStr.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const hr = h % 12 || 12;
  return `${hr}:${String(m).padStart(2, "0")} ${ampm}`;
}

module.exports = TwilioService;
