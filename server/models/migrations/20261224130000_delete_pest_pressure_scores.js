/**
 * Delete the saved pest pressure scores (owner 2026-12-24: "Yes, delete the old scores"). The feature is gone, and nothing reads them.
 *
 * - pest_pressure_scores: every row.
 * - neighborhood_pressure_aggregates: every row (area averages of those scores).
 * - service_records.pressure_index: the copy on the visit is cleared; the visit is otherwise untouched.
 *
 * The empty tables and the column stay: the release this one replaces still reads them while the deploy runs. Kept in full: what
 * technicians and customers entered (client_pest_rating and the visit's own answers) and pest_pressure_configs, which still decides
 * whether a technician can rate a visit. The audit row holds the counts. down() is a no-op: deleted scores cannot be brought back.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261224130000_delete_pest_pressure_scores';
const TABLES = ['pest_pressure_scores', 'neighborhood_pressure_aggregates'];

exports.up = async function up(knex) {
  const deleted = {};
  for (const table of TABLES) {
    if (await knex.schema.hasTable(table)) deleted[table] = await knex(table).del();
  }
  if (await knex.schema.hasColumn('service_records', 'pressure_index')) {
    deleted['service_records.pressure_index'] = await knex('service_records').whereNotNull('pressure_index').update({ pressure_index: null });
  }
  console.log(`[${MIGRATION}] ${JSON.stringify(deleted)}`);
  if (!Object.values(deleted).some((count) => count > 0)) return;
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'pest_pressure_scores', resource_id: null,
    metadata: { migration: MIGRATION, deleted }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
