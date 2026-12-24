// Owner alerts that used to be texts to the owner's phone (owner-alert-sms scope, 2026-10-31).
//
// Each caller below sent TwilioService.sendSMS(ADAM_PHONE, ..., { messageType: 'internal_alert' }). Since about
// 2026-09-01 twilio.js turns that text into the internal_admin_alert trigger, and the 08-28 bell policy
// denylists the trigger: no text, no row, and the caller read success. The 7 AM credential check found an
// expired token on 2026-10-30 and nobody saw it.
//
// recordOwnerAlert composes the alert by the notification rule (composeAdminAlert, docs/admin-notifications.md)
// and writes it as an ops digest row (deliverOpsDigest, which writes through NotificationService.notifyAdmin)
// under a dedupe key, so a retry or a second process holds one row. Quiet by default (owner ruling 2026-08-28:
// only customer contact rings): audience 'fyi', so the row is Activity-only (Agents → Activity), never rings or
// counts in the bell, and the 7-day FYI expiry closes it; a needs-you kind is still listed by needs-me.
// A kind in RINGING_KINDS is written for the owner instead: it rings the bell when something new appears
// (ops-digest ring-only-on-change, judged on itemKeys). Which kinds ring is the owner's call.
//
// Sends no text and no email, to the owner or anyone else. Never throws outside tests (a rule violation
// throws under NODE_ENV=test, as raiseAdminAlert does, so a caller's own tests catch it). Logs carry the kind
// and rule names only, never the alert's text (it names customers).
const logger = require('./logger');
const { composeAdminAlert, validStructuredFields, cutAtWord, firstSentence, breaksAlertRules, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');

// kind -> the parts of the notification rule every alert of that kind shares. needs-you = a person has
// something to do (needs-me lists it, quiet or not); fyi = a report whose full text is also on its own page.
const OWNER_ALERT_KINDS = Object.freeze({
  'credential-check': Object.freeze({ area: 'System', severity: 'needs-you', doneWhen: 'credential_renewed' }),
  'inbound-text': Object.freeze({ area: 'Comms', severity: 'needs-you', doneWhen: 'text_answered' }),
  'ai-escalation': Object.freeze({ area: 'Comms', severity: 'needs-you', doneWhen: 'customer_answered' }),
  'overdue-visit': Object.freeze({ area: 'Billing', severity: 'needs-you', doneWhen: 'balance_paid' }),
  'self-booked': Object.freeze({ area: 'Schedule', severity: 'fyi', doneWhen: 'visit_reviewed' }),
  'self-rescheduled': Object.freeze({ area: 'Schedule', severity: 'fyi', doneWhen: 'visit_reviewed' }),
  // A customer's Confirm on the reschedule page failed on our side (owner 2026-12-21, "do the page fix").
  'reschedule-failed': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'visit_moved' }),
  // A customer who could not book or see times on a public booking page (owner 2026-12-21, "ok build").
  'booking-stuck': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'customer_helped' }),
  // The reschedule page (owner 2026-12-21, "ok build"): a plan customer left without moving the visit; a customer's own words.
  'reschedule-left': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'customer_contacted' }),
  'reschedule-request': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'request_answered' }),
  'ads-daily-report': Object.freeze({ area: 'Leads', severity: 'fyi', doneWhen: 'report_read' }),
  'csr-weekly-tip': Object.freeze({ area: 'Comms', severity: 'fyi', doneWhen: 'report_read' }),
  'seo-rank-drops': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  'seo-toxic-links': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  'seo-competitor-gaps': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  'seo-weekly-report': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  // The follow-up (2026-11-02): the owner-phone texts #7300 left, under other names for the same number.
  'charge-unrecorded': Object.freeze({ area: 'Billing', severity: 'needs-you', doneWhen: 'charge_reconciled' }),
  'charge-will-repeat': Object.freeze({ area: 'Billing', severity: 'needs-you', doneWhen: 'payment_row_fixed' }),
  'autopay-outcome-unknown': Object.freeze({ area: 'Billing', severity: 'needs-you', doneWhen: 'charge_verified' }),
  'autopay-exhausted': Object.freeze({ area: 'Billing', severity: 'needs-you', doneWhen: 'card_updated' }),
  'low-rating': Object.freeze({ area: 'Customers', severity: 'needs-you', doneWhen: 'customer_contacted' }),
  'rating-no-feedback': Object.freeze({ area: 'Customers', severity: 'needs-you', doneWhen: 'customer_contacted' }),
  'promotion-interest': Object.freeze({ area: 'Estimates', severity: 'needs-you', doneWhen: 'request_answered' }),
  'sms-lead': Object.freeze({ area: 'Leads', severity: 'needs-you', doneWhen: 'estimate_sent' }),
  'web-lead': Object.freeze({ area: 'Leads', severity: 'needs-you', doneWhen: 'lead_contacted' }),
  'field-lead': Object.freeze({ area: 'Leads', severity: 'needs-you', doneWhen: 'lead_contacted' }),
  // The technician estimate tool (GATE_TECH_ESTIMATES): a quiet line when a technician texts an estimate from the phone.
  'tech-estimate-sent': Object.freeze({ area: 'Estimates', severity: 'fyi', doneWhen: 'report_read' }),
  // Field Tech Hub (owner 2026-11-28): 1-tap Emergency SOS rings the office bell; field tips stay quiet FYI.
  'tech-sos': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'incident_resolved' }),
  // First stop at a new home (owner 2026-12-24): the technician says the house number is wrong.
  'wrong-house': Object.freeze({ area: 'Schedule', severity: 'needs-you', doneWhen: 'incident_resolved' }),
  'tech-field-tip': Object.freeze({ area: 'Schedule', severity: 'fyi', doneWhen: 'tip_reviewed' }),
  // Wave 1 all-services "Saw something" photo flag (owner 2026-12-08 "okdo your picks").
  'tech-saw-something': Object.freeze({ area: 'Estimates', severity: 'needs-you', doneWhen: 'lead_reviewed' }),
  'content-pr-stuck': Object.freeze({ area: 'Content', severity: 'needs-you', doneWhen: 'pr_resolved' }),
  'content-visibility': Object.freeze({ area: 'Content', severity: 'needs-you', doneWhen: 'page_fixed' }),
  'content-engine-error': Object.freeze({ area: 'Content', severity: 'needs-you', doneWhen: 'error_resolved' }),
  'content-drought': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  'content-daily-digest': Object.freeze({ area: 'Content', severity: 'fyi', doneWhen: 'report_read' }),
  'tax-weekly-report': Object.freeze({ area: 'Billing', severity: 'fyi', doneWhen: 'report_read' }),
});

