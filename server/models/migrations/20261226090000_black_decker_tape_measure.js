/**
 * The Black+Decker 10 ft tape measure from the owner's shelf video (owner 2026-12-26: "Yes" to adding it).
 * 20261226020000 skipped it because any "tape measure" counted as the same tool, and the Stanley 25 ft one is listed.
 * A tape that already names Black+Decker, active or not, is left alone. down() is a no-op: the row can hold edits by then.
 */
const MIGRATION = '20261226090000_black_decker_tape_measure';
const NAME = 'Black+Decker 10 ft tape measure';

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const same = await knex('equipment').whereILike('name', '%tape%')
    .whereRaw("concat_ws(' ', make, name) ~* 'black\\s*(\\+|&|and)\\s*decker'").first('name');
  if (same) {
    console.log(`[${MIGRATION}] ${NAME}: already listed as "${same.name}"`);
    return;
  }
  // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
  const [added] = await knex('equipment').insert({
    name: NAME, make: 'Black+Decker', category: 'tool', status: 'active', current_hours: null, depreciation_method: null,
    notes: `Seen in the owner's shelf video; ${MIGRATION}.`,
  }).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'equipment', resource_id: String(added.id),
    metadata: { migration: MIGRATION, name: NAME }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
