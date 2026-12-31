'use strict';

/**
 * Staff > Skills by job (owner 2026-12-26): each of the six groups in technician_capabilities gets a row per job
 * beside it, '<group>.<job>'. Every job starts as a copy of its group's row, so nobody's work changes. A technician
 * with no row for a group gets none for its jobs: both read 'unset', which blocks nothing.
 *
 * The jobs are inlined on purpose: a migration must not change meaning when application code changes later.
 * The names match server/services/technician-skills.js JOBS (technician-job-skills.test.js). Idempotent.
 */
const TABLE = 'technician_capabilities';
const CHECK = 'technician_capabilities_category_check';
const BEFORE = ['general', 'mosquito', 'lawn', 'rodent', 'exclusion', 'termite', 'wdo', 'arborjet'];
const JOBS = [
  'general.general_pest', 'general.cleanout', 'general.german_roach', 'general.bed_bugs', 'general.fleas_ticks',
  'general.fire_ants', 'general.bees_wasps',
  'mosquito.recurring', 'mosquito.event', 'mosquito.misting',
  'lawn.lawn_care', 'lawn.weeds', 'lawn.fungus', 'lawn.insects', 'lawn.tree_shrub', 'lawn.aeration', 'lawn.plugging',
  'rodent.trapping', 'rodent.trap_checks', 'rodent.bait_stations',
  'exclusion.sealing', 'exclusion.mesh_covers', 'exclusion.cleanup', 'exclusion.inspection',
  'termite.bait_stations', 'termite.liquid', 'termite.bora_care', 'termite.slab', 'termite.inspection',
];
const list = (values) => values.map((value) => `'${value}'`).join(', ');

async function setCheck(knex, values) {
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} CHECK (service_category IN (${list(values)}))`);
}

exports.JOBS = JOBS;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await setCheck(knex, [...BEFORE, ...JOBS]);
  await knex.raw(`
    INSERT INTO ${TABLE} (technician_id, service_category, capability_level, source, active, verified_by, verified_at, updated_at)
    SELECT g.technician_id, j.skill, g.capability_level, g.source, g.active, g.verified_by, g.verified_at, now()
      FROM ${TABLE} g JOIN unnest(ARRAY[${list(JOBS)}]) AS j(skill) ON split_part(j.skill, '.', 1) = g.service_category
    ON CONFLICT (technician_id, service_category) DO NOTHING
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex(TABLE).whereIn('service_category', JOBS).del();
  await setCheck(knex, BEFORE);
};
