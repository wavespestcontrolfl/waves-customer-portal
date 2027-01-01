/**
 * Bed weed control is sold again, with Stonewall 0.43% 0-0-8 and the owner's own prices (owner 2027-01-01: "Yes." to $99, $129 and $169
 * added to another visit, $149, $179 and $219 on its own trip).
 *
 *   1. PRICE: pricing_config gets the six prices, and the material cost goes from $10.32 (Snapshot) to $1.96 per 1,000 sq ft.
 *   2. PROTOCOL: its title and goal, and the row: Stonewall at 4 lb, twice in 12 months, 16 weeks apart.
 *   3. SERVICE ROW: its name (on the tax list too), prices and staff note.
 *
 * Each row moves only while it still holds the old value; what it held is in pricing_config_audit or lawn_protocol_audit_log.
 * down() is a documented no-op: these rows are admin-editable, and a rollback must not undo the office's edits.
 */
const TAG = 'migration:20270101130000';
const REASON = 'Bed weed control is sold with Stonewall 0.43% 0-0-8 at the owner\'s prices (owner 2027-01-01)';
const SERVICE_KEY = 'area_addon_bed_pre_emergent';
const CONFIG_KEY = 'area_addon_pricing';
const OLD_PRODUCT = 'Snapshot 2.5TG';
const OLD_MATERIAL = 10.32;
const NEW_PRICING = { materialPer1000: 1.96, ownVisitPrices: [149, 179, 219], addedPrices: [99, 129, 169] };
const LIMIT = { maxApplications: 2, windowMonths: 12, minDaysApart: 112 };
const RATE = 4;
const OLD_WINDOW = { title: 'Bed pre-emergent (one-time add-on)' };
const WINDOW = { title: 'Bed weeds (one-time)', goal: 'Spray the weeds that are up, then one round of granules that stop new ones.' };
const PRODUCT_NAME = 'LESCO Stonewall 0.43% 0-0-8 AM 2.72% S 2% Cl SOP Pre-Emergent Mini Granular Herbicide Plus Fertilizer';

const SERVICE = {
  name: 'One-Time Bed Weed Control',
  base_price: 149,
  price_range_min: 99,
  price_range_max: 219,
  internal_notes: 'Stonewall 0.43% 0-0-8 at 4 lb/1,000 sq ft. Label 349 lb/acre a calendar year: 2 applications in 12 months, at least 112 days apart. It does not kill weeds that are already up. Version 1 sells one application per estimate; a second is a new estimate.',
};

const parse = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

const record = (knex, key, from, to) => knex('pricing_config_audit').insert({
  config_key: key, old_value: JSON.stringify(from), new_value: JSON.stringify(to), changed_by: TAG, reason: REASON,
});

async function movePrice(knex) {
  const row = await knex('pricing_config').where({ config_key: CONFIG_KEY }).forUpdate().first('data');
  const data = row && parse(row.data);
  const item = data?.items?.bed_pre_emergent;
  if (!item) return;
  if (item.materialPer1000 !== OLD_MATERIAL) { console.warn(`[${TAG}] bed material cost left at ${item.materialPer1000}`); return; }
  const next = { ...data, items: { ...data.items, bed_pre_emergent: { ...item, ...NEW_PRICING } } };
  await record(knex, CONFIG_KEY, data, next);
  await knex('pricing_config').where({ config_key: CONFIG_KEY }).update({ data: JSON.stringify(next), updated_at: knex.fn.now() });
  const was = { bed_pre_emergent: { materialPer1000: OLD_MATERIAL, maxPerYear: 4, minDaysApart: 60 } };
  const now = { bed_pre_emergent: { ...NEW_PRICING, maxPerYear: LIMIT.maxApplications, minDaysApart: LIMIT.minDaysApart } };
  await knex('pricing_changelog').insert({
    version_from: 'v4.9', version_to: 'v4.9', changed_by: TAG, category: 'rule', summary: REASON, affected_services: JSON.stringify(['area_addon', SERVICE_KEY]),
    before_value: JSON.stringify(was), after_value: JSON.stringify(now),
    rationale: 'Owner 2027-01-01: bed weeds are their own service at $99, $129 and $169 added to another visit, $149, $179 and $219 on its own trip. Stonewall is $24.39 a 50 lb bag at 4 lb per 1,000 sq ft.',
  });
}

async function moveProtocolRows(knex) {
  await knex('lawn_protocol_windows').where({ window_key: SERVICE_KEY, title: OLD_WINDOW.title }).update({ ...WINDOW, updated_at: knex.fn.now() });
  const product = await knex('products_catalog').where({ name: PRODUCT_NAME }).first('id');
  if (!product) { console.warn(`[${TAG}] ${PRODUCT_NAME} is not in the catalog, protocol row left alone`); return; }
  const rows = await knex('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': SERVICE_KEY, 'p.product_name': OLD_PRODUCT })
    .select('p.id', 'p.product_id', 'p.product_name', 'p.rate_per_1000', 'p.annual_counter', 'w.lawn_protocol_id').forUpdate('p');
  for (const { id, lawn_protocol_id: protocolId, ...before } of rows) {
    const after = { product_id: product.id, product_name: PRODUCT_NAME, rate_per_1000: RATE, annual_counter: LIMIT };
    await knex('lawn_protocol_products').where({ id }).update({ ...after, annual_counter: JSON.stringify(LIMIT), updated_at: knex.fn.now() });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId, actor_name: 'migration 20270101130000', entity_type: 'product', entity_id: id, action: 'bed_weeds_stonewall',
      changed_fields: JSON.stringify(Object.keys(after)), before_snapshot: JSON.stringify({ ...before, annual_counter: parse(before.annual_counter) }),
      after_snapshot: JSON.stringify(after), metadata: JSON.stringify({ migration: TAG }),
    });
  }
}

async function moveService(knex) {
  const row = await knex('services').where({ service_key: SERVICE_KEY }).forUpdate().first('id', ...Object.keys(SERVICE));
  if (!row) return;
  const { id, ...before } = row;
  if (!String(before.internal_notes || '').startsWith(OLD_PRODUCT)) { console.warn(`[${TAG}] ${SERVICE_KEY} left as the office wrote it`); return; }
  await record(knex, `service:${SERVICE_KEY}`, before, SERVICE);
  await knex('services').where({ id }).update({ ...SERVICE, updated_at: knex.fn.now() });
  await knex('service_taxability').where({ service_key: SERVICE_KEY, service_label: before.name }).update({ service_label: SERVICE.name });
}

exports.up = async function up(knex) {
  await movePrice(knex);
  await moveProtocolRows(knex);
  await moveService(knex);
};

exports.down = async function down() {};

Object.assign(exports, { PRODUCT_NAME, RATE, WINDOW, SERVICE_KEY, SERVICE, LIMIT, NEW_PRICING });
