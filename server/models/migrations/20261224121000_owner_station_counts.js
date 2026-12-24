/**
 * Termite stations, a monitoring cartridge and ant gel on the shelf, as the owner counted them (owner 2026-12-24: "We have 11
 * Trilona stations and 6 Hexpro ... base stations", then "one cartridge replacement, and ... one total ADV on Ant tube").
 *
 * - Gel is counted in grams, the unit visits log it in, so each use comes off. The tube is 30 g.
 * - The cartridge is the Advance Termite Inspection Cartridge (TIC). Its label says "For Monitoring Only. Contains No Active
 *   Ingredients", so it is a supply of its own, not one of the Trelona bait cartridges.
 *
 * A count is set only on the one active product of that name, stocked in that unit or none, and only when its stock has not moved
 * since the owner counted. Anything else is logged and left for the office. down() is a no-op: the audit rows hold the values from before.
 */
const MIGRATION = '20261224121000_owner_station_counts';
const COUNTED_AT = '2026-12-24T05:37:00.000Z';
const CARTRIDGE = 'Advance Termite Inspection Cartridge (TIC)';
const COUNTS = [
  ['Trelona ATBS Bait Station', 11, 'each'], ['HexPro Termite Monitoring Baiting System', 6, 'each'], [CARTRIDGE, 1, 'each'], ['Advion Ant Bait Gel', 30, 'g'],
];

async function addCartridge(knex) {
  if (await knex('products_catalog').whereRaw('name ILIKE ?', ['%inspection cartridge%']).first('id')) return;
  const [row] = await knex('products_catalog').insert({
    name: CARTRIDGE, category: 'termite monitoring', manufacturer: 'BASF', container_size: '1 cartridge', inventory_unit: 'each', default_unit: 'each',
    active: true, tech_selectable: true, needs_pricing: true, customer_visibility: 'internal_only',
  }).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:product_added`, resource_type: 'products_catalog', resource_id: String(row.id),
    metadata: { migration: MIGRATION, product: CARTRIDGE }, critical: true, trx: knex,
  });
}

async function setCount(knex, name, count, unit) {
  const rows = await knex('products_catalog').where({ name, active: true }).forUpdate();
  const [product] = rows;
  const countable = rows.length === 1 && (product.inventory_unit == null || product.inventory_unit === unit);
  if (!countable || await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT).first('id')) {
    console.log(`[${MIGRATION}] ${name}: count not set`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = count - (before || 0);
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: count, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner', setTotal: count, delta: change, countedAt: COUNTED_AT },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: name, before, unitBefore: product.inventory_unit, after: count }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await addCartridge(knex);
  for (const [name, count, unit] of COUNTS) await setCount(knex, name, count, unit);
};

exports.down = async function down() {};
