/**
 * Production share waterfall tiers and single-stop ticket cap (Technician Terms v3, Nov 27 locked Waterfall plan).
 *
 * Adds six nullable columns to production_share_settings:
 *   tier1_cap_cents              per-shift (or weekly) upper cap of Tier 1 in cents (e.g. 125000 = $1,250.00/day)
 *   tier2_rate_bps               Tier 2 share rate in basis points (e.g. 1500 = 15%)
 *   tier2_cap_cents              per-shift (or weekly) upper cap of Tier 2 in cents (e.g. 162500 = $1,625.00/day)
 *   tier3_rate_bps               Tier 3 share rate in basis points above Tier 2 cap (e.g. 1000 = 10%)
 *   single_stop_cap_cents        per-stop ticket cap entering the weekly tiered pool (e.g. 45000 = $450.00)
 *   single_stop_excess_rate_bps  flat route share rate on single-stop excess over the cap (e.g. 1000 = 10%)
 *
 * Backward compatible: existing rows keep NULLs in all six columns and behave identically to flat-rate calculation.
 */
exports.up = async function up(knex) {
  await knex.raw(`ALTER TABLE production_share_settings
    ADD COLUMN IF NOT EXISTS tier1_cap_cents bigint NULL,
    ADD COLUMN IF NOT EXISTS tier2_rate_bps integer NULL,
    ADD COLUMN IF NOT EXISTS tier2_cap_cents bigint NULL,
    ADD COLUMN IF NOT EXISTS tier3_rate_bps integer NULL,
    ADD COLUMN IF NOT EXISTS single_stop_cap_cents bigint NULL,
    ADD COLUMN IF NOT EXISTS single_stop_excess_rate_bps integer NULL`);

  await knex.raw(`ALTER TABLE production_share_settings
    ADD CONSTRAINT production_share_settings_tier1_pair_check
      CHECK ((tier1_cap_cents IS NULL) = (tier2_rate_bps IS NULL)),
    ADD CONSTRAINT production_share_settings_tier2_pair_check
      CHECK ((tier2_cap_cents IS NULL) = (tier3_rate_bps IS NULL)),
    ADD CONSTRAINT production_share_settings_tier2_requires_tier1_check
      CHECK (tier2_cap_cents IS NULL OR tier1_cap_cents IS NOT NULL),
    ADD CONSTRAINT production_share_settings_tier1_cap_check
      CHECK (tier1_cap_cents IS NULL OR tier1_cap_cents >= bar_cents),
    ADD CONSTRAINT production_share_settings_tier2_rate_check
      CHECK (tier2_rate_bps IS NULL OR (tier2_rate_bps >= 0 AND tier2_rate_bps <= 10000)),
    ADD CONSTRAINT production_share_settings_tier2_cap_check
      CHECK (tier2_cap_cents IS NULL OR tier2_cap_cents >= tier1_cap_cents),
    ADD CONSTRAINT production_share_settings_tier3_rate_check
      CHECK (tier3_rate_bps IS NULL OR (tier3_rate_bps >= 0 AND tier3_rate_bps <= 10000)),
    ADD CONSTRAINT production_share_settings_single_stop_pair_check
      CHECK ((single_stop_cap_cents IS NULL) = (single_stop_excess_rate_bps IS NULL)),
    ADD CONSTRAINT production_share_settings_single_stop_cap_check
      CHECK (single_stop_cap_cents IS NULL OR single_stop_cap_cents >= 0),
    ADD CONSTRAINT production_share_settings_single_stop_excess_rate_check
      CHECK (single_stop_excess_rate_bps IS NULL OR (single_stop_excess_rate_bps >= 0 AND single_stop_excess_rate_bps <= 10000))`);

  // Supports O(log N) lookup of a completed service's latest completion packet for physical-stop ticket capping.
  if (await knex.schema.hasTable('visit_completion_packet_items')) {
    await knex.raw(`CREATE INDEX IF NOT EXISTS idx_visit_packet_items_scheduled_service_created
      ON visit_completion_packet_items (scheduled_service_id, created_at DESC)`);
  }
};

exports.down = async function down(knex) {
  await knex.raw('LOCK TABLE production_share_settings IN ACCESS EXCLUSIVE MODE');
  const used = await knex('production_share_settings')
    .whereNotNull('tier1_cap_cents')
    .orWhereNotNull('tier2_rate_bps')
    .orWhereNotNull('tier2_cap_cents')
    .orWhereNotNull('tier3_rate_bps')
    .orWhereNotNull('single_stop_cap_cents')
    .orWhereNotNull('single_stop_excess_rate_bps')
    .first('id');
  if (used) {
    throw new Error('production_share_settings holds waterfall pay settings. Roll forward; do not drop columns.');
  }
  await knex.raw('DROP INDEX IF EXISTS idx_visit_packet_items_scheduled_service_created');
  await knex.raw(`ALTER TABLE production_share_settings
    DROP CONSTRAINT IF EXISTS production_share_settings_single_stop_excess_rate_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_single_stop_cap_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_single_stop_pair_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier3_rate_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier2_cap_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier2_rate_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier1_cap_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier2_requires_tier1_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier2_pair_check,
    DROP CONSTRAINT IF EXISTS production_share_settings_tier1_pair_check,
    DROP COLUMN IF EXISTS single_stop_excess_rate_bps,
    DROP COLUMN IF EXISTS single_stop_cap_cents,
    DROP COLUMN IF EXISTS tier3_rate_bps,
    DROP COLUMN IF EXISTS tier2_cap_cents,
    DROP COLUMN IF EXISTS tier2_rate_bps,
    DROP COLUMN IF EXISTS tier1_cap_cents`);
};
