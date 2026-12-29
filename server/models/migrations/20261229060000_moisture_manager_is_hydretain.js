/**
 * LESCO Moisture Manager is Hydretain ES Plus under LESCO's name: its safety sheet says so, and both rows are SiteOne 080-8035.
 * Owner 2026-12-29, asked to combine them: "Okay, fix them." The same day he counted what is on the shelf.
 *
 * 1. Counts: Southern Ag Copper 12 fl oz left (it stays switched off), Blindside none. Skipped when stock moved since he counted.
 * 2. Hydretain Liquid stays, because the lawn protocol uses it and every name for the product already points to it. It takes the full jug
 *    (320 fl oz) and reads "Moisture Manager (Hydretain)". The LESCO row points at it through merged_into_id, so past visits keep
 *    the product they logged. With any doubt nothing is merged or moved, and the reasons are logged and audited.
 * down() is a no-op: stock may have moved by then, and the audit rows hold the values from before.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');

const MIGRATION = '20261229060000_moisture_manager_is_hydretain';
const COUNTED_AT = '2026-12-29T04:50:00.000Z';
const COUNTS = [
  { name: 'Southern Ag Copper Fungicide 27.15%', count: 12, unit: 'fl_oz' },
  { name: 'Blindside Herbicide', count: 0, unit: 'lb' },
];
const KEEP = 'Hydretain Liquid';
const MERGE = 'LESCO Moisture Manager';
const SHORT_NAME = 'Moisture Manager (Hydretain)';
const JUG = 320;

// Whatever still lives on the LESCO row and would drop out of sight with it.
const LEFT_ON_ROW = [
  ['an open order', 'product_restock_requests', (q) => q.whereIn('status', ['open', 'ordered'])],
  ['a price waiting for approval', 'price_approvals', (q) => q.where({ status: 'pending' })],
  ['a vendor price waiting for approval', 'price_approval_events', (q) => q.where({ approval_status: 'pending' })],
  ['a service that uses it', 'service_product_usage', () => {}],
  ['a protocol that uses it', 'protocol_template_products', () => {}],
  ['a lawn protocol that uses it', 'lawn_protocol_products', () => {}],
];

const named = (knex, name) => knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).orderBy('id').forUpdate();
const onHand = (product) => (product.inventory_on_hand == null ? null : Number(product.inventory_on_hand));
const audit = (knex, action, product, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'products_catalog', resource_id: String(product.id),
  metadata: { product: product.name, ...metadata }, critical: true, trx: knex,
});

async function setStock(knex, product, after, reason) {
  const before = onHand(product);
  const change = Number((after - (before || 0)).toFixed(4));
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: after, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit: product.inventory_unit, stock_before: before, stock_after: after,
    metadata: { source: 'owner_count_via_claude', reason, setTotal: after, delta: change, countedAt: COUNTED_AT },
  });
  await audit(knex, 'count', product, { before, after, unit: product.inventory_unit, reason });
}

// A truck count or a transfer between trucks does not move the company's stock.
const movedSince = (knex, product) => knex('product_inventory_movements').where({ product_id: product.id })
  .where('created_at', '>=', COUNTED_AT).whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');

async function setCount(knex, { name, count, unit }) {
  const rows = await named(knex, name);
  const [product] = rows;
  if (rows.length !== 1 || product.inventory_unit !== unit || await movedSince(knex, product)) {
    console.warn(`[${MIGRATION}] ${name}: count not set (${rows.length} rows, or another unit, or stock moved since)`);
    return;
  }
  if (onHand(product) !== count) await setStock(knex, product, count, 'Physical count by the owner');
}

async function problemsWith(knex, keep, row) {
  const problems = [];
  if (keep.active === false) problems.push('the kept product is inactive');
  if (onHand(keep)) problems.push(`the kept product already has stock: ${onHand(keep)}`);
  if (onHand(row) !== JUG || [keep, row].some((p) => p.inventory_unit !== 'fl_oz')) problems.push(`stock is not the ${JUG} fl oz he confirmed`);
  if (await movedSince(knex, row)) problems.push('stock moved since he counted');
  for (const [label, table, only] of LEFT_ON_ROW) {
    if (await knex(table).where({ product_id: row.id }).modify(only).first('id')) problems.push(label);
  }
  const usable = (id) => eligibleVendorPricing(knex('vendor_pricing').where({ product_id: id }));
  if (await usable(row.id).whereNotIn('vendor_id', usable(keep.id).select('vendor_id')).first('id')) {
    problems.push('a vendor price the kept product does not have');
  }
  return problems;
}

async function nameKept(knex, keep) {
  if (keep.display_name) return;
  const taken = await knex('products_catalog').whereNot({ id: keep.id })
    .whereRaw('LOWER(?) IN (LOWER(name), LOWER(display_name))', [SHORT_NAME]).first('id');
  if (!taken) await knex('products_catalog').where({ id: keep.id }).update({ display_name: SHORT_NAME });
}

async function merge(knex) {
  const kept = await named(knex, KEEP);
  const rows = await named(knex, MERGE);
  if (!rows.length || (rows.length === 1 && rows[0].merged_into_id)) return;
  const [keep] = kept;
  const [row] = rows;
  const problems = kept.length === 1 && rows.length === 1
    ? await problemsWith(knex, keep, row) : [`${kept.length} products named "${KEEP}" and ${rows.length} named "${MERGE}"`];
  if (!problems.length) {
    await setStock(knex, row, 0, `Same product as ${KEEP}; its stock moved there`);
    await setStock(knex, keep, JUG, `Same product as ${MERGE}; the full jug the owner counted moved here`);
    await knex('products_catalog').where({ id: row.id }).update({ merged_into_id: keep.id, active: false });
    await nameKept(knex, keep);
  }
  await audit(knex, problems.length ? 'left' : 'merged', row, { kept: KEEP, keptId: keep?.id || null, wasActive: row.active, problems });
  console.info(`[${MIGRATION}] ${MERGE}: ${problems.length ? `left alone (${problems.join('; ')})` : `merged into ${KEEP}`}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  for (const count of COUNTS) await setCount(knex, count);
  await merge(knex);
};

exports.down = async function down() {};
