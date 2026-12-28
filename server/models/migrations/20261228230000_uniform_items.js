/**
 * The technician uniform in Inventory (owner 2026-12-28: "these are the official Waves pants" for techs, "also belt", "also shirt",
 * "scope out if there's a better price", "add vendors if we need to", "update the inventory with all the specs").
 *
 * - His counts: 8 pairs of pants, all 36 x 34 (waist by inseam), 3 polo shirts, 1 belt. The logo patches are not counted yet.
 * - The shirt to reorder is Port Authority K110LS, with the flat knit collar he wants, not K540LS with the silky one.
 * - Jiffy (code 29) is where he bought the shirts. WebstaurantStore (code 30) sells the same K110LS, Rich Red, L for less.
 *   Both prices were read on the sellers' pages on 2026-12-28. Delivery is worked out at checkout, so it stays blank.
 * - Pants and belt get no price: Costco and Amazon would not show one, and a price tracker or resale listing is not a store price.
 *   Pants specs are from Costco's listing, belt specs from Amazon's.
 * - Category "supplies" keeps the items out of treatment lists, reports and recaps. Nothing here orders anything.
 *
 * Our item already on the list (`same`) keeps every value it has; only its blanks are filled. Something that only looks like it
 * (`like`), or is switched off, is logged and left alone. A price is added only where that vendor has none.
 * down() is a no-op: the rows can hold stock, orders or edits by then, and audit_log holds what was written.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228230000_uniform_items';
const VENDORS = [
  {
    name: 'Jiffy', code: 29, website: 'https://www.jiffy.com',
    notes: 'Blank clothing. Its shipping page says free delivery from $59; the shirt page also says $79, so check the cart.',
  },
  {
    name: 'WebstaurantStore', code: 30, website: 'https://www.webstaurantstore.com',
    notes: 'Delivery cost shows at checkout. Free delivery needs the paid Plus plan.',
  },
];
const SHIRT = 'Waves uniform polo shirt, long sleeve, Rich Red, L, with logo (Port Authority K110LS)';
const ITEMS = [
  {
    row: {
      name: 'Waves uniform pants, black, 36 x 34 (Modern Ambition 5-Pocket)', manufacturer: 'Modern Ambition', container_size: '1 pair', sku: '1863714',
      label_source_note: 'Official technician pants. 57% recycled polyester, 43% stretch polyester (Elasterell-P). Zip coin pocket, belt loops, gusset. '
        + 'Waist 30 to 42 in even sizes, inseam 29, 30, 32 or 34. Sold at Costco: label says item 1863714, costco.com says 1884244.',
    },
    count: 8, same: 'modern ambition', like: 'uniform (pants|trousers)',
  },
  {
    row: {
      name: 'Waves uniform belt, blue (JUKMO Tactical Belt)', manufacturer: 'JUKMO', container_size: '1 belt',
      label_source_note: '1.5 in nylon web, metal quick-release buckle. Small fits waist 30 to 36 in (45 in long), Medium 36 to 42 in (49 in long). '
        + 'Bought on Amazon, October 16, 2025. Check the size before reordering.',
    },
    count: 1, same: 'jukmo', like: '(uniform|tactical|work) belt',
  },
  {
    row: {
      name: SHIRT, manufacturer: 'Port Authority', container_size: '1 shirt', sku: 'K110LS',
      label_source_note: 'Dry Zone UV Micro-Mesh. 4.5 oz, 100% polyester pique, UPF 30. Flat knit collar, 3 buttons, side vents, no neck tag. '
        + 'Sold blank; the Waves patch is ironed on. Not K540LS, Silk Touch: its collar is the silky kind.',
    },
    count: 3, same: 'k110ls', like: '\\mpolo\\M|uniform shirt\\M',
  },
  {
    row: {
      name: 'Waves logo patches for uniform shirts', container_size: '1 patch',
      label_source_note: 'Iron-on. They go on the chest of the red polo shirts.',
    },
    // Not the word "patch" alone: lawn products are named for large patch and brown patch.
    count: null, same: 'waves.*\\mpatch(es)?\\M', like: '(logo|uniform|shirt|iron.?on|embroidered).*\\mpatch(es)?\\M',
  },
];
const SHIRT_PRICES = [
  { vendorCode: 29, price: 18.78, sku: 'K110LS', url: 'https://www.jiffy.com/portauthority-K110LS.html', stock: 'unknown' },
  {
    vendorCode: 30, price: 15.95, sku: '39B1394444', stock: 'in_stock',
    url: 'https://www.webstaurantstore.com/port-authority-k110ls-dry-zone-unisex-rich-red-long-sleeve-uv-moisture-wicking-polo-shirt-polyester-large/39B1394444.html',
  },
];

const audit = (knex, action, type, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: type, resource_id: String(id),
  metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
});

async function ensureVendor(knex, vendor) {
  const rows = await knex('vendors').where({ code: vendor.code }).orWhereRaw('LOWER(name) = LOWER(?)', [vendor.name]).select('id', 'name', 'code');
  const clash = rows.find((row) => row.name.toLowerCase() !== vendor.name.toLowerCase() || (row.code != null && row.code !== vendor.code));
  if (clash) throw new Error(`vendors row "${clash.name}" (code ${clash.code}) clashes with ${vendor.name}, code ${vendor.code} (.claude/vendor-codes.md)`);
  const [named] = rows;
  if (named?.code === vendor.code) return;
  const [row] = named
    ? await knex('vendors').where({ id: named.id }).update({ code: vendor.code }).returning('id')
    : await knex('vendors').insert({ ...vendor, type: 'online', active: true, price_scraping_enabled: false, scraping_priority: 'skip' }).returning('id');
  await audit(knex, named ? 'vendor_coded' : 'vendor_added', 'vendor', row.id, { name: vendor.name, code: vendor.code });
}

const recordCount = (knex, id, count) => knex('product_inventory_movements').insert({
  product_id: id, movement_type: 'correction', quantity: count, unit: 'each', stock_before: null, stock_after: count,
  metadata: { source: 'owner_count_via_claude', reason: `Physical count by the owner: ${count}`, setTotal: count, delta: count },
});

async function addItem(knex, { row, count }) {
  const [{ id }] = await knex('products_catalog').insert({
    ...row, inventory_on_hand: count, category: 'supplies', inventory_unit: 'each', default_unit: 'each', active: true, needs_pricing: true,
    customer_visibility: 'internal_only',
  }).returning('id');
  if (count != null) await recordCount(knex, id, count);
  await audit(knex, 'added', 'products_catalog', id, { name: row.name, count });
  return id;
}

async function fillBlanks(knex, listed, { row, count }) {
  const { name: _kept, ...facts } = row;
  const after = Object.fromEntries(Object.entries(facts).filter(([column]) => !listed[column]));
  const uncounted = count != null && listed.inventory_on_hand == null && (listed.inventory_unit || 'each') === 'each';
  if (uncounted) Object.assign(after, { inventory_on_hand: count, inventory_unit: 'each' });
  if (!Object.keys(after).length) return listed.id;
  await knex('products_catalog').where({ id: listed.id }).update({ ...after, updated_at: knex.fn.now() });
  if (uncounted) await recordCount(knex, listed.id, count);
  const before = Object.fromEntries(Object.keys(after).map((column) => [column, listed[column]]));
  await audit(knex, 'blanks_filled', 'products_catalog', listed.id, { name: listed.name, before, after });
  return listed.id;
}

// The item's row, added or already ours; null when it was left alone.
async function ensureItem(knex, item) {
  const listed = await knex('products_catalog').whereRaw('(name ~* ? OR name ~* ?)', [item.same, item.like]).orderBy('id').forUpdate()
    .select('*', knex.raw('name ~* ? as ours', [item.same]));
  if (!listed.length) return addItem(knex, item);
  const ours = listed.filter((row) => row.ours);
  if (ours.length === 1 && ours[0].active) return fillBlanks(knex, ours[0], item);
  console.warn(`[${MIGRATION}] ${item.row.name}: left alone, already listed as ${listed.map((row) => `"${row.name}"`).join(', ')}`);
  return null;
}

// The columns the Inventory price form writes.
async function addShirtPrice(knex, productId, { vendorCode, price, sku, url, stock }) {
  const vendor = await knex('vendors').where({ code: vendorCode, active: true }).first('id', 'name');
  if (!vendor || await knex('vendor_pricing').where({ product_id: productId, vendor_id: vendor.id }).first('id')) return false;
  const quantity = '1 shirt';
  const [row] = await knex('vendor_pricing').insert({
    product_id: productId, vendor_id: vendor.id, price, price_amount: price, landed_cost: price, currency: 'USD', quantity, vendor_sku: sku, vendor_product_url: url,
    price_type: 'manual', source_type: 'manual', source_confidence: 0.75, price_confidence: 0.8, availability: stock === 'unknown' ? null : stock,
    availability_status: stock, approval_status: 'approved', is_active: true, last_checked_at: knex.fn.now(),
  }).returning('id');
  await knex('price_history').insert({ product_id: productId, vendor_id: vendor.id, price, quantity, source: 'manual' });
  await audit(knex, 'price_added', 'vendor_pricing', row.id, { product: SHIRT, vendor: vendor.name, url, price, quantity });
  return true;
}

async function priceShirt(knex, productId) {
  // The price form takes this lock before it reads or writes a product's prices.
  await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(productId)]);
  let added = false;
  for (const listing of SHIRT_PRICES) added = await addShirtPrice(knex, productId, listing) || added;
  if (added) await require('../../routes/admin-inventory').recalcBestPrice(productId, knex);
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'vendors', 'vendor_pricing', 'price_history', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const vendor of VENDORS) await ensureVendor(knex, vendor);
  for (const item of ITEMS) {
    const id = await ensureItem(knex, item);
    if (id && item.row.name === SHIRT) await priceShirt(knex, id);
  }
};

exports.down = async function down() {};
