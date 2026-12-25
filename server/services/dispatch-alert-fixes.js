'use strict';

/**
 * Dispatch alerts whose problem is gone resolve themselves, so nobody taps Done on finished work (owner 2026-12-24: "They
 * have to have a way to trigger that they're done"). Runs just before attention-bells.js, which then closes their bells.
 *
 * Only a fact on the record counts. A setup fee to bill is not here: an invoice does not say which fee it covers, and a
 * wrong guess would lose the fee, so it waits for a person. The other kinds close where their own fix is made, or are a
 * person's to judge (a customer's concern, a product over its limit).
 *
 * Kill switch ATTENTION_BELLS=off (feature-gates.js attentionBellsLive).
 */

const db = require('../models/db');
const logger = require('./logger');
const { attentionBellsLive } = require('../config/feature-gates');

const openAlerts = (type) => db('dispatch_alerts as a').where('a.type', type).whereNull('a.resolved_at');

// The visit's status got to what was asked of it, or further, or the visit was cancelled. A visit moved to a later day can still carry
// the status of its earlier attempt: that is what could not be cleared, not proof that it saved.
const REACHED = {
  mark_en_route: ['en_route', 'on_property', 'complete'], mark_on_property: ['on_property', 'complete'], mark_complete: ['complete'],
};
async function savedStatuses() {
  const { isStaleLiveAttempt } = require('./track-transitions');
  const rows = await openAlerts('track_transition_failed').join('scheduled_services as s', 's.id', 'a.job_id')
    .select('s.status', 's.track_state', 's.scheduled_date', 's.en_route_at', 's.arrived_at', 's.actual_start_time', 's.check_in_time',
      'a.id', db.raw("a.payload->>'action' AS action"));
  return rows.filter((row) => row.track_state === 'cancelled' || (REACHED[row.action]?.includes(row.track_state) && !isStaleLiveAttempt(row)));
}

// The held invoice was sent, paid, voided or archived, or it is queued where the sender takes it (invoice.js processScheduledSends):
// one parked with no send time, out of tries or waiting for a review is `scheduled` too, and nothing sends it.
const QUEUED = `i.status = 'scheduled' AND i.scheduled_send_at IS NOT NULL AND COALESCE(i.scheduled_send_attempts, 0) < 5
  AND COALESCE(i.scheduled_send_error, '') NOT LIKE 'chemical_addon_review:%'`;
const queuedInvoices = () => openAlerts('collection_hold_invoice_queue_failed')
  .join('invoices as i', db.raw('i.id::text'), db.raw("a.payload->>'invoiceId'"))
  .where((query) => query.whereNotIn('i.status', ['draft', 'sending', 'scheduled']).orWhereNotNull('i.archived_at').orWhereRaw(QUEUED))
  .select('a.id');

// A kind that fails waits for the next pass, and the other still runs.
async function resolveAll(fixed) {
  try {
    const rows = await fixed();
    // `auto`: nobody judged it, so the same problem may raise a new alert.
    for (const { id } of rows) await require('./dispatch-alerts').resolveAlert({ id, auto: true });
    return rows.length;
  } catch (err) {
    logger.warn(`[dispatch-alert-fixes] ${fixed.name} failed: ${err.code || err.name}`);
    return 0;
  }
}

/** One pass. Never throws. Returns how many it resolved. */
async function closeFixedAlerts() {
  if (!attentionBellsLive()) return 0;
  const closed = await resolveAll(savedStatuses) + await resolveAll(queuedInvoices);
  if (closed) logger.info(`[dispatch-alert-fixes] resolved ${closed}`);
  return closed;
}

module.exports = { closeFixedAlerts };
