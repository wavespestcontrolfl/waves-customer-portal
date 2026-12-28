/**
 * A generic is used or stocked only when it costs less than its brand (owner 2026-12-28: "genrics should only be used or
 * inventoried if they are cheaper than its counterpart"). Prices per ounce with delivery, read 2026-12-28 at stores we still use.
 *
 * 1. Brand rows carried the generic's price or number: each gets the brand's own back, or none where no
 *    store in use sells it. Changed only while it still holds the
 *    wrong price, so an office edit stays. Taurus SC is left alone on purpose: its row feeds customer termite prices.
 * 2. The generics get the price that was compared.
 * 3. Pairs known by name only are linked to their product. Demand CS -> Cyzmic CS is added (his 2026-11-26 rule: same active
 *    and strength = the cheaper one); nothing is bought and buy_ok stays off.
 * 4. A generic that does not cost less is switched off, its pair and its product. Nothing is deleted. None had stock, a visit or
 *    a restock request on 2026-12-28. The weekly check still prices it (off_for_price), so it can come back.
 * down() is a no-op: these rows are admin-editable, and audit_log holds what was there before.
 */
const TAG = 'migration:20261228110000';
const READ_AT = '2026-12-28T06:45:00.000Z';
const [SITEONE, DOMYOWN, DIY, SOLUTIONS] = [1, 4, 13, 3];
const S1 = 'https://www.siteone.com/en/';
const DMO = 'https://www.domyown.com/';
const STONEWALL = 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide';

