'use strict';

/**
 * PR 2 — Dynamic Sales Commission Ladder & 4-Layer Cancellation Ledger (owner ruling 2026-12-18 "ok do your picks"):
 * Dark behind GATE_DYNAMIC_SALES_LADDER; pilot through April 30, 2027.
 *
 *   commission_plan_events   Tracks each tech-sold plan's margin category, Visit #1 / Visit #2 milestones,
 *                            early-cancel Visit #2 guard (with move / home-sale / death exemptions),
 *                            annual prepay 50/50 release state, and locked ladder rate_bps for shadow and
 *                            live payroll parity.
 *   route_cancel_audit_log   Logs existing route cancels ("cancars") with cancel reason + last servicing
 *                            technician during the April 30 pilot with a hard DB CHECK (pay_impact_cents = 0)
 *                            so route cancels never deduct pay or monthly score during the pilot.
 *
 * Additive only; pushed migrations are frozen.
 */
const SERVICE_CATEGORIES = ['pest', 'mosquito', 'lawn', 'commercial', 'one_time'];
const LADDER_TIERS = ['starter', 'builder', 'closer', 'top_producer'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('commission_plan_events'))) {
    await knex.schema.createTable('commission_plan_events', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('sale_id').nullable().unique().references('id').inTable('commission_sales').onDelete('RESTRICT');
      t.uuid('estimate_id').notNullable().unique().references('id').inTable('estimates').onDelete('RESTRICT');
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
      t.uuid('customer_id').nullable().references('id').inTable('customers').onDelete('SET NULL');
      t.text('service_category').notNullable();
      t.boolean('is_recurring').notNullable().defaultTo(true);
      t.boolean('is_annual_prepay').notNullable().defaultTo(false);
      t.date('accepted_on').notNullable();
      t.date('visit_1_completed_on').nullable();
      t.date('visit_2_paid_on').nullable();
      t.date('cancelled_on').nullable();
      t.text('cancel_reason_code').nullable();
      t.boolean('cancel_exempt').notNullable().defaultTo(false);
      t.integer('locked_rate_bps').notNullable().defaultTo(1000);
      t.text('ladder_tier').notNullable().defaultTo('starter');
      t.boolean('quality_floor_applied').notNullable().defaultTo(false);
      t.bigInteger('prepay_total_cash_cents').notNullable().defaultTo(0);
      t.bigInteger('prepay_paid_commission_cents').notNullable().defaultTo(0);
      t.bigInteger('prepay_refunded_cash_cents').notNullable().defaultTo(0);
      t.date('prepay_second_half_released_on').nullable();
      t.date('prepay_second_half_forfeited_on').nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['technician_id', 'accepted_on'], 'commission_plan_events_tech_accepted_idx');
      t.index(['technician_id', 'cancelled_on'], 'commission_plan_events_tech_cancelled_idx');
    });
    await knex.raw(`ALTER TABLE commission_plan_events
      ADD CONSTRAINT commission_plan_events_category_check CHECK (service_category IN (${SERVICE_CATEGORIES.map((c) => `'${c}'`).join(', ')})),
      ADD CONSTRAINT commission_plan_events_tier_check CHECK (ladder_tier IN (${LADDER_TIERS.map((c) => `'${c}'`).join(', ')})),
      ADD CONSTRAINT commission_plan_events_rate_check CHECK (locked_rate_bps BETWEEN 1000 AND 2000),
      ADD CONSTRAINT commission_plan_events_prepay_nonneg_check CHECK (prepay_total_cash_cents >= 0 AND prepay_paid_commission_cents >= 0 AND prepay_refunded_cash_cents >= 0)`);
  }

  if (!(await knex.schema.hasTable('route_cancel_audit_log'))) {
    await knex.schema.createTable('route_cancel_audit_log', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
      t.uuid('cancellation_case_id').nullable().unique().references('id').inTable('cancellation_cases').onDelete('SET NULL');
      t.uuid('last_technician_id').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      t.uuid('last_visit_id').nullable().references('id').inTable('scheduled_services').onDelete('SET NULL');
      t.text('service_family').nullable();
      t.text('reason_code').nullable();
      t.date('cancelled_on').notNullable();
      t.integer('pay_impact_cents').notNullable().defaultTo(0);
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['last_technician_id', 'cancelled_on'], 'route_cancel_audit_log_tech_date_idx');
    });
    await knex.raw('ALTER TABLE route_cancel_audit_log ADD CONSTRAINT route_cancel_audit_log_zero_pay_check CHECK (pay_impact_cents = 0)');
  }
};

exports.down = async function down(knex) {
  const hasEvents = await knex.schema.hasTable('commission_plan_events');
  const hasAudit = await knex.schema.hasTable('route_cancel_audit_log');
  if (hasEvents && await knex('commission_plan_events').first('id')) {
    throw new Error('commission_plan_events holds sales ladder records. Preserve the schema and roll forward; do not drop them.');
  }
  if (hasAudit && await knex('route_cancel_audit_log').first('id')) {
    throw new Error('route_cancel_audit_log holds pilot cancellation audit rows. Preserve the schema and roll forward; do not drop them.');
  }
  if (hasAudit) await knex.schema.dropTableIfExists('route_cancel_audit_log');
  if (hasEvents) await knex.schema.dropTableIfExists('commission_plan_events');
};
