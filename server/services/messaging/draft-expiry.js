'use strict';

/**
 * Stale Inbound AI Reply Draft Expiry (owner 2026-12-04, Option 1).
 *
 * Expires pending inbound-SMS reply `message_drafts` rows (status -> 'rejected',
 * respecting message_drafts_status_check with zero schema migrations) when:
 *   1. Staff already sent a delivered operator reply on the same customer and
 *      Waves-number thread after the draft was created, OR
 *   2. The draft is older than `maxAgeHours` (default 48h).
 *
 * Positive inbound evidence (`md.sms_log_id IS NOT NULL` + `inb.direction = 'inbound'`)
 * guarantees outbound writers (estimate clarification, Agent Ops follow-ups, campaigns)
 * are never touched even though DB `draft_trigger` defaults to 'inbound'.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { operatorReplySql, smsDeliveredSql } = require('../staff-contact');

const DEFAULT_MAX_AGE_HOURS = 48;
const FLAG_STALE_48H = 'auto_expired_stale_48h';
const FLAG_HUMAN_REPLIED = 'auto_expired_human_replied';

const MERGE_FLAGS_SQL = `
  CASE
    WHEN md.flags IS NULL THEN jsonb_build_object('auto_expired_reason', ?::text)
    WHEN jsonb_typeof(md.flags::jsonb) = 'object' THEN md.flags::jsonb || jsonb_build_object('auto_expired_reason', ?::text)
    WHEN jsonb_typeof(md.flags::jsonb) = 'array' THEN md.flags::jsonb || to_jsonb(ARRAY[?::text])
    ELSE jsonb_build_object('auto_expired_reason', ?::text)
  END
`;

async function expireStaleMessageDrafts({
  database = db,
  now = new Date(),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
} = {}) {
  const safeHours = Number.isFinite(Number(maxAgeHours)) && Number(maxAgeHours) > 0
    ? Number(maxAgeHours)
    : DEFAULT_MAX_AGE_HOURS;
  const cutoff = new Date(now.getTime() - safeHours * 60 * 60 * 1000);

  // 1. Expire inbound reply drafts superseded by a delivered staff reply on the same thread (both endpoints).
  const repliedRes = await database.raw(`
    UPDATE message_drafts md
    SET status = 'rejected', flags = ${MERGE_FLAGS_SQL}
    FROM sms_log inb
    WHERE md.status = 'pending'
      AND md.campaign_type IS NULL
      AND md.purpose IS NULL
      AND md.sms_log_id = inb.id
      AND inb.direction = 'inbound'
      AND md.customer_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM sms_log s
        WHERE s.customer_id = md.customer_id
          AND s.direction = 'outbound'
          AND s.created_at > md.created_at
          AND regexp_replace(COALESCE(s.to_phone, ''), '\\D', '', 'g') = regexp_replace(COALESCE(inb.from_phone, ''), '\\D', '', 'g')
          AND (
            inb.to_phone IS NULL
            OR regexp_replace(COALESCE(s.from_phone, ''), '\\D', '', 'g') = regexp_replace(COALESCE(inb.to_phone, ''), '\\D', '', 'g')
          )
          AND ${operatorReplySql('s')}
          AND ${smsDeliveredSql('s')}
      )
    RETURNING md.id
  `, [FLAG_HUMAN_REPLIED, FLAG_HUMAN_REPLIED, FLAG_HUMAN_REPLIED, FLAG_HUMAN_REPLIED]);

  // 2. Expire remaining inbound reply drafts older than maxAgeHours.
  const staleRes = await database.raw(`
    UPDATE message_drafts md
    SET status = 'rejected', flags = ${MERGE_FLAGS_SQL}
    FROM sms_log inb
    WHERE md.status = 'pending'
      AND md.campaign_type IS NULL
      AND md.purpose IS NULL
      AND md.sms_log_id = inb.id
      AND inb.direction = 'inbound'
      AND md.created_at <= ?
    RETURNING md.id
  `, [FLAG_STALE_48H, FLAG_STALE_48H, FLAG_STALE_48H, FLAG_STALE_48H, cutoff]);

  const expiredReplied = (repliedRes?.rows || []).length;
  const expiredStale = (staleRes?.rows || []).length;
  const total = expiredReplied + expiredStale;
  if (total > 0) {
    logger.info(`[draft-expiry] expired ${total} pending inbound drafts (${expiredReplied} human-replied, ${expiredStale} stale >${safeHours}h)`);
  }
  return { expiredReplied, expiredStale, total };
}

module.exports = { DEFAULT_MAX_AGE_HOURS, FLAG_STALE_48H, FLAG_HUMAN_REPLIED, expireStaleMessageDrafts };