// `wrong`: the generic's price the brand row holds today.
const BRAND_PRICES = [
  { name: 'Acelepryn Insecticide', vendor: SITEONE, wrong: 612.79, price: 905, quantity: '64 fl oz', oz: 64, sku: '57749', url: `${S1}57749-syngenta-acelepryn-systemic-liquid-insecticide-64-fl-oz-bottle-agency/p/491311` },
  { name: 'Merit 2F', vendor: SITEONE, wrong: 49.53, price: 67.68, quantity: '1 gal', oz: 128, sku: 'D00000961', url: `${S1}d00000961-merit-2f-systemic-liquid-insecticide-1-gal-jug/p/976531` },
  { name: 'Distance IGR', vendor: SITEONE, wrong: 280.38, price: 321.10, quantity: '1 qt', oz: 32, sku: '10588432', url: `${S1}10588432-distance-igr-insecticide-1-qt/p/258547` },
  { name: 'Dismiss 64 oz', vendor: SITEONE, wrong: 153.76, price: 240, quantity: '64 fl oz', oz: 64, sku: 'D00001575', url: `${S1}d00001575-dismiss-post-emergent-liquid-herbicide-64-oz-bottle-qgcy/p/1066483` },
  { name: 'Certainty Turf Herbicide', vendor: SITEONE, wrong: 80.86, price: 94.95, quantity: '1.25 oz', oz: 1.25, sku: '10699170', url: `${S1}10699170-certainty-turf-post-emergent-dry-herbicide-125-oz/p/523452` },
  { name: 'Contrac Blox', vendor: SITEONE, wrong: 95.19, price: 111.42, quantity: '18 lb', oz: 288, sku: 'CB4051', url: `${S1}cb40base-contrac-all-weather-blox-rats-mice-bait/p/574226` },
  { name: 'Avid Insecticide', vendor: SITEONE, wrong: 77.14 }, // Quali-Pro's number; SiteOne's own Avid price is not on file
  { name: 'Avid Insecticide', vendor: DOMYOWN, price: 224.75, quantity: '1 qt', oz: 32, url: `${DMO}avid-015-ec-miticide-insecticide-p-2330.html` },
  { name: 'Advion Evolution Cockroach Gel Bait', vendor: DOMYOWN, wrong: 29.85 }, // Savitri's price; $27.86 there is regular Advion, not Evolution
  { name: 'Advion Evolution Cockroach Gel Bait', vendor: SITEONE, price: 30.20, quantity: '4 x 30 g', oz: 4.23, sku: '88504', url: `${S1}88504-advion-evolution-cockroach-get-bait-4-x-106-oz-30-g-syringes-agency/p/1044548` },
  { name: 'Artavia 2 SC (Azoxy)', vendor: DOMYOWN, wrong: 285.27, price: 191.60, quantity: '1 gal', oz: 128, url: `${DMO}artavia-sc-p-20864.html` },
  { name: 'Fusilade II Post Emergent Liquid Herbicide', vendor: DOMYOWN, wrong: 84.98, price: 96.38, quantity: '1 qt', oz: 32, url: `${DMO}fusilade-ii-herbicide-p-1774.html` },
  { name: 'Reliant Systemic Fungicide', vendor: SITEONE, wrong: 126.73 }, // Fungi-Phite's number; no store in use sells Reliant
  { name: 'Barricade 4FL', vendor: SOLUTIONS, wrong: 196 },
  { name: STONEWALL, vendor: SOLUTIONS, wrong: 196 },
  { name: STONEWALL, vendor: 'SeedBarn', wrong: 270.77 },
  { name: 'Gravex 20 EW', vendor: SOLUTIONS, wrong: 139.96 },
  { name: 'Gravex 20 EW', vendor: DOMYOWN, price: 179.98, quantity: '1 gal', oz: 128, url: `${DMO}gravex-20-ew-fungicide-p-25971.html` },
];
const GENERIC_PRICES = [
  { name: 'Defiance IGR', vendor: DOMYOWN, price: 265.55, quantity: '1 qt', oz: 32, url: `${DMO}defiance-086-ec-p-20871.html` },
  { name: 'Quali-Pro Abamectin 0.15 EC', vendor: SITEONE, price: 82.23, quantity: '1 qt', oz: 32, sku: '83014082', url: `${S1}83014082-quali-pro-abamectin-015-ec-broad-spectrum-liquid-concentrate-miticideinsecticide-1-qt-bottle/p/349889` },
  { name: 'Quali-Pro Prodiamine 4L', vendor: DOMYOWN, price: 238.89, quantity: '2.5 gal', oz: 320, url: `${DMO}prodiamine-4l-herbicide-p-13575.html` },
  { name: 'Sulfentrazone 4SC Select', vendor: DOMYOWN, price: 185.50, quantity: '64 oz', oz: 64, url: `${DMO}sulfentrazone-4l-select-p-17100.html` },
  { name: 'Atticus Sertay', vendor: DOMYOWN, price: 92.99, quantity: '1.25 oz', oz: 1.25, url: `${DMO}sertay-herbicide-p-25487.html` },
  { name: 'Azoxy 2SC Select', vendor: DOMYOWN, price: 285.27, quantity: '2.5 gal', oz: 320, url: `${DMO}azoxy-2sc-select-p-15183.html` },
  { name: 'Quali-Pro Strobe Pro SC', vendor: DOMYOWN, price: 299.98, quantity: '1 gal', oz: 128, url: `${DMO}strobe-pro-p-18972.html` },
  { name: 'Quali-Pro Myclobutanil 20EW T&O', vendor: DOMYOWN, price: 195, quantity: '1 gal', oz: 128, url: `${DMO}myclobutanil-20ew-to-fungicide-p-16654.html` },
  { name: 'Cyzmic CS', vendor: SITEONE, price: 85.56, quantity: '32 oz', oz: 32, sku: '82002403', url: `${S1}82002403-control-solutions-cyzmic-cs-controlled-release-liquid-concentrate-insecticide-32-fl-oz-bottle/p/424881` },
  { name: 'Cyzmic CS', vendor: DIY, price: 74.98, quantity: '32 oz', oz: 32, url: 'https://diypestcontrol.com/cyzmic-cs' },
];
// Pairs known by name only: [column, product, which pairs].
const LINKS = [
  ['generic_product_id', 'Azoxy 2SC Select', { generic_name: 'Azoxy 2SC Select' }],
  ['generic_product_id', 'Atticus Sertay', { generic_name: 'Atticus Sertay' }],
  ['generic_product_id', 'D-Fense Dust', { generic_name: 'D-Fense Dust' }],
  ['generic_product_id', 'Quali-Pro Strobe Pro SC', { generic_name: 'Quali-Pro Strobe Pro SC' }],
  ['generic_product_id', 'Halo 75WDG Select', { generic_name: 'Halo 75WDG Select' }],
  ['product_id', 'TriTek Spray Oil Emulsion (OMRI)', { product_name: 'TriTek 1%' }],
  ['product_id', 'Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', { product_name: 'Sedgehammer' }],
];
// Generic, its product, and whether price is the reason. A price never brings back one that is not off for its price:
// Fungi-Phite has no Florida registration.
const SWITCHED_OFF = [
  { generic: 'D-Fense Dust', product: 'D-Fense Dust', forPrice: true }, // $1.19 an ounce, Delta Dust $1.06
  { generic: 'Halo 75WDG Select', product: 'Halo 75WDG Select', forPrice: true }, // $65.13, Sedgehammer $64.48, same bottle
  { generic: 'SuffOil-X', product: 'SuffOil-X Spray Oil Emulsion', forPrice: true }, // $111.42 where last listed, TriTek $51.27, same jug
  { generic: 'Myclobutanil 20EW T&O', product: 'Quali-Pro Myclobutanil 20EW T&O', forPrice: true }, // $194.98 a gallon, Gravex $179.98
  { generic: 'Verdesian Fungi-Phite', forPrice: false },
  { generic: 'BRANDT TriTek', forPrice: false }, // the same pair turned around: TriTek is the oil we use, and SuffOil-X is off
];

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});
const productNamed = (knex, name) => knex('products_catalog').where({ name, active: true }).first('id', 'name');

