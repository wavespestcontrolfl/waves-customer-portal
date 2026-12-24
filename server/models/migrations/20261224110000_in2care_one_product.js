/**
 * One In2Care station on the product list (owner 2026-12-24: "delete the duplicate, please. And we have 4, so make that the count").
 *
 * - Count: "In2Care Mosquito Station" goes from the 34 the owner saw to 4, as a physical count. Any other amount means stock moved
 *   since, so it is left for the office.
 * - Delete: "In2Care Mosquito Station (empty unit, no refill)", only while inactive and only when no visit, receipt, order, protocol
 *   or usage list names it. Its vendor prices and stock movements go with it; the audit row keeps the product and its movements.
 *
 * Whatever is not done is logged, never an error that stops a deploy. down() is a no-op: the audit rows hold the values from before.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261224110000_in2care_one_product';
const LOG = `[${MIGRATION}]`;
const KEPT = 'In2Care Mosquito Station';
const DUPLICATE = 'In2Care Mosquito Station (empty unit, no refill)';
const COUNTED_AT = '2026-12-24T03:51:00.000Z';
const SEEN = 34;
const COUNT = 4;
// The tables the Inventory delete also refuses on (server/routes/admin-inventory.js, PRODUCT_RECORDS), stock movements aside.
const RECORDS = ['service_products', 'lawn_protocol_product_actuals', 'property_nutrient_ledger', 'service_product_usage',
  'lawn_protocol_products', 'service_outline_packet_products', 'product_restock_requests', 'purchase_receipt_lines'];

const only = async (knex, name, active) => {
  const rows = await knex('products_catalog').where({ name, active }).forUpdate();
  return rows.length === 1 ? rows[0] : null;
};
const audit = (knex, tag, product, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${tag}`, resource_type: 'products_catalog', resource_id: String(product.id),
  metadata: { migration: MIGRATION, product: product.name, ...metadata }, critical: true, trx: knex,
});

async function setCount(knex) {
  const product = await only(knex, KEPT, true);
  if (!product || Number(product.inventory_on_hand) !== SEEN || product.inventory_unit !== 'each') {
    console.log(`${LOG} count not set: ${product ? `${product.inventory_on_hand} ${product.inventory_unit} on hand` : 'not one active product'}`);
    return;
  }
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: COUNT, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: COUNT - SEEN, unit: 'each', stock_before: SEEN, stock_after: COUNT,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner', setTotal: COUNT, delta: COUNT - SEEN, countedAt: COUNTED_AT },
  });
  await audit(knex, 'count', product, { before: SEEN, after: COUNT });
}

async function recordUsing(knex, productId) {
  if (await knex('product_inventory_movements').where({ product_id: productId, movement_type: 'usage' }).first('id')) return 'visit stock use';
  for (const table of RECORDS) {
    if (await knex.schema.hasTable(table) && await knex(table).where({ product_id: productId }).first('id')) return table;
  }
  return null;
}

async function deleteDuplicate(knex) {
  const product = await only(knex, DUPLICATE, false);
  if (!product) {
    console.log(`${LOG} duplicate not deleted: not one inactive product`);
    return;
  }
  const record = await recordUsing(knex, product.id);
  if (record) {
    console.log(`${LOG} duplicate not deleted: ${record} names it`);
    return;
  }
  const movements = await knex('product_inventory_movements').where({ product_id: product.id });
  try {
    // A savepoint: a table that blocks the delete leaves the rest of the deploy alone.
    await knex.transaction(async (trx) => {
      await trx('products_catalog').where({ id: product.id }).del();
      await audit(trx, 'delete', product, { before: product, movements });
    });
  } catch (err) {
    if (err.code !== '23503') throw err;
    console.log(`${LOG} duplicate not deleted: ${err.table} names it`);
  }
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await setCount(knex);
  await deleteDuplicate(knex);
};

exports.down = async function down() {};
