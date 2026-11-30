'use strict';

/**
 * Visit hold Part B — day-7 check-in drafts (GATE_VISIT_HOLD, owner 2026-11-27).
 *
 * 1) message_drafts insert guard — prod's BEFORE INSERT trigger
 *    (block_message_drafts_when_disabled) raises 'legacy_ai_drafts_disabled'
 *    unless the row matches an allowlisted shape. Day-7 on-hold check-ins
 *    park as status='pending', intent='visit_hold_checkin' for owner review
 *    in /admin/agents?tab=drafts (NEVER auto-sent). Splice 'visit_hold_checkin'
 *    into the existing ARRAY[...'click_followup'...]::text[] allowlist via
 *    pg_get_functiondef without clobbering any other clause.
 *
 * 2) One check-in draft per held visit — partial unique index on
 *    (source_ref) WHERE intent = 'visit_hold_checkin' AND source_ref IS NOT NULL
 *    across all statuses, so sending or rejecting day 7's draft never lets
 *    day 8 create a second one.
 */

const ARRAY_WITH_CLICK_FOLLOWUP_RE = /(ARRAY\[[^\]]*'click_followup'[^\]]*)\]::text\[\]/i;
const VISIT_HOLD_CHECKIN_ENTRY_RE = /,\s*'visit_hold_checkin'/i;

async function readLiveDefinition(knex) {
  const result = await knex.raw(`
    SELECT pg_get_functiondef(oid) AS def
    FROM pg_proc
    WHERE proname = 'block_message_drafts_when_disabled'
      AND pronamespace = 'public'::regnamespace
  `);
  const rows = result && result.rows ? result.rows : [];
  return rows.length ? rows[0].def : null;
}

exports.up = async function up(knex) {
  const current = await readLiveDefinition(knex);
  if (current && !current.includes("'visit_hold_checkin'")) {
    if (!ARRAY_WITH_CLICK_FOLLOWUP_RE.test(current)) {
      throw new Error(
        'block_message_drafts_when_disabled has no recognizable intent allowlist '
        + "(ARRAY[...'click_followup'...]::text[]) to extend; resolve manually",
      );
    }
    await knex.raw(current.replace(ARRAY_WITH_CLICK_FOLLOWUP_RE, "$1, 'visit_hold_checkin']::text[]"));
  }

  await knex.raw(`
    CREATE UNIQUE INDEX IF NOT EXISTS message_drafts_visit_hold_checkin_uniq
      ON message_drafts (source_ref)
      WHERE intent = 'visit_hold_checkin'
        AND source_ref IS NOT NULL
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS message_drafts_visit_hold_checkin_uniq');
  const current = await readLiveDefinition(knex);
  if (current && VISIT_HOLD_CHECKIN_ENTRY_RE.test(current)) {
    await knex.raw(current.replace(VISIT_HOLD_CHECKIN_ENTRY_RE, ''));
  }
};

exports._private = { ARRAY_WITH_CLICK_FOLLOWUP_RE, VISIT_HOLD_CHECKIN_ENTRY_RE };
