'use strict';

/**
 * Nightly stale AI text draft expiry (owner 2026-12-04 "do stale cleanup").
 *
 * Expires `pending` `message_drafts` older than 48 hours -> `rejected` so
 * staff never accidentally send an outdated AI reply. Respects `flags.refreshed_at`
 * set by `mergePendingClarify` so freshly merged clarification drafts are never
 * expired early, and preserves both JSONB array and object `flags` formats.
 *
 * (Open `triage_items` age-out is owned by `triage-auto-resolve.js` `quiet_aged`,
 * and open `call_commitments` 30d age-out is owned by `promise-age-out.js`.)
 */
const db = require('../models/db');
const logger = require('./logger');
const { recordAuditEvent } = require('./audit-log');

const DRAFT_STALE_HOURS = 48;
const HOUR_MS = 60 * 60 * 1000;

async function expireStaleDrafts(conn = db, { now = new Date(), hours = DRAFT_STALE_HOURS } = {}) {
  const cutoff = new Date(now.getTime() - hours * HOUR_MS);
  const tag = `stale_expired_${hours}h`;
  const objStamp = JSON.stringify({
    stale_expired: true,
    stale_expired_reason: `pending_over_${hours}h`,
    stale_expired_at: now.toISOString(),
  });
  const arrStamp = JSON.stringify([tag]);
  const count = await conn('message_drafts')
    .where('status', 'pending')
    .whereRaw(
      "COALESCE(CASE WHEN jsonb_typeof(flags) = 'object' AND NULLIF(flags->>'refreshed_at', '') IS NOT NULL THEN (flags->>'refreshed_at')::timestamptz ELSE NULL END, created_at) < ?",
      [cutoff],
    )
    .update({
      status: 'rejected',
      flags: conn.raw(
        "CASE WHEN jsonb_typeof(flags) = 'array' THEN flags || ?::jsonb ELSE COALESCE(flags, '{}'::jsonb) || ?::jsonb END",
        [arrStamp, objStamp],
      ),
    });
  return Number(count) || 0;
}

async function runStaleQueueExpiry({ conn = db, now = new Date() } = {}) {
  const expiredDrafts = await expireStaleDrafts(conn, { now });
  if (expiredDrafts > 0) {
    logger.info(`[stale-queue-expiry] expired ${expiredDrafts} stale pending draft(s)`);
    await recordAuditEvent({
      actor_type: 'system',
      action: 'stale_queue_expiry.run',
      resource_type: 'system',
      metadata: {
        expired_drafts: expiredDrafts,
        draft_stale_hours: DRAFT_STALE_HOURS,
      },
    }).catch((err) => logger.warn(`[stale-queue-expiry] audit log failed: ${err.message}`));
  }
  return { expiredDrafts };
}

module.exports = {
  DRAFT_STALE_HOURS,
  expireStaleDrafts,
  runStaleQueueExpiry,
};
