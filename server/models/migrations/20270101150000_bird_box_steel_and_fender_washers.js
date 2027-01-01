/**
 * What a bird box and a mesh repair use joins Inventory (owner 2027-01-01: "let's do the fender washers and keep rubber back ones for metal
 * covers and add those to inventory", "the steel stocks taps").
 *
 * Steel is counted by the 12 x 16 in piece, what an 8 x 12 in opening takes with its folds: a 16 x 36 in sheet is 3. Counts and prices stay blank
 * until the office counts what was bought. An item is added only when no row, active or not, already looks like it. down() is a no-op: a row
 * can hold stock or edits by then. The rodent truck checklist names both, when its line is still worded as below.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270101150000_bird_box_steel_and_fender_washers';
// `same`: a name matching this pattern, in any letter case, is the same item. visit-stock-usage.js finds it by the same pattern. The name leaves out
// "pieces": a dictated count such as "plimsoll dust, 6 pieces" would match it.
const PRODUCTS = [
  { name: 'Fender washers, 1-1/4 in', same: 'fender.*washer' },
  { name: 'Galvanized steel, 24 gauge, 12 x 16 in', container_size: '12 x 16 in piece (3 to a 16 x 36 in sheet)', same: 'galvanized steel, 24 gauge, 12 x 16' },
];
const OLD_LINE = '1/4-in galvanized hardware cloth, tin snips, screws & washers';
const NEW_LINE = '1/4-in galvanized hardware cloth, 24-gauge steel, tin snips, screws, fender & rubber-backed washers';

async function renameLine(knex) {
  const rows = await knex('equipment_checklists').where({ service_line: 'rodent' }).forUpdate().select('id', 'checklist_items');
  for (const { id, checklist_items: before } of rows) {
    const text = JSON.stringify(before);
    if (!text.includes(JSON.stringify(OLD_LINE))) {
      console.warn(`[${MIGRATION}] checklist left alone, line not found: ${id}`);
      continue;
    }
    const after = text.replaceAll(JSON.stringify(OLD_LINE), JSON.stringify(NEW_LINE));
    await knex('equipment_checklists').where({ id }).update({ checklist_items: after, updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'equipment_checklists', resource_id: String(id),
      metadata: { migration: MIGRATION, before, after: JSON.parse(after) }, critical: true, trx: knex,
    });
  }
}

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

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log', 'equipment_checklists']) if (!(await knex.schema.hasTable(table))) return;
  await addProducts(knex);
  await renameLine(knex);
};

exports.down = async function down() {};
