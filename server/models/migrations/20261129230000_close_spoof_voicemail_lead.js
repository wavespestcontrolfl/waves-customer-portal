'use strict';

/**
 * Close the Nov 29, 2026 spoofed-number callback voicemail artifacts created
 * before V1-retirement stripped the `"other"` service placeholder and before
 * spoof-callback voicemails closed as `wrong_number_closed` (owner 2026-11-29).
 *
 * Uses UUIDs only (zero PII in migration source) and is fully idempotent.
 */
const SPOOF_CALL_ID = '2289be8d-53d9-4ac9-b44f-406d2fe17f03';
const SPOOF_LEAD_ID = '933133f8-3f74-4253-85c3-a4df106fb057';
const SPOOF_NOTIF_ID = 'a138b60f-848d-4560-9808-afa99ae93a8c';
const SPOOF_TRIAGE_ID = 'efa390cb-fcee-46b9-baa9-9eac3672c001';

exports.IDS = {
  callId: SPOOF_CALL_ID,
  leadId: SPOOF_LEAD_ID,
  notifId: SPOOF_NOTIF_ID,
  triageId: SPOOF_TRIAGE_ID,
};

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('call_log')) {
    await knex.raw(
      `
      UPDATE call_log
         SET processing_status = 'spam',
             disposition = 'wrong_number_closed',
             invalid_reason = 'wrong_number',
             ai_extraction = (
               CASE
                 WHEN ai_extraction IS NULL OR trim(ai_extraction) = '' THEN '{}'::jsonb
                 ELSE ai_extraction::jsonb
               END
               || '{"is_spam":true,"is_lead":false,"call_type":"wrong_number","requested_service":null}'::jsonb
             )::text,
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"spoof_callback_voicemail":true}'::jsonb,
             updated_at = NOW()
       WHERE id = ?
         AND (
           disposition IS DISTINCT FROM 'wrong_number_closed'
           OR processing_status IS DISTINCT FROM 'spam'
           OR invalid_reason IS DISTINCT FROM 'wrong_number'
         )
      `,
      [SPOOF_CALL_ID],
    );
  }

  if (await knex.schema.hasTable('leads')) {
    await knex('leads')
      .where({ id: SPOOF_LEAD_ID, status: 'new' })
      .whereNull('deleted_at')
      .update({
        status: 'disqualified',
        disqualification_reason: 'spoofed_number_callback',
        deleted_at: knex.fn.now(),
        updated_at: knex.fn.now(),
      });
  }

  if (await knex.schema.hasTable('notifications')) {
    await knex('notifications')
      .where({ id: SPOOF_NOTIF_ID })
      .whereNull('done_at')
      .update({
        done_at: knex.fn.now(),
        done_by: 'system',
        read_at: knex.raw('COALESCE(read_at, NOW())'),
        resolution: 'spoofed_number_callback',
      });
  }

  if (await knex.schema.hasTable('triage_items')) {
    await knex('triage_items')
      .where({ id: SPOOF_TRIAGE_ID, status: 'open' })
      .update({
        status: 'dismissed',
        resolved_at: knex.fn.now(),
        resolution_note: 'Closed as spoofed-number callback voicemail (zero prior Waves contact).',
        resolution_source: 'system',
        updated_at: knex.fn.now(),
      });
  }
};

exports.down = async function down() {
  // Data-hygiene cleanup only; records remain preserved for audit.
};
