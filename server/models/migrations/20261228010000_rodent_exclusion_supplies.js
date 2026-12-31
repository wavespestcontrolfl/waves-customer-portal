/**
 * What rodent exclusion uses (owner 2026-12-28: "steel wool and or copper mesh"; washers and steel wool from the owner's videos).
 *
 * - Steel wool, sealant and washers join inventory. Counts and prices stay blank: the office counts them.
 *   The mesh, hardware cloth and screws came with 20261227231000. The sealant's brand was never shown, so none is written.
 * - The rodent truck checklist names steel wool, screws and washers.
 *
 * An item is added only when no row, active or not, already looks like it, and only checklist lines still worded as below change;
 * the rest is logged and left alone. down() is a no-op: a row can hold stock or edits by then.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228010000_rodent_exclusion_supplies';

// `same`: a name matching this pattern, in any letter case, is the same item.
const PRODUCTS = [
  { name: 'Rhodes American steel wool, grade #2', manufacturer: 'Rhodes American', container_size: '1 bag', same: 'steel wool' },
  { name: 'Exterior sealant for rodent exclusion', same: 'sealant|caulk' },
  { name: 'Rubber-backed sealing washers', same: '(sealing|bonded|rubber|neoprene|epdm).*washer' },
];
const RENAMES = {
  '1/4-in galvanized hardware cloth & tin snips': '1/4-in galvanized hardware cloth, tin snips, screws & washers',
  'Copper mesh & exterior sealant': 'Copper mesh, steel wool & exterior sealant',
};

async function addProducts(knex) {
  for (const { same, ...item } of PRODUCTS) {
    const listed = await knex('products_catalog').whereRaw('name ~* ?', [same]).first('name');
    if (listed) {
      console.log(`[${MIGRATION}] ${item.name}: already listed as "${listed.name}"`);
      continue;
    }
    const [added] = await knex('products_catalog').insert({
      ...item, category: 'supplies', inventory_unit: 'each', default_unit: 'each', active: true, needs_pricing: true, customer_visibility: 'internal_only',
    }).returning('id');
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'products_catalog', resource_id: String(added.id),
      metadata: { migration: MIGRATION, name: item.name }, critical: true, trx: knex,
    });
  }
}

async function renameLines(knex) {
  const rows = await knex('equipment_checklists').where({ service_line: 'rodent' }).forUpdate().select('id', 'checklist_items');
  for (const { id, checklist_items: stored } of rows) {
    const before = typeof stored === 'string' ? JSON.parse(stored) : stored;
    const lines = (Array.isArray(before) ? before : []).flatMap((group) => group?.items || []);
    for (const old of Object.keys(RENAMES)) {
      if (!lines.some(({ item }) => item === old)) console.warn(`[${MIGRATION}] checklist line left alone, not found: ${old}`);
    }
    if (!lines.some(({ item }) => RENAMES[item])) continue;
    const after = before.map((group) => (group?.items
      ? { ...group, items: group.items.map((line) => ({ ...line, item: RENAMES[line.item] || line.item })) } : group));
    await knex('equipment_checklists').where({ id }).update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'equipment_checklists', resource_id: String(id),
      metadata: { migration: MIGRATION, before, after }, critical: true, trx: knex,
    });
  }
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'equipment_checklists', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await addProducts(knex);
  await renameLines(knex);
};

exports.down = async function down() {};
