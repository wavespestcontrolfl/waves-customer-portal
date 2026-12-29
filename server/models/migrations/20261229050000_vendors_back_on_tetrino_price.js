/**
 * Owner 2026-12-29: "turn all the vendors on", and save Intermountain Turf's Tetrino price.
 * The stores were switched off between the Dec 21 and Dec 28 price scans, so neither the scan nor the web price search saw them.
 *   SCANNED: stores the price scan can read. Turned on, with the daily price check.
 *   LISTED: no working price scan. Turned on only, so prices can be added by hand and the web price search includes them.
 *   Sticker Mule stays off: a sticker product auto-reorders from it, so turning it on could place a paid order.
 *   Tetrino: $507.96 for 1 gal, read on the seller's page on 2026-12-29.
 *
 * A Tetrino price the office already saved for Intermountain wins. down() is a no-op: these rows are admin-editable, and
 * audit_log holds the values from before.
 */
const TAG = 'migration:20261229050000';
const SCANNED = [
  [3, 'Solutions Pest & Lawn'], [5, 'Forestry Distributing'], [6, 'Chemical Warehouse'], [7, 'Seed World USA'],
  [8, 'Intermountain Turf'], [9, 'Keystone Pest Solutions'], [12, 'GCI Turf Academy'], [15, 'SeedBarn'],
  [18, 'Golf Course Lawn Store'],
];
const LISTED = [
  [11, 'Ewing Outdoor Supply'], [14, 'SprinklerJet'], [16, 'Reinders'], [19, 'Geoponics'], [20, 'Target Specialty Products'],
  [21, 'BWI Companies'], [22, 'Helena Agri-Enterprises'], [26, 'Walmart Business'], [28, 'MyPestWarehouse'],
];
const TETRINO = {
  product: 'Tetrino Insecticide', vendorCode: 8, price: 507.96, quantity: '1 gal', oz: 128, sku: 'tetrino1',
  url: 'https://www.intermountainturf.com/products/tetrino-insecticide-gal-128-oz',
};

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function turnOn(knex, [code, name], scan) {
  const vendor = await knex('vendors').where({ code }).whereRaw('LOWER(name) = LOWER(?)', [name]).forUpdate().first();
  if (!vendor) return console.log(`[${TAG}] no vendor ${name} with code ${code}, skipped`);
  const patch = scan ? { active: true, price_scraping_enabled: true } : { active: true };
  if (Object.keys(patch).every((column) => vendor[column] === patch[column])) return undefined;
  await knex('vendors').where({ id: vendor.id }).update({ ...patch, updated_at: knex.fn.now() });
  return audit(knex, 'vendor_on', 'vendor', vendor.id, {
    name, before: { active: vendor.active, price_scraping_enabled: vendor.price_scraping_enabled }, after: patch,
  });
}

async function addTetrino(knex) {
  const { price, quantity, oz, sku, url } = TETRINO;
  const product = await knex('products_catalog').where({ name: TETRINO.product }).first('id');
  const vendor = await knex('vendors').where({ code: TETRINO.vendorCode, active: true }).first('id', 'name');
  if (!product || !vendor) return;
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
  if (await knex('vendor_pricing').where({ product_id: product.id, vendor_id: vendor.id }).first('id')) return;
  const perOz = Math.round((price / oz) * 10000) / 10000;
  const [row] = await knex('vendor_pricing').insert({
    product_id: product.id, vendor_id: vendor.id, price, price_amount: price, landed_cost: price, currency: 'USD',
    vendor_product_url: url, quantity, vendor_sku: sku,
    unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
    price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
    availability: 'in_stock', availability_status: 'in_stock', approval_status: 'approved', is_active: true,
    last_checked_at: knex.fn.now(), updated_at: knex.fn.now(),
  }).returning('id');
  await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
  await audit(knex, 'price_added', 'vendor_pricing', row.id, { product: TETRINO.product, vendor: vendor.name, url, price, quantity });
  await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
}

exports.up = async function up(knex) {
  for (const vendor of SCANNED) await turnOn(knex, vendor, true);
  for (const vendor of LISTED) await turnOn(knex, vendor, false);
  await addTetrino(knex);
};

// Documented no-op: see the header.
exports.down = async function down() {};
