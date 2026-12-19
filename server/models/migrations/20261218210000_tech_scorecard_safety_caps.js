'use strict';

/**
 * PR 1A — Live 79-Point Monthly Scorecard Safety Cap (owner rulings 2026-11-27, 2026-12-18):
 * Records an owner-verified monthly safety cap event ('at_fault_accident' | 'wrong_product_application')
 * so Monthly Scorecard v2 and monthly bonus pay lines enforce the 79-point cap automatically.
 *
 * Additive only; pushed migrations are frozen.
 */
const REASONS = ['at_fault_accident', 'wrong_product_application'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('tech_scorecard_safety_caps'))) {
    await knex.schema.createTable('tech_scorecard_safety_caps', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('RESTRICT');
      t.date('period_month').notNullable();
      t.text('reason').notNullable();
      t.text('note').nullable();
      t.uuid('recorded_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
      t.timestamp('recorded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('cleared_at', { useTz: true }).nullable();
      t.uuid('cleared_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    });
    await knex.raw(`ALTER TABLE tech_scorecard_safety_caps
      ADD CONSTRAINT tech_scorecard_safety_caps_month_check CHECK (EXTRACT(DAY FROM period_month) = 1),
      ADD CONSTRAINT tech_scorecard_safety_caps_reason_check CHECK (reason IN (${REASONS.map((r) => `'${r}'`).join(', ')}))`);
    await knex.raw('CREATE UNIQUE INDEX tech_scorecard_safety_caps_active_uq ON tech_scorecard_safety_caps (technician_id, period_month) WHERE cleared_at IS NULL');
    await knex.raw('CREATE INDEX tech_scorecard_safety_caps_tech_month_idx ON tech_scorecard_safety_caps (technician_id, period_month)');
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('tech_scorecard_safety_caps'))) return;
  await knex.raw('LOCK TABLE tech_scorecard_safety_caps IN ACCESS EXCLUSIVE MODE');
  if (await knex('tech_scorecard_safety_caps').first('id')) {
    throw new Error('tech_scorecard_safety_caps holds safety cap records. Preserve the schema and roll forward; do not drop them.');
  }
  await knex.schema.dropTableIfExists('tech_scorecard_safety_caps');
};
