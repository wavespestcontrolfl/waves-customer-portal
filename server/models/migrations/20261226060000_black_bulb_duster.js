/**
 * The black bulb hand duster the owner photographed and named (owner 2026-12-26: B&G's Bulb Dust-R). B&G sells it as unit 1150.
 * The red and white bellows duster is a different tool with its own row. Skipped when a bulb duster is already listed.
 * down() is a no-op: a row can hold assignments or edits by then.
 */
const MIGRATION = '20261226060000_black_bulb_duster';
const NAME = 'B&G Bulb Dust-R hand duster';

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  const same = await knex('equipment').whereILike('name', '%bulb%dust%').first('name');
  if (same) {
    console.log(`[${MIGRATION}] ${NAME}: already listed as "${same.name}"`);
    return;
  }
  // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
  const [added] = await knex('equipment').insert({
    name: NAME, make: 'B&G', model: '1150', category: 'tool', status: 'active', current_hours: null, depreciation_method: null, notes: `Photographed by the owner; ${MIGRATION}.`,
  }).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'equipment', resource_id: String(added.id),
    metadata: { migration: MIGRATION, name: NAME }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
