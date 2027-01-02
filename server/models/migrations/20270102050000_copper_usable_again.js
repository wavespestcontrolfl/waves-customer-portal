/**
 * Southern Ag Copper Fungicide 27.15% is on again, for lawns and shrubs (owner 2027-01-02: "We'll use the Southern AG").
 *
 * 20261223190000 switched it off because its registration (10465-3, now 8419-1) was cancelled 2026-11-13. That order lets
 * people other than the registrant use existing stock until it is gone, following the label (91 FR 73229, FR Doc 2026-23117).
 * While the row was off a visit could not record it. Its label covers landscape ornamentals as well as turf algae, and the row
 * was tagged for lawns only, so the tree and shrub line is added.
 *
 * Only the exact name and registration. Stock is not touched. down() is a no-op: the row is admin-editable.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270102050000_copper_usable_again';
const COPPER = { name: 'Southern Ag Copper Fungicide 27.15%', epa_reg_number: '10465-3-829' };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ ...COPPER, active: false }).forUpdate().select('id', 'tech_selectable', 'service_lines');
  if (rows.length !== 1) {
    console.warn(`[${MIGRATION}] expected one switched-off copper row, found ${rows.length}; nothing changed`);
    return;
  }
  const [{ id, ...before }] = rows;
  const after = { active: true, tech_selectable: true, service_lines: [...new Set([...(before.service_lines || []), 'tree_shrub'])] };
  await knex('products_catalog').where({ id }).update({ ...after, service_lines: JSON.stringify(after.service_lines), updated_at: knex.fn.now() });
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'products_catalog', resource_id: String(id),
    metadata: { migration: MIGRATION, product: COPPER.name, before: { active: false, ...before }, after }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
