'use strict';

/**
 * The self-clearing bells for the dispatch alerts that rang nowhere: a customer's concern, a product over its limit, a
 * setup fee to bill ... (owner 2026-12-23: "I don't even know why we need alerts"; the board's list of them goes).
 * Entries for attention-bell-kinds.js, in its format: one bell per open alert. Schedule > Follow-ups lists every one of
 * them under "To check".
 *
 * Done settles both, from either side: settleAlertOfDoneBell and closeBellOfAlert.
 */

const db = require('../models/db');
const logger = require('./logger');
const { MAX_WHY_CHARS, cutAtWord, firstSentence } = require('./admin-alert-compose');
const { fullName, redactedWords } = require('./admin-alert-names');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');

const TO_CHECK = '/admin/dispatch?tab=schedule&view=follow-ups';
const DONE = 'It was checked, or fixed';
const possessive = (who) => `${who}${/s$/i.test(who) ? "'" : "'s"}`;
const money = (value) => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// These ring already (no-show-tracking-rules.js, stale-visit-sweep.js, followup-due-alerts.js, attention-bell-checks.js),
// or only measure.
const RUNG_ELSEWHERE = [
  'tech_late', 'unassigned_overdue', 'visit_not_closed_out', 'follow_up_needed', 'visit_incomplete', 'schedule_route_quality',
];
const TRACK_STATUS = { mark_en_route: 'en route', mark_on_property: 'on site', mark_complete: 'completed', cancel: 'cancelled' };
const CLOSEOUT_REASON = {
  payer_assigned: 'The bill moved to another payer.', invoice_voided: 'The invoice was voided.', office_required: 'The payment needs a check.',
  summary_email_bounced: 'The summary email bounced.', delivery_review: 'The summary may not have arrived.',
  service_reassigned: 'The service went to another technician.', member_effects_rejected: 'One service did not save.',
};

// Per type: what the bell says of the customer, and why when the alert carries no sentence of its own.
const BILLING = {
  setup_fee_office_billing: { says: (who) => `${possessive(who)} setup fee needs billing`, why: ({ amount }) => amount && `${money(amount)} is not billed yet.` },
  collection_hold_invoice_queue_failed: { says: (who) => `${possessive(who)} held invoice will not send`, why: () => 'Send it from the invoice once the dispute hold ends.' },
  visit_closeout_review: {
    says: (who) => `${possessive(who)} closeout needs a check`,
    why: ({ detail, reason, code, payment, delivery }) => detail || [reason, code, payment, delivery].map((key) => CLOSEOUT_REASON[key]).find(Boolean),
  },
};
// Nothing to do the same day: these wait in the bell without ringing (admin-alert-levels.js LIST_KEYS).
const QUIET = {
  moa_violation: { says: (who) => `${who} needs another product next time` },
  service_photo_reconciliation_required: { says: (who) => `${possessive(who)} visit photos need a check` },
  tree_shrub_assessment_partial_photos: { says: (who) => `${possessive(who)} visit photos need a check` },
};
const RINGING = {
  customer_concern: { says: (who) => `${who} has a concern`, why: ({ note }) => note || 'They were told we will follow up.' },
  application_limit: { says: (who) => `${possessive(who)} visit went over a product limit` },
  track_transition_failed: { says: (who) => `${possessive(who)} visit status did not save`, why: ({ action }) => TRACK_STATUS[action] && `It should say ${TRACK_STATUS[action]}.` },
  tech_out_overflow: { says: (who) => `${possessive(who)} visit needs a new technician`, why: ({ bump_reason: reason }) => reason },
};
// A type with no words here rings too, by its own name.
const wordsFor = (type) => BILLING[type] || QUIET[type] || RINGING[type] || { says: (who) => `${who}, ${type.replace(/_/g, ' ')}` };

// The one invoice it names, the customer for a fee that has none yet, else the visit.
function linkOf({ type, job_id: visitId, day, customer_id: customerId }, { invoiceId, invoiceIds = [] }) {
  const invoices = [...new Set([invoiceId, ...invoiceIds].filter(Boolean))];
  if (invoices.length === 1) return `/admin/invoices?invoice=${invoices[0]}`;
  if (type === 'setup_fee_office_billing' && customerId) return `/admin/customers?customerId=${customerId}`;
  return visitId ? `/admin/dispatch?tab=schedule&date=${day}&appointment=${visitId}` : TO_CHECK;
}

