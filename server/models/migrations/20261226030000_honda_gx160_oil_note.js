/**
 * The oil the Honda GX160 on the spray pump takes, on its oil-change task and on the Kirkland 5W-30 row (owner 2026-12-26).
 *
 * Honda's GX120/160/200 owner's manual (37Z4V600, pages 8-9): API SJ or later; 10W-30 for general use, 5W-30 allowed over the
 * same temperature range; the GX160 holds 0.58 L = 0.61 US qt. The seeded task said "0.58 qt", which is the litre figure.
 *
 * Only the untouched seed text and an empty note are filled, so office edits stay. down() is a no-op for the same reason.
 */
const MIGRATION = '20261226030000_honda_gx160_oil_note';
const TASK_BEFORE = '10W-30 oil, 0.58 qt capacity. Check air filter.';
const TASK_AFTER = '10W-30 oil (5W-30 also allowed by Honda), API SJ or later. Holds 0.61 qt (0.58 L): fill to the bottom edge of the fill hole, engine level. No oil filter. Check air filter.';
const OIL = 'Kirkland Signature 5W-30 Full Synthetic Motor Oil';
const OIL_NOTE = 'Fits the Honda GX160 pump engine: 0.61 qt per oil change (Honda manual 37Z4V600, pages 8-9).';

async function setText(knex, table, column, where, text) {
  const rows = await knex(table).where(where).update({ [column]: text, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of rows) {
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: table, resource_id: String(id),
      metadata: { migration: MIGRATION, column, before: where[column], after: text }, critical: true, trx: knex,
    });
  }
}

exports.up = async function up(knex) {
  for (const table of ['maintenance_schedules', 'products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await setText(knex, 'maintenance_schedules', 'description', { description: TASK_BEFORE }, TASK_AFTER);
  await setText(knex, 'products_catalog', 'label_source_note', { name: OIL, label_source_note: null }, OIL_NOTE);
};

exports.down = async function down() {};
