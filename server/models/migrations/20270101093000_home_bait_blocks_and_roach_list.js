/**
 * Owner 2027-01-01, the amounts stored for one visit (Inventory > Product usage):
 *   Rodent Bait (homes): Tomcat Bromethalin, 4 blocks a station: "In bait blocks, it can be 4 or it can be up to 8. I think we just use 4."
 *     This replaces the 6 of 20261222060000 and the flat 448 g of Contrac. Commercial Rodent Bait (Contrac) is not touched.
 *   Cockroach Treatment and German Roach Cleanout: what is sprayed of the tank, not what is mixed. A gallon holds 30 g of Antapex and
 *     1 fl oz of regular Gentrol IGR (the label's one rate). Visit 1 sprays a quarter of it, 7.5 g and 0.25 fl oz. Visit 2 sprays half
 *     as much, 3.75 g of Antapex, and no Gentrol, as the card says. So Antapex has a row for every visit and one, once a job, for the
 *     first. Gel bait and glue boards are optional on the card, and Tekko Pro is the backup for Gentrol.
 *
 * Cost list only: no customer price reads this table. A list changes only while it holds exactly the amounts named here, so an office
 * edit stays and is logged. down() is a documented no-op: the rows are office-editable, and the audit_log events hold every row from before.
 */
const TAG = 'migration:20270101093000';
const LOG = '[20270101093000]';
const CONTRAC = 'Contrac Blox';
const TOMCAT = 'Tomcat Bait Chunx with Bromethalin';
const ANTAPEX = 'Atticus Antapex WSG';
const GENTROL = 'Gentrol IGR';

const ROACH_BEFORE = [[
  [ANTAPEX, 10, 'g'], ['Advion Evolution Cockroach Gel Bait', 1, 'tube'], ['JT Eaton Double Jeopardy Glue Board (72-pack)', 4, 'boards'], ['Tekko Pro IGR', 2, 'fl_oz'],
]];
const ROACH_NOW = [
  [ANTAPEX, 3.75, 'g', true, 'Every visit: 1/8 gallon sprayed at 30 g per gallon'],
  [ANTAPEX, 3.75, 'g', false, '[usage:once_per_package] Visit 1 sprays another 1/8 gallon: 1/4 gallon and 7.5 g in all'],
  [GENTROL, 0.25, 'fl_oz', false, '[usage:once_per_package] Visit 1 only, in the Antapex tank: 1/4 gallon sprayed at 1 fl oz per gallon'],
];
// `from`: every list that may be replaced, as [product, amount, unit].
const CHANGES = [
  { serviceType: 'Rodent Bait', from: [[[CONTRAC, 448, 'g']], [[CONTRAC, 4, 'blocks']], [[TOMCAT, 6, 'blocks']]], to: [[TOMCAT, 4, 'blocks', true, 'Homes: per station']] },
  { serviceType: 'Cockroach Treatment', from: ROACH_BEFORE, to: ROACH_NOW },
  { serviceType: 'German Roach Cleanout', from: ROACH_BEFORE, to: ROACH_NOW },
];

const key = (list) => JSON.stringify(list.map((row) => JSON.stringify(row)).sort());

const read = (knex, serviceType) => knex('service_product_usage as spu').join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType).select('spu.*', 'pc.name');

/** name -> id, or null when a product has no active row or several. */
async function activeProducts(knex, names) {
  const rows = await knex('products_catalog').whereIn('name', names).where({ active: true }).select('id', 'name');
  const ids = new Map(rows.map((row) => [row.name, row.id]));
  return rows.length === names.length && ids.size === names.length ? ids : null;
}

async function change(knex, { serviceType, from, to }) {
  const before = await read(knex, serviceType);
  const held = key(before.map((row) => [row.name, Number(row.usage_amount), row.usage_unit]));
  const products = from.some((list) => key(list) === held) && await activeProducts(knex, [...new Set(to.map(([name]) => name))]);
  if (!products) {
    console.log(`${LOG} ${serviceType}: not a list this changes, or a product has no single active row. Kept`);
    return;
  }
  await knex('service_product_usage').whereIn('id', before.map(({ id }) => id)).del();
  await knex('service_product_usage').insert(to.map(([name, amount, unit, primary, notes]) => ({
    service_type: serviceType, product_id: products.get(name), usage_amount: amount, usage_unit: unit, is_primary: primary, notes,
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
