'use strict';

/**
 * Customer Portal bounce status reader (read-only, $0, 0 new gates).
 *
 * Checks whether the account holder's current email has an active global or
 * service_operational bounce/invalid suppression so the Customer Portal can
 * prompt them to update their email via the existing self-serve editor.
 */
const db = require('../models/db');
const logger = require('./logger');
const { suppressionCoversEmail } = require('../utils/email-equivalence');
const { GOOGLE_MAILBOX_SQL } = require('../utils/customer-comms-lock');
const { maskEmail } = require('./email-resubscribe');

const BOUNCE_TYPES = ['bounce', 'invalid'];
const SERVICE_GROUP_KEY = 'service_operational';

async function bounceStatus(email, { dbh = db } = {}) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized || !normalized.includes('@')) return null;
  const row = await dbh('email_suppressions')
    .where(suppressionCoversEmail(normalized))
    .where({ status: 'active' })
    .whereRaw(`LOWER(suppression_type) IN (${BOUNCE_TYPES.map(() => '?').join(', ')})`, BOUNCE_TYPES)
    .where(function groupScope() {
      this.whereRaw("LOWER(suppression_type) = 'bounce'")
        .orWhereNull('group_key')
        .orWhere('group_key', SERVICE_GROUP_KEY);
    })
    .first('id');
  if (!row) return null;
  return { bounced: true, maskedEmail: maskEmail(normalized) };
}

// Visits nobody can ask at any more: no note on them.
const CLOSED_VISIT_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled']);

/**
 * Staff schedule feeds: stamp `email_bounced = true` on each open visit row
 * whose customer's primary email (customers.email) has an active hard bounce.
 * Unsubscribes and spam complaints are a choice, not a bad address, so only
 * suppression_type 'bounce' counts. The email is compared as it is NOW, so the
 * note goes away once the address is changed. One query for the whole feed;
 * a failure leaves the rows unstamped and never fails the schedule.
 */
async function markBouncedEmails(rows, { dbh = db } = {}) {
  const open = (rows || []).filter((row) => row.customer_id && !CLOSED_VISIT_STATUSES.has(row.status));
  if (!open.length) return rows;
  try {
    const bounced = await dbh('customers as c')
      .whereIn('c.id', [...new Set(open.map((row) => row.customer_id))])
      .whereExists(function activeBounce() {
        this.select(dbh.raw('1')).from('email_suppressions as s')
          .where('s.status', 'active')
          .whereRaw("LOWER(s.suppression_type) = 'bounce'")
          .whereRaw(`${GOOGLE_MAILBOX_SQL.key('s.email')} = ${GOOGLE_MAILBOX_SQL.key('c.email')}`);
      })
      .pluck('c.id');
    const ids = new Set(bounced);
    for (const row of open) if (ids.has(row.customer_id)) row.email_bounced = true;
  } catch (err) {
    logger.warn(`[email-bounce-notice] visit card bounce lookup failed: ${err.code || err.name}`);
  }
  return rows;
}

module.exports = { bounceStatus, markBouncedEmails, BOUNCE_TYPES };
