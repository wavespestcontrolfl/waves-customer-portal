/**
 * Supplies and tools in the owner's order screenshots (owner 2026-12-27) that neither list held.
 *
 * - Counts, prices and dates stay blank: an old order does not say what is left. The office counts them.
 * - The 4X indicator and the mycorrhizae go on plants or soil and their labels were not read, so both start hidden from technicians
 *   and customers, as the Diagnose products did. Their brand and size are written only where the picture could be read.
 * - The red station key in the screenshots is already listed as "Trelona bait station key".
 *
 * An item is added only when no row, active or not, already looks like it; otherwise it is logged and left alone.
 * down() is a no-op: a row can hold stock, orders or edits by then.
 */
const MIGRATION = '20261227231000_order_history_supplies_and_tools';

const HIDDEN = {
  tech_selectable: false, rate_public_visibility: 'hidden', approved_for_public_page: false, approved_for_estimate_packet: false,
  approved_for_service_report: false, label_source_note: 'Label not read yet. Keep hidden from technicians until its rate is checked.',
};
// `same`: a name matching this pattern, in any letter case, is the same item.
const PRODUCTS = [
  { name: '4X Surfactant + Spray Pattern Indicator', category: 'adjuvant', container_size: '32 fl oz', unit: 'fl_oz', same: '4x.*(surfactant|indicator)', ...HIDDEN },
  { name: 'DYNOMYCO Mycorrhizae (granular)', manufacturer: 'DYNOMYCO', category: 'fertilizer', product_type: 'fertilizer', unit: 'g', same: 'dynomyco|mycorrhiz', ...HIDDEN },
  { name: 'Salmut hardware cloth, 1/4 in mesh', manufacturer: 'Salmut', container_size: '1 roll', same: 'hardware cloth' },
  { name: 'YAGJIA copper mesh for rodent exclusion', manufacturer: 'YAGJIA', container_size: '1 roll', same: 'copper.*mesh|stuf.?fit' },
  { name: 'Self-tapping screw assortment', container_size: '450 pieces', same: 'self.?(tapping|drilling).*screw' },
];
const TOOLS = [
  { name: 'Advance termite station spider access tool', make: 'Advance', same: 'spider.*tool|advance.*station.*(tool|key)' },
  { name: 'LivTee auto trim removal tools (set of 5)', make: 'LivTee', same: 'trim removal' },
];

// `insert` names its table outright, so the repo's check on lead writers can read it.
async function addMissing(knex, table, { same, ...row }, insert) {
  const listed = await knex(table).whereRaw('name ~* ?', [same]).first('name');
  if (listed) {
    console.log(`[${MIGRATION}] ${row.name}: already listed as "${listed.name}"`);
    return;
  }
  const [added] = await insert(row).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: table, resource_id: String(added.id),
    metadata: { migration: MIGRATION, name: row.name }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const { unit = 'each', ...item } of PRODUCTS) {
    await addMissing(knex, 'products_catalog', {
      category: 'supplies', ...item, inventory_unit: unit, default_unit: unit, active: true, needs_pricing: true, customer_visibility: 'internal_only',
    }, (row) => knex('products_catalog').insert(row));
  }
  // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
  for (const tool of TOOLS) {
    await addMissing(knex, 'equipment', {
      ...tool, category: 'tool', status: 'active', current_hours: null, depreciation_method: null, notes: `From the owner's order screenshots; ${MIGRATION}.`,
    }, (row) => knex('equipment').insert(row));
  }
};

exports.down = async function down() {};
