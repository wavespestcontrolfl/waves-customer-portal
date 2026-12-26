/**
 * How loud an admin alert is (owner 2026-12-24, the alert audit's picks). An alert this file does not name keeps the
 * bell policy's answer (notification-bell-policy.js).
 *
 *   off   nothing is written. The number lives on a page (Dashboard, Email, Leads) or repeats another alert.
 *   list  written already read: it waits in the bell with no dot, no count, no sound and no banner.
 *
 * NotificationService.notifyAdmin asks for every admin alert, and triggerNotification asks before a push. An alert on
 * LIST_TRIGGERS rings again for whoever picks Ring for it (alert-choices.js); the keys below have no switch.
 */

// Matched on the start of the alert's dedupe key.
const OFF_KEYS = Object.freeze([
  'forgotten-money-daily:', // money totals: on the Dashboard
  'quiet-overdue-invoices',
  'unsent-draft-quotes-eod',
  'untouched-leads-morning', // repeats the new-lead alert
  'email-digest:', // the Email page
  'monday-review:',
  'bad-call-count-weekly',
  'preferred-time-auto-close:', // a time request that closed because the customer booked
]);
const LIST_KEYS = Object.freeze([
  'closeout-sweeper', // visits not closed out
  'stale_visit_sweep:', // past visits still open
  'visit-check:', // photos to check, a product to rotate next time
  'truck-kit:',
  'tech-restock-ask:',
  'tech-billing:', // a technician took a payment or gave a refund
  'tech-price:', // a technician changed a price
  'tech-extras:',
  'ads-portfolio:spend-80:',
  'ads-portfolio:spend-sync-stale:',
]);
// Alerts with their own switch on the settings page that start on the list.
const LIST_TRIGGERS = new Set([
  'new_job_application', 'job_interview_booked', 'job_applicant_reply',
  'completion_sms_failed', 'service_report_delivery_failed', 'service_report_pdf_failed', 'service_report_token_mint_failed',
  'credential_expiring_soon', 'newsletter_autopilot_draft', 'newsletter_proof_blocked',
  'customer_landline_from_call', 'review_praise_card',
]);
// A technician's own alerts (alert-sounds.js TECH_ALERT_SOUNDS) that start on the list: a card on Today, no banner.
const TECH_LIST_KINDS = new Set(['tech_visit_later', 'tech_weather', 'tech_photos', 'tech_truck_clock', 'tech_recap']);

const startsWithAny = (key, prefixes) => prefixes.some((prefix) => key.startsWith(prefix));

function alertLevel({ dedupeKey, metadata, bell } = {}) {
  const { dedupeKey: storedKey, triggerKey, level, doneWhen } = metadata || {};
  const key = String(dedupeKey || storedKey || '');
  if (startsWithAny(key, OFF_KEYS)) return 'off';
  if (startsWithAny(key, LIST_KEYS)) return 'list';
  if (LIST_TRIGGERS.has(triggerKey)) return level === 'ring' ? null : 'list';
  // Nothing left to do (contact details changed for us). One the policy keeps silent carries no bell tag and stays silent.
  // An accepted estimate rings with or without a next step (owner 2026-12-24).
  return bell === true && doneWhen === 'already_done' && triggerKey !== 'estimate_accepted' ? 'list' : null;
}

module.exports = { alertLevel, OFF_KEYS, LIST_KEYS, LIST_TRIGGERS, TECH_LIST_KINDS };
