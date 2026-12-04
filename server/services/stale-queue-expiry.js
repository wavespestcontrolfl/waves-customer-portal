'use strict';

/**
 * Nightly stale review-queue expiry (owner 2026-12-04 "do stale cleanup").
 *
 * Keeps human review queues fresh without sending any customer comms or
 * touching money/neighborhood/SMS-prompt approvals:
 *   - `message_drafts`: expires `pending` drafts older than 48 hours -> `rejected`
 *     with `flags.stale_expired = true` so staff never accidentally send an old text.
 *   - `triage_items`: dismisses `open` items older than 30 days -> `dismissed`
 *     with `resolution_source = 'auto_stale_expiry'`, `resolution_rule = 'stale_30d'`.
 *
 * (Open `call_commitments` older than 30 days are already handled nightly by
 * `promise-age-out.js` at 1:44 AM ET.)
 */
const db = require('../models/db');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');

const DRAFT_STALE_HOURS = 48;
const TRIAGE_STALE_DAYS = 30;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

async function expireStaleDrafts(conn = db, { now = new Date(), hours = DRAFT_STALE_HOURS } = {}) {
  const cutoff = new Date(now.getTime() - hours * HOUR_MS);
  const stamp = JSON.stringify({
    stale_expired: true,
    stale_expired_reason: `pending_over_${hours}h`,
    stale_expired_at: now.toISOString(),
  });
  const count = await conn('message_drafts')
    .where('status', 'pending')
    .where('created_at', '<', cutoff)
    .update({
      status: 'rejected',
      flags: conn.raw("COALESCE(flags, '{}'::jsonb) || ?::jsonb", [stamp]),
    });
  return Number(count) || 0;
}

async function expireStaleTriageItems(conn = db, { now = new Date(), days = TRIAGE_STALE_DAYS } = {}) {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const count = await conn('triage_items')
    .where('status', 'open')
    .where('created_at', '<', cutoff)
    .update({
      status: 'dismissed',
      resolved_at: now,
      resolution_source: 'auto_stale_expiry',
      resolution_rule: `stale_${days}d`,
      resolution_note: `Auto-dismissed after ${days} days open`,
      updated_at: now,
    });
  return Number(count) || 0;
}

async function runStaleQueueExpiry({ conn = db, now = new Date() } = {}) {
  const expiredDrafts = await expireStaleDrafts(conn, { now });
  const expiredTriage = await expireStaleTriageItems(conn, { now });
  if (expiredDrafts > 0 || expiredTriage > 0) {
    logger.info(`[stale-queue-expiry] expired ${expiredDrafts} draft(s) and ${expiredTriage} triage item(s)`);
    await recordAuditEvent({
      actor_type: 'system',
      action: 'stale_queue_expiry.run',
      resource_type: 'system',
      metadata: {
        expired_drafts: expiredDrafts,
        expired_triage: expiredTriage,
        draft_stale_hours: DRAFT_STALE_HOURS,
        triage_stale_days: TRIAGE_STALE_DAYS,
      },
    }).catch((err) => logger.warn(`[stale-queue-expiry] audit log failed: ${err.message}`));
  }
  return { expiredDrafts, expiredTriage };
}

module.exports = {
  DRAFT_STALE_HOURS,
  TRIAGE_STALE_DAYS,
  expireStaleDrafts,
  expireStaleTriageItems,
  runStaleQueueExpiry,
};
