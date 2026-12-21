/**
 * Per-customer monthly price of EVERY recurring plan, whatever the billing lane.
 *
 * customer_mrr_snapshots keeps only the monthly-dues lane since the #3669
 * boundary (2026-09-01), which is a handful of the live plans. Revenue kept from
 * existing customers (net revenue retention) needs what each plan customer paid
 * in each month, so this table records every recurring plan member
 * (whereRecurringPlanCustomer with includeUnpriced) each month, written by the
 * same daily + month-end cron via recordMrrSnapshot(). monthly_rate 0 = a member
 * with no monthly price on file (most per-visit plans, some annual prepay); the
 * rows above 0 are exactly the computeRecurringPlans population. Forward-only:
 * the past is not reconstructed. Nothing reads it yet.
 *
 * billing_mode and waveguard_tier are the two columns MONTHLY_LANE_SQL reads, so
 * the monthly-dues subset stays derivable from these rows.
 *
 * One row per (period_month, customer_id). The cron upserts the current month,
 * so a mid-month change is reflected and the month freezes at its last captured
 * value once it rolls over.
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('customer_plan_snapshots')) return;
  await knex.schema.createTable('customer_plan_snapshots', (t) => {
    t.increments('id').primary();
    t.date('period_month').notNullable(); // YYYY-MM-01 (ET)
    t.uuid('customer_id').notNullable().references('id').inTable('customers').onDelete('CASCADE');
    t.decimal('monthly_rate', 10, 2).notNullable().defaultTo(0); // matches customers.monthly_rate
    t.text('waveguard_tier'); // matches customers.waveguard_tier (text, no length cap)
    t.text('billing_mode'); // matches customers.billing_mode
    t.timestamp('captured_at').defaultTo(knex.fn.now()); // last upsert time for the month
    t.unique(['period_month', 'customer_id']);
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('customer_plan_snapshots');
};
