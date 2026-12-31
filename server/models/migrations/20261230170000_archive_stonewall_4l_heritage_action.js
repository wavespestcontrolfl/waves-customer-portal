/**
 * LESCO Stonewall 4L Herbicide and Heritage Action Fungicide are archived in Inventory (owner 2026-12-30: "You can go in and
 * archive those two products."). LESCO Stonewall 4FL is another product and stays.
 *
 * The same change as Inventory's own Archive button, with its stops: a product with stock on hand, a live order, or a service or a
 * protocol that uses it is left as it is, with a warning in the log. Restore in Inventory brings either one back.
 * down() is a documented no-op: Restore is the way back, and it would undo an archive the office made itself.
 */
const MIGRATION = '20261230170000_archive_stonewall_4l_heritage_action';
const PRODUCTS = [
  { id: '95f9cd53-51da-42d2-bd61-8e73be7f75e7', name: 'LESCO Stonewall 4L Herbicide' },
  { id: 'b3c5eaef-882c-43f3-a3ba-677251ab373e', name: 'Heritage Action Fungicide' },
];
const IN_USE = ['service_product_usage', 'protocol_template_products', 'lawn_protocol_products'];

async function inUse(knex, product) {
  if (Number(product.inventory_on_hand || 0) !== 0) return 'stock on hand';
  // The Archive button's own order check: goods can still be on the way after a request is received or cancelled.
  const { whereActiveRestock } = require('../../services/inventory-restock-queue');
  const live = knex('product_restock_requests as prr').leftJoin('vendor_orders as vo', 'vo.restock_request_id', 'prr.id').where('prr.product_id', product.id);
  if (await whereActiveRestock(live, true).first('prr.id')) return 'a live order';
  for (const table of IN_USE) if (await knex(table).where({ product_id: product.id }).first('id')) return table;
  return null;
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_restock_requests', 'vendor_orders', 'audit_log', ...IN_USE]) if (!(await knex.schema.hasTable(table))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'archived_at'))) return;
  for (const { id, name } of PRODUCTS) {
    const product = await knex('products_catalog').where({ id, name }).whereNull('archived_at').forUpdate().first();
    const reason = product ? await inUse(knex, product) : 'not found, renamed or already archived';
    if (reason) {
      console.warn(`[${MIGRATION}] ${name} was not archived: ${reason}`);
      continue;
    }
    await knex('products_catalog').where({ id })
      .update({ archived_at: knex.fn.now(), active: false, active_before_archive: product.active !== false, updated_at: knex.fn.now() });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: 'products_catalog.archived', resource_type: 'products_catalog', resource_id: id,
      metadata: { product: name, migration: MIGRATION }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};

Object.assign(exports, { MIGRATION, PRODUCTS });
