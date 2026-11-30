'use strict';

/**
 * Customer Portal bounce status reader (read-only, $0, 0 new gates).
 *
 * Checks whether the account holder's current email has an active global or
 * service_operational bounce/invalid suppression so the Customer Portal can
 * prompt them to update their email via the existing self-serve editor.
 */
const db = require('../models/db');
const { suppressionCoversEmail } = require('../utils/email-equivalence');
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

module.exports = { bounceStatus, BOUNCE_TYPES };