function bellOf(area, row) {
  const payload = row.payload || {};
  const { says, why = ({ message, detail, note }) => message || detail || note } = wordsFor(row.type);
  return require('./attention-bell-kinds').item({
    id: row.id, area, name: fullName(row) || 'A customer', templates: [says], link: linkOf(row, payload),
    // Without a reason the bell says "Open it to see what it is about." (attention-bells.js)
    why: cutAtWord(firstSentence(redactedWords(why(payload))), MAX_WHY_CHARS),
    subject: row.job_id ? { type: 'visit', id: String(row.job_id) } : { type: 'check', id: `alert:${row.id}` },
    doneWhen: 'alert_checked', customerId: row.customer_id,
    refs: { dispatchAlertId: String(row.id), ...(row.job_id ? { scheduledServiceId: String(row.job_id) } : {}) },
  });
}

async function openAlerts(narrow) {
  const rows = await db('dispatch_alerts as a').leftJoin('scheduled_services as s', 's.id', 'a.job_id')
    .leftJoin('customers as c', db.raw('c.id::text'), db.raw("COALESCE(s.customer_id::text, a.payload->>'customerId')"))
    .whereNull('a.resolved_at').modify(narrow).orderBy('a.created_at')
    .select('a.id', 'a.type', 'a.payload', 'a.job_id', 'c.id as customer_id', 'c.first_name', 'c.last_name', db.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as day"));
  return rows.filter((row) => !INTERNAL_TEST_CUSTOMERS.includes(fullName(row).toLowerCase()));
}

const alertKind = (prefix, category, area, narrow, counted) => ({
  prefix, category, backlog: true, done: DONE,
  load: async () => (await openAlerts(narrow)).map((row) => bellOf(area, row)),
  ...(counted && { group: { area, action: (n) => `${n} ${n === 1 ? counted : `${counted}s`} to check`, link: TO_CHECK } }),
});

const DISPATCH_ALERT_KINDS = [
  alertKind('visit-alert:', 'schedule', 'Schedule', (query) => query
    .whereNotIn('a.type', [...RUNG_ELSEWHERE, ...Object.keys(BILLING), ...Object.keys(QUIET)]), 'visit'),
  alertKind('billing-alert:', 'billing', 'Billing', (query) => query.whereIn('a.type', Object.keys(BILLING)), 'bill'),
  alertKind('visit-check:', 'schedule', 'Schedule', (query) => query.whereIn('a.type', Object.keys(QUIET))),
];
const PREFIXES = DISPATCH_ALERT_KINDS.map(({ prefix }) => prefix);

/** A person settled the alert: its bell closes now, not on the next five-minute pass. A failed close waits for that pass. */
async function closeBellOfAlert(conn, alertId) {
  try {
    const keys = PREFIXES.map((prefix) => `${prefix}${alertId}`);
    // Its own savepoint, so a failure here never undoes the caller's work.
    await conn.transaction((trx) => require('./admin-alert-episodes').closeAdminAlertKeys(trx, keys, 'settled', { resolution: DONE }));
  } catch (err) {
    logger.warn(`[dispatch-alert-bells] the bell of alert ${alertId} waits for the next pass: ${err.code || err.name}`);
  }
}

/** Done on the bell settles its alert, so "To check" stops asking. */
async function settleAlertOfDoneBell(conn, notificationId, { resolvedBy }) {
  const row = await conn('notifications').where({ id: notificationId, recipient_type: 'admin' })
    .first(conn.raw("metadata->>'dedupeKey' AS key"));
  const prefix = PREFIXES.find((start) => row?.key?.startsWith(start));
  if (!prefix) return null;
  return require('./dispatch-alerts').resolveAlertAsDispatcher({ id: row.key.slice(prefix.length), resolvedBy });
}

module.exports = { DISPATCH_ALERT_KINDS, closeBellOfAlert, settleAlertOfDoneBell };
