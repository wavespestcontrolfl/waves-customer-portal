'use strict';

/**
 * Two clearances beside the dispatch categories (owner 2026-12-25): a WDO inspection needs the WDO
 * license category, an Arborjet (palm / tree injection) visit its training. Each is a
 * technician_capabilities row, so every reader of Off keeps that work from a technician who has not
 * been cleared.
 *
 *  1. technician_capabilities.service_category accepts 'wdo' and 'arborjet'. service_line_techs does
 *     not: neither is a service line.
 *  2. Everyone who takes no field work today (not active, or not field-dispatchable, which is where a
 *     hire stands before the first solo day) starts at Off for both. Anyone taking field work today
 *     gets no row: it reads 'unset', which blocks nothing, so nobody loses work by this migration.
 *
 * Vocabularies are inlined on purpose: a migration must not change meaning when application code
 * changes later. Idempotent.
 */
const TABLE = 'technician_capabilities';
const CHECK = 'technician_capabilities_category_check';
const BEFORE = ['general', 'mosquito', 'lawn', 'rodent', 'exclusion', 'termite'];
const CLEARANCES = ['wdo', 'arborjet'];

async function setCheck(knex, values) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} CHECK (service_category IN (${values.map((v) => `'${v}'`).join(', ')}))`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await setCheck(knex, [...BEFORE, ...CLEARANCES]);
  await knex.raw(`
    INSERT INTO ${TABLE} (technician_id, service_category, capability_level, source, active, updated_at)
    SELECT t.id, c.category, 'review_required', 'system_default', false, now()
      FROM technicians t CROSS JOIN (VALUES ('wdo'), ('arborjet')) AS c(category)
     WHERE NOT (t.employment_status = 'active' AND t.field_dispatchable IS TRUE)
    ON CONFLICT (technician_id, service_category) DO NOTHING
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex(TABLE).whereIn('service_category', CLEARANCES).del();
  await setCheck(knex, BEFORE);
};
