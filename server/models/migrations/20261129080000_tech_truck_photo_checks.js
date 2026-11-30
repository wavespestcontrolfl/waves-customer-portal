'use strict';

/**
 * Monthly Technician Scorecard v2 — Payday Truck Photo Checks (PR 4 of 8,
 * owner rulings 2026-11-27: "should also be automatic, use the best image
 * analysis model", "ok Gemini 4 Carbon for the truck check").
 *
 * Stores one payday truck photo check per (technician_id, payday_date) with
 * all 7 slot outcomes, capture metadata, model provenance, 24-hour single-retake
 * state, reused-photo detection, technician "I disagree" appeals, and owner
 * resolution overrides. Ships behind GATE_TECH_TRUCK_PHOTO_CHECK (dark by default).
 */

const RESULTS = ['pass', 'fail', 'retake_needed'];
const DECISIONS = ['upheld', 'overridden_pass'];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('tech_truck_photo_checks')) return;

  await knex.schema.createTable('tech_truck_photo_checks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('technician_id').notNullable().references('id').inTable('technicians').onDelete('CASCADE');
    t.uuid('vehicle_id').notNullable().references('id').inTable('equipment').onDelete('CASCADE');
    t.date('payday_date').notNullable();
    t.uuid('previous_check_id').nullable().references('id').inTable('tech_truck_photo_checks').onDelete('SET NULL');
    t.string('truck_result', 24).notNullable();
    t.string('effective_result', 24).notNullable();
    t.boolean('reused_detected').notNullable().defaultTo(false);
    t.boolean('retake_used').notNullable().defaultTo(false);
    t.timestamp('retake_deadline', { useTz: true }).nullable();
    t.jsonb('photos_json').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    t.jsonb('other_observations').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    t.jsonb('disagreed_slots').notNullable().defaultTo(knex.raw("'[]'::jsonb"));
    t.text('disagree_note').nullable();
    t.timestamp('disagreed_at', { useTz: true }).nullable();
    t.string('owner_decision', 24).nullable();
    t.text('owner_note').nullable();
    t.timestamp('owner_reviewed_at', { useTz: true }).nullable();
    t.uuid('owner_reviewed_by').nullable().references('id').inTable('technicians').onDelete('SET NULL');
    t.string('model_name', 80).notNullable();
    t.string('prompt_version', 40).notNullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.raw(`ALTER TABLE tech_truck_photo_checks
    ADD CONSTRAINT tech_truck_photo_checks_result_check CHECK (truck_result IN (${RESULTS.map((r) => `'${r}'`).join(', ')})),
    ADD CONSTRAINT tech_truck_photo_checks_effective_check CHECK (effective_result IN (${RESULTS.map((r) => `'${r}'`).join(', ')})),
    ADD CONSTRAINT tech_truck_photo_checks_decision_check CHECK (owner_decision IS NULL OR owner_decision IN (${DECISIONS.map((d) => `'${d}'`).join(', ')}))`);

  await knex.raw('CREATE UNIQUE INDEX tech_truck_photo_checks_tech_payday_uq ON tech_truck_photo_checks (technician_id, payday_date)');
  await knex.raw('CREATE INDEX tech_truck_photo_checks_tech_date_idx ON tech_truck_photo_checks (technician_id, payday_date DESC)');
  await knex.raw('CREATE INDEX tech_truck_photo_checks_queue_idx ON tech_truck_photo_checks (owner_reviewed_at, reused_detected, disagreed_at)');
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('tech_truck_photo_checks'))) return;
  if (await knex('tech_truck_photo_checks').first('id')) {
    throw new Error('tech_truck_photo_checks holds truck photo check records. Preserve the schema and roll forward; do not drop it.');
  }
  await knex.schema.dropTable('tech_truck_photo_checks');
};
