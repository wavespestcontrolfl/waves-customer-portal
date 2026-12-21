'use strict';

/**
 * Offer Letter v11 Commission Ladder (5%–15% 5-tier) & 2-Half Recurring Milestone Payout
 * (owner ruling 2026-12-20 "matt hs not heard anything about numbers, and do your picks"):
 *
 *   commission_plan_events
 *     - Widens service_category CHECK to include termite, rodent, and tree_shrub.
 *     - Widens ladder_tier CHECK to include 5th tier ('pro').
 *     - Widens locked_rate_bps CHECK to allow exact 5%–15% steps (500, 750, 1000, 1250, 1500)
 *       while preserving legacy pilot values (1300, 1600, 2000), and sets default to 500.
 *     - Adds first_year_value_cents, day_180_on, day_180_active_verified_on, and milestone_refund_cents
 *       for unified 2-half recurring milestone payouts (50% after Visit #2 paid, 50% after Day 180
 *       verified active) covering monthly memberships, per-visit recurring plans, and annual prepays.
 *   commission_sales
 *     - Sets default rate_bps to 500 (5% starter floor).
 *
 * Additive only; pushed migrations are frozen.
 */
const NEW_CATEGORIES = ['pest', 'mosquito', 'termite', 'rodent', 'lawn', 'tree_shrub', 'commercial', 'one_time'];
const OLD_CATEGORIES = ['pest', 'mosquito', 'lawn', 'commercial', 'one_time'];
const NEW_TIERS = ['starter', 'builder', 'pro', 'closer', 'top_producer'];
const OLD_TIERS = ['starter', 'builder', 'closer', 'top_producer'];
const ALLOWED_RATES_BPS = [500, 750, 1000, 1250, 1300, 1500, 1600, 2000];

const sqlList = (items) => items.map((v) => (typeof v === 'number' ? String(v) : `'${v}'`)).join(', ');

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('commission_plan_events')) {
    const hasFyv = await knex.schema.hasColumn('commission_plan_events', 'first_year_value_cents');
    const hasDay180 = await knex.schema.hasColumn('commission_plan_events', 'day_180_on');
    const hasDay180Verified = await knex.schema.hasColumn('commission_plan_events', 'day_180_active_verified_on');
    const hasRefund = await knex.schema.hasColumn('commission_plan_events', 'milestone_refund_cents');
    const hasAutoRefund = await knex.schema.hasColumn('commission_plan_events', 'milestone_auto_refund_cents');
    if (!hasFyv || !hasDay180 || !hasDay180Verified || !hasRefund || !hasAutoRefund) {
      await knex.schema.alterTable('commission_plan_events', (t) => {
        if (!hasFyv) t.bigInteger('first_year_value_cents').notNullable().defaultTo(0);
        if (!hasDay180) t.date('day_180_on').nullable();
        if (!hasDay180Verified) t.date('day_180_active_verified_on').nullable();
        if (!hasRefund) t.bigInteger('milestone_refund_cents').notNullable().defaultTo(0);
        if (!hasAutoRefund) t.bigInteger('milestone_auto_refund_cents').notNullable().defaultTo(0);
      });
    }
    await knex.raw(`ALTER TABLE commission_plan_events
      DROP CONSTRAINT IF EXISTS commission_plan_events_category_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_tier_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_rate_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_milestone_nonneg_check`);
    await knex.raw(`ALTER TABLE commission_plan_events
      ALTER COLUMN locked_rate_bps SET DEFAULT 500,
      ADD CONSTRAINT commission_plan_events_category_check CHECK (service_category IN (${sqlList(NEW_CATEGORIES)})),
      ADD CONSTRAINT commission_plan_events_tier_check CHECK (ladder_tier IN (${sqlList(NEW_TIERS)})),
      ADD CONSTRAINT commission_plan_events_rate_check CHECK (locked_rate_bps IN (${sqlList(ALLOWED_RATES_BPS)})),
      ADD CONSTRAINT commission_plan_events_milestone_nonneg_check CHECK (first_year_value_cents >= 0 AND milestone_refund_cents >= 0 AND milestone_auto_refund_cents >= 0)`);
    await knex.raw('CREATE INDEX IF NOT EXISTS commission_plan_events_tech_v2_idx ON commission_plan_events (technician_id, visit_2_paid_on)');
    await knex.raw('CREATE INDEX IF NOT EXISTS commission_plan_events_tech_d180_idx ON commission_plan_events (technician_id, day_180_on)');
  }

  if (await knex.schema.hasTable('commission_sales')) {
    await knex.raw('ALTER TABLE commission_sales ALTER COLUMN rate_bps SET DEFAULT 500');
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('commission_plan_events')) {
    const blocked = await knex('commission_plan_events')
      .whereIn('service_category', ['termite', 'rodent', 'tree_shrub'])
      .orWhere('ladder_tier', 'pro')
      .orWhereIn('locked_rate_bps', [500, 750, 1250, 1500])
      .orWhere('first_year_value_cents', '>', 0)
      .orWhere('milestone_refund_cents', '>', 0)
      .orWhere('milestone_auto_refund_cents', '>', 0)
      .orWhereNotNull('day_180_on')
      .orWhereNotNull('day_180_active_verified_on')
      .first('id');
    if (blocked) {
      throw new Error('commission_plan_events holds Offer v11 ladder/milestone records. Preserve the schema and roll forward.');
    }
    await knex.raw('DROP INDEX IF EXISTS commission_plan_events_tech_v2_idx');
    await knex.raw('DROP INDEX IF EXISTS commission_plan_events_tech_d180_idx');
    await knex.raw(`ALTER TABLE commission_plan_events
      DROP CONSTRAINT IF EXISTS commission_plan_events_category_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_tier_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_rate_check,
      DROP CONSTRAINT IF EXISTS commission_plan_events_milestone_nonneg_check`);
    await knex.raw(`ALTER TABLE commission_plan_events
      ALTER COLUMN locked_rate_bps SET DEFAULT 1000,
      ADD CONSTRAINT commission_plan_events_category_check CHECK (service_category IN (${sqlList(OLD_CATEGORIES)})),
      ADD CONSTRAINT commission_plan_events_tier_check CHECK (ladder_tier IN (${sqlList(OLD_TIERS)})),
      ADD CONSTRAINT commission_plan_events_rate_check CHECK (locked_rate_bps BETWEEN 1000 AND 2000)`);
    await knex.schema.alterTable('commission_plan_events', (t) => {
      t.dropColumn('first_year_value_cents');
      t.dropColumn('day_180_on');
      t.dropColumn('day_180_active_verified_on');
      t.dropColumn('milestone_refund_cents');
      t.dropColumn('milestone_auto_refund_cents');
    });
  }

  if (await knex.schema.hasTable('commission_sales')) {
    await knex.raw('ALTER TABLE commission_sales ALTER COLUMN rate_bps SET DEFAULT 1000');
  }
};
