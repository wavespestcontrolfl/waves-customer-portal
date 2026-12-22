/**
 * Owner 2026-12-22: the Product usage page must match the current protocols (server/config/protocols.json), at label rates and the
 * sprayer each job uses.
 *   Mosquito barrier: Suspend PolyZone 3.3 fl oz, with Tekko Pro IGR 3 fl oz. One 3-gal Invatech batch at the card's 1.1 and 1 fl oz
 *     per gallon covers 4,500 sq ft of foliage. A flat amount: the readers multiply a per-1,000 rate by the whole lot, not by foliage.
 *   Rodent Bait (homes): Tomcat Bromethalin, 6 blocks a station. The owner uses 8; the label (EPA 12455-132) stops at 6 for rats.
 *   Commercial Rodent Bait (new): Contrac, 8 blocks a station (label 12455-79: 3 to 16). Its own type, so a home is not costed for both.
 *   Bed Bug Treatment (new): per bedroom, B&G: Crossfire 3.2 fl oz (1 quart, 250 sq ft) and Antapex 5 g off the bed (1 quart at 20 g/gal).
 *
 * Cost list only: no customer price reads this table. A type changes only while its rows are exactly ones a migration wrote, or it
 * has none, so an office edit stays; a type that is kept is logged. A type whose product has no single active row is also kept.
 * down() is a documented no-op: the rows are office-editable. The audit_log events hold every row from before.
 */
const TAG = 'migration:20261222060000';
const LOG = '[20261222060000]';
const POLYZONE = 'Suspend Polyzone';
const TEKKO = 'Tekko Pro IGR';
const TOMCAT = 'Tomcat Bait Chunx with Bromethalin';
const CONTRAC = 'Contrac Blox';
const CROSSFIRE = 'MGK Crossfire Bed Bug Concentrate';
const ANTAPEX = 'Atticus Antapex WSG';
const CROSSCHECK = 'LESCO Crosscheck Plus';

// Rows are [product, amount, unit, amount per 1,000 sq ft, main product]; `to` rows add the note.
const CHANGES = [
  {
    serviceType: 'Mosquito Treatment - Essential Barrier', from: [[CROSSCHECK, 3, 'oz', 0.5, true]],
    to: [[POLYZONE, 3.3, 'fl_oz', null, true, 'Mist blower, 3 gal over 4,500 sq ft of foliage: 1.1 fl oz per gallon']],
  },
  {
    serviceType: 'Mosquito Treatment - IGR', from: [[TEKKO, 1, 'oz', null, false]],
    to: [[TEKKO, 3, 'fl_oz', null, false, 'Same 3-gal tank as the PolyZone: 1 fl oz per gallon']],
  },
  {
    serviceType: 'Rodent Bait', from: [[CONTRAC, 4, 'blocks', null, true]],
    to: [[TOMCAT, 6, 'blocks', null, true, 'Homes: per station. Label maximum for rats is 6']],
  },
  {
    serviceType: 'Commercial Rodent Bait', from: [],
    to: [[CONTRAC, 8, 'blocks', null, true, 'Commercial sites only: per station']],
  },
  {
    serviceType: 'Bed Bug Treatment', from: [],
    to: [
      [CROSSFIRE, 3.2, 'fl_oz', null, true, 'Per bedroom: 1 quart mixed at 13 fl oz per gallon, covers 250 sq ft'],
      [ANTAPEX, 5, 'g', null, false, 'Per bedroom, off the bed only: 1 quart at 20 g per gallon'],
    ],
  },
];

const num = (value) => (value == null ? null : Number(value));
const key = (list) => JSON.stringify(list.map((row) => JSON.stringify(row)).sort());
const shape = (rows) => rows.map((r) => [r.name, num(r.usage_amount), r.usage_unit, num(r.usage_per_1000sf), r.is_primary === true]);

const read = (knex, serviceType) => knex('service_product_usage as spu')
  .join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType)
  .select('spu.*', 'pc.name');

// name -> id of each product's one active row, or null when a name has none or several.
async function activeProducts(knex, names) {
  const rows = await knex('products_catalog').whereIn('name', names).where({ active: true }).select('id', 'name');
  const ids = new Map(rows.map((r) => [r.name, r.id]));
  return rows.length === names.length && ids.size === names.length ? ids : null;
}

async function change(knex, { serviceType, from, to }) {
  const before = await read(knex, serviceType);
  if (key(from) !== key(shape(before))) {
    console.log(`${LOG} ${serviceType}: not the list a migration wrote, kept`);
    return;
  }
  const products = await activeProducts(knex, to.map(([name]) => name));
  if (!products) {
    console.log(`${LOG} ${serviceType}: not exactly one active row for each product, kept`);
    return;
  }
  if (before.length) await knex('service_product_usage').whereIn('id', before.map((r) => r.id)).del();
  await knex('service_product_usage').insert(to.map(([name, amount, unit, per1000, primary, notes]) => ({
    service_type: serviceType, product_id: products.get(name), usage_amount: amount, usage_unit: unit,
    usage_per_1000sf: per1000, is_primary: primary, notes,
  })));
  const after = await read(knex, serviceType);
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(after[0].id),
    metadata: { service_type: serviceType, before, after }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const item of CHANGES) await change(knex, item);
};

// Documented no-op: see the header.
exports.down = async function down() {};
