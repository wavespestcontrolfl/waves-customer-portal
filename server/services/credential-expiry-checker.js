/**
 * Daily scan for business_credentials rows with expiration_date ≤ 60 days out.
 * Fires a `credential_expiring_soon` notification per credential, deduped so
 * the same credential doesn't ring every morning.
 *
 * Dedupe strategy: query the `notifications` table for this alert's own row for
 * the credential from the last 7 days. If present, skip.
 * This gives Virginia one weekly reminder per credential rather than daily
 * nagging, until she marks it read or renews it.
 *
 * Runs from scheduler.js at the same 6am ET slot as the other compliance
 * crons. Fail-open — a bad DB query never crashes the whole cron stack.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etCalendarDayOf, etCalendarDaysUntil, etDateString } = require('../utils/datetime-et');
const { addDateOnlyDays } = require('../utils/date-only');

const WARN_DAYS = 60;
const DEDUPE_DAYS = 7;

async function alreadyNotified(credentialId) {
  try {
    const cutoff = new Date(Date.now() - DEDUPE_DAYS * 86400000);
    const row = await db('notifications')
      .where('recipient_type', 'admin')
      .where('category', 'credential')
      .where('created_at', '>=', cutoff)
      // credential_id: a marker row this check wrote before 2026-12-24.
      .whereRaw("COALESCE(metadata->'payload'->>'credentialId', metadata->>'credential_id') = ?", [String(credentialId)])
      .first();
    return !!row;
  } catch (e) {
    logger.warn(`[credential-expiry] dedupe check failed: ${e.message}`);
    return false; // fail open — fire anyway if we can't dedupe
  }
}

async function runCredentialExpiryCheck() {
  // Eastern calendar days throughout: an expiry date is a day, not an instant.
  const cutoffDay = addDateOnlyDays(etDateString(), WARN_DAYS);
  let rows = [];
  try {
    rows = await db('business_credentials')
      .whereNull('archived_at')
      .where('status', 'active')
      .whereNotNull('expiration_date')
      .where('expiration_date', '<=', cutoffDay)
      .orderBy('expiration_date', 'asc');
  } catch (e) {
    logger.warn(`[credential-expiry] scan failed (table missing?): ${e.message}`);
    return { scanned: 0, fired: 0 };
  }

  if (rows.length === 0) {
    return { scanned: 0, fired: 0 };
  }

  const { triggerNotification } = require('./notification-triggers');

  let fired = 0;
  for (const cred of rows) {
    const skip = await alreadyNotified(cred.id);
    if (skip) continue;
    // As text: the alert builder reads a number 0 (the last valid day) as a missing count.
    const daysUntil = String(Math.max(0, etCalendarDaysUntil(cred.expiration_date)));
    try {
      await triggerNotification('credential_expiring_soon', {
        credentialId: cred.id,
        displayName: cred.display_name,
        credentialNumber: cred.credential_number,
        issuingAuthority: cred.issuing_authority,
        expirationDate: etCalendarDayOf(cred.expiration_date),
        daysUntil,
      });
      fired++;
    } catch (e) {
      logger.warn(`[credential-expiry] trigger failed for ${cred.id}: ${e.message}`);
    }
  }

  logger.info(`[credential-expiry] scanned=${rows.length} fired=${fired}`);
  return { scanned: rows.length, fired };
}

module.exports = { runCredentialExpiryCheck };
