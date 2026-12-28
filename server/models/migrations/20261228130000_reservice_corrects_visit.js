'use strict';

/**
 * scheduled_services.corrects_visit_id: the visit a re-service (callback) puts right (owner 2026-12-28 "build it").
 * Its own column on purpose: parent_service_id and followup_source_service_id mean "a follow-up made from that visit"
 * to about 20 readers. corrects_visit_set_by says how it was set: 'automatic' (the only visit that fits), 'office' (picked
 * by the office), or 'cleared' (the office said none of them; never filled again by itself).
 * Written by services/corrects-visit.js, read by services/callback-credit.js. No text, bill or status follows from it.
 */
const TABLE = 'scheduled_services';
const CHECK = 'scheduled_services_corrects_visit_set_by_check';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'corrects_visit_id'))) {
    await knex.schema.alterTable(TABLE, (t) => {
      t.uuid('corrects_visit_id').nullable().references('id').inTable(TABLE).onDelete('SET NULL');
    });
  }
  if (!(await knex.schema.hasColumn(TABLE, 'corrects_visit_set_by'))) {
    await knex.schema.alterTable(TABLE, (t) => { t.string('corrects_visit_set_by', 12).nullable(); });
  }
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK}
    CHECK (corrects_visit_set_by IS NULL OR corrects_visit_set_by IN ('automatic', 'office', 'cleared'))`);
  await knex.raw(`CREATE INDEX IF NOT EXISTS idx_scheduled_services_corrects_visit
    ON ${TABLE} (corrects_visit_id) WHERE corrects_visit_id IS NOT NULL`);
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_scheduled_services_corrects_visit');
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  for (const column of ['corrects_visit_set_by', 'corrects_visit_id']) {
    if (await knex.schema.hasColumn(TABLE, column)) await knex.schema.alterTable(TABLE, (t) => { t.dropColumn(column); });
  }
};
