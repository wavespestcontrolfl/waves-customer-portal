'use strict';

/**
 * Staff > Skills by job: the jobs follow the services still sold (owner 2026-12-26 to 2026-12-28). Takes the jobs of
 * 20261226230000 that changed out and puts the new ones in, each a copy of its group's row, as that migration did.
 * Both run in the same release, so no job has a setting of its own yet to carry over.
 *
 * The jobs are inlined on purpose: a migration must not change meaning when application code changes later.
 * JOBS matches server/services/technician-skills.js JOBS (technician-job-skills.test.js). Idempotent.
 */
const TABLE = 'technician_capabilities';
const CHECK = 'technician_capabilities_category_check';
const GROUPS = ['general', 'mosquito', 'lawn', 'rodent', 'exclusion', 'termite', 'wdo', 'arborjet'];
const KEPT = [
  'general.general_pest', 'general.bed_bugs', 'general.bees_wasps',
  'mosquito.recurring', 'mosquito.misting',
  'lawn.lawn_care', 'lawn.weeds', 'lawn.fungus', 'lawn.insects', 'lawn.tree_shrub', 'lawn.plugging',
  'rodent.trapping', 'rodent.trap_checks', 'rodent.bait_stations',
  'exclusion.sealing', 'exclusion.cleanup', 'exclusion.inspection',
  'termite.bait_stations', 'termite.bora_care', 'termite.slab', 'termite.inspection',
];
const OUT = [
  'general.cleanout', 'general.german_roach', 'general.fleas_ticks', 'general.fire_ants', 'mosquito.event', 'lawn.aeration',
  'exclusion.mesh_covers', 'termite.liquid',
];
const IN = ['general.cockroach', 'general.fleas', 'mosquito.one_time', 'termite.foam_spot'];
const list = (values) => values.map((value) => `'${value}'`).join(', ');

async function swap(knex, out, put) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS ${CHECK}`);
  await knex(TABLE).whereIn('service_category', out).del();
  await knex.raw(`ALTER TABLE ${TABLE} ADD CONSTRAINT ${CHECK} CHECK (service_category IN (${list([...GROUPS, ...KEPT, ...put])}))`);
  await knex.raw(`
    INSERT INTO ${TABLE} (technician_id, service_category, capability_level, source, active, verified_by, verified_at, updated_at)
    SELECT g.technician_id, j.skill, g.capability_level, g.source, g.active, g.verified_by, g.verified_at, now()
      FROM ${TABLE} g JOIN unnest(ARRAY[${list(put)}]) AS j(skill) ON split_part(j.skill, '.', 1) = g.service_category
    ON CONFLICT (technician_id, service_category) DO NOTHING
  `);
}

exports.JOBS = [...KEPT, ...IN];
exports.up = (knex) => swap(knex, OUT, IN);
exports.down = (knex) => swap(knex, IN, OUT);