// The kinds the owner chose to ring (owner 2026-11-02): the three money alerts (a charge Stripe took that our
// records miss, a retry that will charge again, an autopay result nobody knows), and the customer contacts the
// 08-28 ruling rings (a low satisfaction rating, a web lead whose own new-lead bell failed, a promotion tap),
// and a customer stuck on a public booking page, the reschedule page's failed Confirm included (owner 2026-12-21).
// Every other kind is quiet.
const RINGING_KINDS = new Set([
  'charge-unrecorded', 'charge-will-repeat', 'autopay-outcome-unknown', 'low-rating', 'web-lead', 'promotion-interest', 'tech-sos', 'tech-saw-something',
  'reschedule-failed', 'booking-stuck', 'reschedule-left', 'reschedule-request', 'wrong-house',
]);

// deliverOpsDigest falls back to email when the in-app row cannot be written. These alerts never had an
// email, so there is none to send: the fallback reports the miss and recordOwnerAlert logs it.
const noEmail = async () => ({ ok: false, error: 'owner alerts have no email path' });

// A why taken from model-written text (a report's assessment): its first sentence cut to fit, or none when
// it still breaks the rule. Only an fyi kind may go without a why.
function whyFromFreeText(text) {
  const why = cutAtWord(firstSentence(text), MAX_WHY_CHARS);
  return why && !breaksAlertRules(why) ? why : '';
}

// The composed headline, why and structured fields. A rule violation outside tests keeps the alert, cut to fit
// and stamped with the rules it broke (raiseAdminAlert's fallback); under NODE_ENV=test it throws.
function composeFor(kind, spec, { action, why = '', link, subject }) {
  const alert = { area: spec.area, action, why, severity: spec.severity, link, subject, doneWhen: spec.doneWhen, who: 'person' };
  try {
    return composeAdminAlert(alert);
  } catch (err) {
    if (!Array.isArray(err.violations) || process.env.NODE_ENV === 'test') throw err;
    logger.warn(`[owner-alerts] ${kind} broke the notification rule: ${err.violations.join(', ')}`);
    return {
      headline: cutAtWord(`${spec.area} — ${action}`, MAX_HEADLINE_CHARS),
      why: cutAtWord(firstSentence(why), MAX_WHY_CHARS),
      link: link || null,
      metadata: { ...validStructuredFields(alert), ruleViolations: err.violations },
    };
  }
}

