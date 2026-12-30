/**
 * Three product records corrected (owner 2026-12-30, yes to each):
 *   - Snapshot 2.5TG is a bed product, so its tag is Tree & Shrub, not lawn: it leaves the lawn sheet's list. Its label does not recommend it
 *     for weeds in turf. It stays active, with its count, price and history. An empty list would not do: the Inventory form can save that as
 *     "Not tagged", and an untagged herbicide goes back on the lawn sheet by its category.
 *   - Gravex 20 EW says "Brown patch", the name in its label's home-lawn table (EPA 91234-283). Large patch is in the commercial table only.
 *   - LESCO Crosscheck Plus says "Ants", as its label does, not "Big-headed ants", and no chinch bugs: Arena, then Tetrino (config/target-rates.js).
 *
 * Each value is written only over the exact value read from production on 2026-12-30; anything else is an office edit, left and logged. One
 * audit_log row per record written. Down is a documented no-op (waves-db): the audit rows keep every before value.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261230220000_snapshot_gravex_crosscheck_records';
const CHANGES = [
  { name: 'Snapshot 2.5TG', column: 'service_lines', before: ['lawn'], after: ['tree_shrub'] },
  { name: 'Gravex 20 EW', column: 'target_pests', before: ['Large patch', 'Gray leaf spot', 'Dollar spot'], after: ['Brown patch', 'Gray leaf spot', 'Dollar spot'] },
  {
    name: 'LESCO Crosscheck Plus',
    column: 'target_pests',
    before: ['Fire ants', 'Big-headed ants', 'Southern chinch bugs', 'Fleas', 'Ticks'],
    after: ['Fire ants', 'Ants', 'Fleas', 'Ticks'],
  },
];

async function correct(knex, { name, column, before, after }) {
  const rows = await knex('products_catalog').where({ name }).whereRaw('??::jsonb = ?::jsonb', [column, JSON.stringify(before)])
    .update({ [column]: JSON.stringify(after), updated_at: knex.fn.now() }).returning('id');
  if (!rows.length) console.warn(`[${MIGRATION}] ${name}: ${column} is not the value read on 2026-12-30, left as it is`);
  for (const { id } of rows) {
    await recordAuditEvent({
      actor_type: 'system', // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(id),
      metadata: { migration: MIGRATION, product: name, before: { [column]: before }, after: { [column]: after } },
      critical: true,
      trx: knex,
    });
  }
}

exports.CHANGES = CHANGES;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  for (const change of CHANGES) {
    if (await knex.schema.hasColumn('products_catalog', change.column)) await correct(knex, change);
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};
