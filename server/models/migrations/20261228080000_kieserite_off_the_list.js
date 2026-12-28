/**
 * Kieserite comes off the product list (owner 2026-12-28: "Take Kieserite off the list, I never bought it").
 *
 * It was added on 2026-12-27 only because a Diagnose answer names it. The row stays, inactive, so its history does. The magnesium
 * answer keeps its words: with no active row, technicians read only the first pick, and the office can still order it by name.
 *
 * The exact name only: "LESCO 8-2-12 100% Poly Plus OPTI Kieserite ..." is ours and stays. down() is a no-op: the row is admin-editable.
 */
const MIGRATION = '20261228080000_kieserite_off_the_list';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: 'Kieserite', active: true }).forUpdate().select('id', 'tech_selectable');
  if (!rows.length) console.warn(`[${MIGRATION}] no active product is named Kieserite`);
  for (const { id, tech_selectable: before } of rows) {
    await knex('products_catalog').where({ id }).update({ active: false, tech_selectable: false, updated_at: knex.fn.now() });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:retired`, resource_type: 'products_catalog', resource_id: String(id),
      metadata: { migration: MIGRATION, product: 'Kieserite', before: { active: true, tech_selectable: before }, after: { active: false, tech_selectable: false } }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
