/**
 * Prices and order links for four products that had none, or a dead one (owner 2026-12-23, "yes").
 * Every price was read on the seller's page on 2026-12-23.
 *   SUPERthrive Foliage-Pro: the saved Amazon page is gone; the gallon is now sold under its older name, Dyna-Gro.
 *   PGF Complete 16-4-8: the saved Amazon page (18 lb) is gone and is turned off; Walmart sells the 40 lb bag.
 *   Suprado: Chemical Warehouse. Sun Spot Supply also has it, but the owner removed that vendor on 2026-12-22.
 *   Vulcan gloves: Costco, in the warehouse only. Costco is a new vendor, code 27 (.claude/vendor-codes.md).
 *
 * A saved price changes only while it still holds the dead link and its old price, and a new one is added only where the
 * product has no row for that vendor, so an office edit wins. down() is a no-op: these rows are admin-editable, and
 * audit_log holds the values from before.
 */
const TAG = 'migration:20261224040000';
const COSTCO = {
  name: 'Costco', code: 27, type: 'online', website: 'https://www.costco.com', active: true,
  price_scraping_enabled: false, scraping_priority: 'skip', notes: 'Bought in the warehouse. No price scan.',
};
const SUPERTHRIVE = 'SUPERthrive Foliage-Pro 9-3-6';
const PGF = 'PGF Complete 16-4-8';
const DEAD = [
  { product: SUPERTHRIVE, url: 'https://www.amazon.com/dp/B00816TIC6', price: 69.99,
    now: { url: 'https://www.amazon.com/dp/B01FGDZFXM', price: 57.48, quantity: '1 gal', oz: 128 } },
  { product: PGF, url: 'https://www.amazon.com/dp/B09TLBRQBK', price: 59.88 },
];
const NEW = [
  { product: PGF, vendorCode: 26, url: 'https://www.walmart.com/ip/1468689449', price: 99.88, quantity: '40 lb', oz: 640 },
  { product: 'Suprado Insecticide', vendorCode: 6, url: 'https://chemicalwarehouse.com/products/suprado',
    sku: 'ES11890', price: 299.95, quantity: '1 gal', oz: 128 },
  { product: 'Vulcan Blue Nitrile Gloves (box)', vendorCode: COSTCO.code, sku: '1241493', price: 12.99, quantity: '1 box',
    url: 'https://www.costco.com/p/-/vulcan-nitrile-gloves-xl-indigo/4000361814' },
];

// The same columns the Inventory price form writes. Nothing from an old listing may stay: fees, rebate, branch, stock.
const priceColumns = (knex, { price, quantity, oz, url, sku }) => {
  const perOz = oz ? Math.round((price / oz) * 10000) / 10000 : null;
  return {
    price, price_amount: price, landed_cost: price, currency: 'USD', vendor_product_url: url, quantity, vendor_sku: sku || null,
    shipping_cost: null, shipping_estimate: null, tax_rate: null, expires_at: null,
    hazmat_fee_estimate: null, rebate_estimate: null, available_quantity: null, branch_id: null, branch_name: null, branch_location: null,
    unit_normalized: oz ? 'oz' : null, price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz,
    price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8,
    availability: 'in_stock', availability_status: 'in_stock', approval_status: 'approved', is_active: true,
    latest_snapshot_id: null, last_checked_at: knex.fn.now(), updated_at: knex.fn.now(),
  };
};
const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function ensureCostco(knex) {
  const holder = await knex('vendors').where({ code: COSTCO.code }).first('id', 'name');
  if (holder && holder.name.toLowerCase() !== COSTCO.name.toLowerCase()) {
    throw new Error(`vendors row "${holder.name}" already holds code ${COSTCO.code}, which Costco owns (.claude/vendor-codes.md)`);
  }
  if (holder) return;
  const named = await knex('vendors').whereRaw('LOWER(name) = LOWER(?)', [COSTCO.name]).first('id', 'code');
  if (named && named.code != null) throw new Error(`vendors row Costco has code ${named.code}; expected ${COSTCO.code} (.claude/vendor-codes.md)`);
  const [row] = named
    ? await knex('vendors').where({ id: named.id }).update({ code: COSTCO.code }).returning('id')
    : await knex('vendors').insert(COSTCO).returning('id');
  await audit(knex, named ? 'vendor_coded' : 'vendor_added', 'vendor', row.id, { name: COSTCO.name, code: COSTCO.code });
}

async function replaceDead(knex, product, { url, price, now }) {
  const row = await knex('vendor_pricing').where({ product_id: product.id, vendor_product_url: url, price, price_amount: price, is_active: true }).forUpdate().first();
  if (!row) return false;
  const patch = now
    ? { ...priceColumns(knex, now), previous_price: row.price }
    : { is_active: false, is_best_price: false, vendor_product_url: null, availability: 'page removed', availability_status: 'unknown', updated_at: knex.fn.now() };
  await knex('vendor_pricing').where({ id: row.id }).update(patch);
  if (now) await knex('price_history').insert({ product_id: product.id, vendor_id: row.vendor_id, price: row.price, quantity: row.quantity, source: 'manual' });
  await audit(knex, now ? 'link_replaced' : 'link_off', 'vendor_pricing', row.id, {
    product: product.name, before: Object.fromEntries(Object.keys(patch).map((column) => [column, row[column] ?? null])),
    after: now ? { url: now.url, price: now.price } : { active: false },
  });
  return true;
}

async function addListing(knex, product, listing) {
  const vendor = await knex('vendors').where({ code: listing.vendorCode, active: true }).first('id', 'name');
  if (!vendor || await knex('vendor_pricing').where({ product_id: product.id, vendor_id: vendor.id }).first('id')) return false;
  const { price, quantity } = listing;
  const [row] = await knex('vendor_pricing').insert({
    ...priceColumns(knex, listing), product_id: product.id, vendor_id: vendor.id,
  }).returning('id');
  await knex('price_history').insert({ product_id: product.id, vendor_id: vendor.id, price, quantity, source: 'manual' });
  await audit(knex, 'link_added', 'vendor_pricing', row.id, { product: product.name, vendor: vendor.name, url: listing.url, price, quantity });
  return true;
}

exports.up = async function up(knex) {
  await ensureCostco(knex);
  for (const name of new Set([...DEAD, ...NEW].map((entry) => entry.product))) {
    const product = await knex('products_catalog').where({ name }).first('id', 'name');
    if (!product) continue;
    // The price form takes this lock before it reads or writes a product's prices.
    await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
    let changed = false;
    for (const entry of DEAD.filter((e) => e.product === name)) changed = await replaceDead(knex, product, entry) || changed;
    for (const entry of NEW.filter((e) => e.product === name)) changed = await addListing(knex, product, entry) || changed;
    if (changed) await require('../../routes/admin-inventory').recalcBestPrice(product.id, knex);
  }
};

exports.down = async function down() {};