// The columns the Inventory price form writes. Only delivery a seller states as free is stored.
// SiteOne and DIY showed these in stock; DoMyOwn's page did not say.
function valuesOf({ vendor, price, quantity, oz, sku = null, url }) {
  const perOz = Math.round((price / oz) * 10000) / 10000;
  const shipping = vendor === SITEONE ? null : 0;
  const availability = vendor === DOMYOWN ? 'unknown' : 'in_stock';
  return {
    price, price_amount: price, landed_cost: price, quantity, vendor_product_url: url, vendor_sku: sku, shipping_cost: shipping, shipping_estimate: shipping, tax_rate: null,
    currency: 'USD', unit_normalized: 'oz', price_per_oz: perOz, normalized_unit_price: perOz, landed_unit_price: perOz, price_type: 'manual', source_type: 'manual',
    source_confidence: 0.75, price_confidence: 0.8, availability, availability_status: availability, available_quantity: null, approval_status: 'approved', is_active: true,
    latest_snapshot_id: null, expires_at: null, last_checked_at: READ_AT, updated_at: READ_AT,
  };
}

// last_checked_at stays put when only the price was changed; the row's snapshot says when that was.
async function isNewer(knex, row) {
  if (!row) return false;
  const snapshot = row.latest_snapshot_id && await knex('price_snapshots').where({ id: row.latest_snapshot_id }).first('captured_at');
  return [row.last_checked_at, snapshot?.captured_at].some((at) => at && new Date(at) > new Date(READ_AT));
}

// Returns whether the row changed. A row someone priced after this was read, or a brand row that no longer holds the wrong price, stays.
async function setPrice(knex, product, entry) {
  const vendor = await knex('vendors').where(typeof entry.vendor === 'number' ? { code: entry.vendor } : { name: entry.vendor }).first('id', 'name');
  if (!vendor) return false;
  const key = { product_id: product.id, vendor_id: vendor.id };
  const before = await knex('vendor_pricing').where(key).first();
  if ((entry.wrong && Number(before?.price) !== entry.wrong) || await isNewer(knex, before)) return false;
  const after = entry.price ? valuesOf(entry) : { is_active: false, is_best_price: false };
  if (before) await knex('vendor_pricing').where({ id: before.id }).update({ ...after, previous_price: before.price });
  else await knex('vendor_pricing').insert({ ...key, ...after });
  if (entry.price) await knex('price_history').insert({ ...key, price: entry.price, quantity: entry.quantity, source: 'manual' });
  await audit(knex, 'price_set', 'products_catalog', product.id, {
    product: product.name, vendor: vendor.name, after: entry.price ? { price: entry.price, quantity: entry.quantity, sku: entry.sku || null, url: entry.url } : 'off',
    before: before ? { price: before.price, quantity: before.quantity, sku: before.vendor_sku, url: before.vendor_product_url, is_active: before.is_active } : null,
  });
  return true;
}

async function setPrices(knex) {
  const { recalcBestPrice } = require('../../routes/admin-inventory');
  const entries = [...BRAND_PRICES, ...GENERIC_PRICES];
  for (const name of new Set(entries.map((entry) => entry.name))) {
    const product = await productNamed(knex, name);
    if (!product) continue;
    // The price form takes this lock before it reads or writes a product's prices.
    await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(product.id)]);
    const changed = [];
    for (const entry of entries.filter((one) => one.name === name)) changed.push(await setPrice(knex, product, entry));
    if (changed.includes(true)) await recalcBestPrice(product.id, knex);
  }
}

async function linkPairs(knex) {
  for (const [column, name, pair] of LINKS) {
    const product = await productNamed(knex, name);
    if (product) await knex('approved_product_generics').where(pair).whereNull(column).update({ [column]: product.id, updated_at: knex.fn.now() });
  }
  const [demand, cyzmic] = [await productNamed(knex, 'Demand CS'), await productNamed(knex, 'Cyzmic CS')];
  await knex('approved_product_generics').insert({ product_name: 'Demand CS', product_id: demand?.id, generic_name: 'Cyzmic CS', generic_product_id: cyzmic?.id, approved_on: '2026-12-28' })
    .onConflict(knex.raw('(LOWER(product_name), LOWER(generic_name))')).ignore();
}

async function switchOff(knex, { generic, product: name, forPrice }) {
  const pairs = await knex('approved_product_generics').where({ generic_name: generic, active: true }).update({ active: false, off_for_price: forPrice, updated_at: knex.fn.now() }).returning(['id', 'product_name']);
  for (const { id, product_name: brand } of pairs) await audit(knex, 'pair_off', 'approved_product_generics', id, { brand, generic, forPrice });
  const product = name && await productNamed(knex, name);
  // One that is in stock is used up first.
  const off = product && await knex('products_catalog').where({ id: product.id }).whereRaw('COALESCE(inventory_on_hand, 0) <= 0').update({ active: false, updated_at: knex.fn.now() });
  if (off) await audit(knex, 'product_off', 'products_catalog', product.id, { product: product.name, before: { active: true } });
}

exports.up = async function up(knex) {
  await setPrices(knex);
  await linkPairs(knex);
  for (const entry of SWITCHED_OFF) await switchOff(knex, entry);
};

exports.down = async function down() {};

exports.BRAND_PRICES = BRAND_PRICES;
