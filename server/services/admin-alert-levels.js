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
  'truck-kit:',
  'tech-restock-ask:',
]);
// Registry alerts that wrote nothing under the bell policy and now wait in the list.
const LIST_TRIGGERS = new Set(['new_job_application', 'completion_sms_failed', 'service_report_delivery_failed']);

const startsWithAny = (key, prefixes) => prefixes.some((prefix) => key.startsWith(prefix));

function alertLevel({ dedupeKey = '', metadata = null, bell } = {}) {
  const key = String(dedupeKey || metadata?.dedupeKey || '');
  if (startsWithAny(key, OFF_KEYS)) return 'off';
  if (startsWithAny(key, LIST_KEYS)) return 'list';
  if (LIST_TRIGGERS.has(metadata?.triggerKey)) return metadata.level === 'ring' ? null : 'list';
  // Nothing left to do (an accepted estimate that is booked and paid, contact details changed for us). One the policy
  // keeps silent carries no bell tag and stays silent.
  return bell === true && metadata?.doneWhen === 'already_done' ? 'list' : null;
}

module.exports = { alertLevel, OFF_KEYS, LIST_KEYS, LIST_TRIGGERS };