// The deliverOpsDigest call: quiet (fyi audience, Activity only) unless the owner chose the kind to ring.
function digestFor(kind, spec, composed, { text, dedupeKey, itemKeys, metadata, supersedePrior, onRing }) {
  const keys = Array.isArray(itemKeys) && itemKeys.length ? itemKeys.map(String) : null;
  return {
    key: `owner-alert:${kind}`,
    // The ACT prefix only sets the digest's kind (the Activity feed shows it as awaiting review).
    subject: `${spec.severity === 'needs-you' ? 'ACT: ' : ''}${composed.headline}`,
    headline: composed.headline,
    summary: composed.why || null,
    text: text || composed.why || composed.headline,
    link: composed.link,
    audience: RINGING_KINDS.has(kind) ? 'owner' : 'fyi',
    dedupeKey,
    // A later emission under the same key with new content (the overdue alert's visit-day run, a rerun with a
    // different failure set) rewrites the row, so it never keeps old text. A ringing kind re-rings only on a new item.
    refreshOnDedupe: true,
    ...(keys ? { itemKeys: keys, count: keys.length } : {}),
    ...(supersedePrior ? { supersedePrior: true } : {}),
    ...(typeof onRing === 'function' ? { onRing } : {}),
    metadata: { ...(metadata || {}), ...composed.metadata, ownerAlert: kind },
    sendEmail: noEmail,
  };
}

/**
 * @param {string} kind  a key of OWNER_ALERT_KINDS (sets area, severity and done-when)
 * @param {object} fields
 * @param {string} fields.action     what to do; the headline is `<Area> — <action>`, 60 chars at most
 * @param {string} [fields.why]      one sentence, 110 chars at most (required for a needs-you kind)
 * @param {string} fields.link       admin page that opens the work
 * @param {{type: string, id: string}} fields.subject  what the alert is about (docs/admin-notifications.md)
 * @param {string} [fields.text]     the full alert (what the text used to say)
 * @param {string} fields.dedupeKey  one row per key
 * @param {string[]} [fields.itemKeys]  record ids (never names or phones): a ringing kind rings when one is new
 * @param {object} [fields.metadata]  e.g. { customerId } so an internal test account's alert is dropped
 * @param {boolean} [fields.supersedePrior]  a daily check that writes one row a day: this row closes the open
 *                                    rows earlier days wrote (ops-digest.js supersedeOlderDigests)
 * @returns {Promise<{ ok: boolean, channel?: string, id?: string|null, error?: string }>}
 */
async function recordOwnerAlert(kind, fields = {}) {
  const spec = OWNER_ALERT_KINDS[kind];
  if (!spec || !fields.dedupeKey) {
    logger.error(`[owner-alerts] refused: ${spec ? 'no dedupe key' : 'unknown kind'} (${kind})`);
    return { ok: false, error: 'invalid owner alert' };
  }
  const composed = composeFor(kind, spec, fields);
  try {
    const result = await require('./ops-digest').deliverOpsDigest(digestFor(kind, spec, composed, fields));
    if (!result?.ok || result.channel !== 'in_app') logger.warn(`[owner-alerts] ${kind}: no row written`);
    return result;
  } catch (err) {
    // The code only: a database error can quote the row it refused, and the row names a customer.
    const code = (err && (err.code || err.name)) || 'error';
    logger.error(`[owner-alerts] ${kind}: write failed (${code})`);
    return { ok: false, error: code };
  }
}

// An urgent AI assistant hand-off (assistant.js, managed-assistant.js). One row per escalation; the model's
// reason and the customer's words go in the full text, never the why.
function recordUrgentEscalation({ customer, reason, customerMessage, conversationId, escalationId }) {
  const name = customer ? ([customer.first_name, customer.last_name].filter(Boolean).join(' ') || 'A customer') : 'A customer';
  const id = String(escalationId || conversationId);
  return recordOwnerAlert('ai-escalation', {
    action: 'answer an urgent assistant hand-off',
    why: `${name} asked the assistant for a person.`,
    link: customer?.id ? `/admin/customers?customerId=${encodeURIComponent(customer.id)}` : '/admin/communications',
    subject: customer?.id ? { type: 'customer', id: String(customer.id) } : { type: 'check', id: 'ai-escalation' },
    text: `AI Escalation (urgent)\n${name}\nReason: ${reason}\nMsg: "${String(customerMessage || '').substring(0, 100)}"`,
    dedupeKey: `owner-alert:ai-escalation:${id}`,
    itemKeys: [id],
    metadata: customer?.id ? { customerId: customer.id } : {},
  });
}

module.exports = { recordOwnerAlert, recordUrgentEscalation, whyFromFreeText, OWNER_ALERT_KINDS, RINGING_KINDS };
