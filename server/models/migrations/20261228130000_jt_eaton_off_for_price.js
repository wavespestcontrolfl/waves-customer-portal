/**
 * JT Eaton Bait Block 2G costs more a pound than Contrac Blox, so it is switched off (owner 2026-12-28: "genrics should only be
 * used or inventoried if they are cheaper than its counterpart"). Read signed in at Veseris 2026-12-28, delivery free:
 * Contrac $99.50 for 18 lb ($5.53 a pound), JT Eaton $92.08 for 16 lb ($5.76). At SiteOne they are $111.42 and $95.19.
 *
 * Both prices are saved, so the weekly check compares the same two; it still prices JT Eaton and says so when it is the cheaper one
 * again. Nothing is deleted. down() is a no-op: the rows are admin-editable, and audit_log holds what was there before.
 */
const TAG = 'migration:20261228130000';
const READ_AT = '2026-12-28T09:05:00.000Z';
const VESERIS = 10;
const [BRAND, GENERIC] = ['Contrac Blox', 'JT Eaton Bait Block 2G'];
const PRICES = [
  { name: BRAND, price: 99.50, quantity: '18 lb', oz: 288, url: 'https://veseris.com/default/contrac-rodent-blox-18-lb' },
  { name: GENERIC, price: 92.08, quantity: '16 lb', oz: 256, url: 'https://veseris.com/default/bait-block-2g-second-generation-rodenticide' },
];

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

// The columns the Inventory price form writes.
function valuesOf({ price, quantity, oz, url }) {
  const perOz = Math.round((price / oz) * 10000) / 10000;
  return {
    price, price_amount: price, landed_cost: price, quantity, vendor_product_url: url, shipping_cost: 0, shipping_estimate: 0, tax_rate: null, currency: 'USD',
    unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz, price_type: 'manual', source_type: 'manual', source_confidence: 0.75,
    price_confidence: 0.8, availability: 'in_stock', availability_status: 'in_stock', available_quantity: null, approval_status: 'approved', is_active: true,
    latest_snapshot_id: null, expires_at: null, last_checked_at: READ_AT, updated_at: READ_AT,
  };
}

// last_checked_at stays put when only the price was changed; the row's snapshot says when that was.
async function pricedLater(knex, row) {
  const snapshot = row.latest_snapshot_id && await knex('price_snapshots').where({ id: row.latest_snapshot_id }).first('captured_at');
  return [row.last_checked_at, snapshot?.captured_at].some((at) => at && new Date(at) > new Date(READ_AT));
}

async function setPrice(knex, vendor, entry) {
  const product = await knex('products_catalog').where({ name: entry.name, active: true }).first('id', 'name');
  if (!product) return;
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  const key = { product_id: product.id, vendor_id: vendor.id };
  const before = await knex('vendor_pricing').where(key).first();
  if (before && await pricedLater(knex, before)) return;
  if (before) await knex('vendor_pricing').where({ id: before.id }).update({ ...valuesOf(entry), previous_price: before.price });
  else await knex('vendor_pricing').insert({ ...key, ...valuesOf(entry) });
  await knex('price_history').insert({ ...key, price: entry.price, quantity: entry.quantity, source: 'manual' });
  await audit(knex, 'price_set', 'products_catalog', product.id, { product: product.name, vendor: vendor.name, after: { price: entry.price, quantity: entry.quantity, url: entry.url }, before: before ? { price: before.price, quantity: before.quantity, is_active: before.is_active } : null });
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  const vendor = await knex('vendors').where({ code: VESERIS }).first('id', 'name');
  if (vendor) for (const entry of PRICES) await setPrice(knex, vendor, entry);
  const pairs = await knex('approved_product_generics').where({ product_name: BRAND, generic_name: GENERIC, active: true })
    .update({ active: false, off_for_price: true, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of pairs) await audit(knex, 'pair_off', 'approved_product_generics', id, { brand: BRAND, generic: GENERIC });
  // One that is in stock is used up first.
  const products = await knex('products_catalog').where({ name: GENERIC, active: true }).whereRaw('COALESCE(inventory_on_hand, 0) <= 0')
    .update({ active: false, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of products) await audit(knex, 'product_off', 'products_catalog', id, { product: GENERIC, before: { active: true } });
};

exports.down = async function down() {};
