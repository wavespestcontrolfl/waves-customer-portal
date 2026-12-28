/**
 * Owner 2026-12-28: bed bug visits spray Crossfire alone (server/config/protocols.json). Antapex is the same insecticide class, so it
 * leaves the service's default products and the Product usage list; Crossfire takes over its quart off the bed.
 *   services.default_products of bed_bug_treatment: Crossfire and Antapex -> Crossfire.
 *   Product usage "Bed Bug Treatment", per bedroom: Crossfire 3.2 fl oz and Antapex 5 g (1 quart each) -> Crossfire 6.5 fl oz (2 quarts).
 *
 * Cost list only: no customer price reads it. Each is changed only while it is exactly what a migration wrote, so an office edit stays.
 * Rates, stock and past visits are not touched. down() is a documented no-op: the rows are office-editable. The audit_log events hold
 * what was there before.
 */
const TAG = 'migration:20261228100000';
const LOG = '[20261228100000]';
const CROSSFIRE = 'MGK Crossfire Bed Bug Concentrate';
const ANTAPEX = 'Atticus Antapex WSG';
const SERVICE_KEY = 'bed_bug_treatment';
const USAGE_TYPE = 'Bed Bug Treatment';
const LIST_BEFORE = [CROSSFIRE, ANTAPEX];
const LIST_AFTER = [CROSSFIRE];
// [product, amount, unit, amount per 1,000 sq ft, main product, note], as 20261222060000 wrote them.
const USAGE_BEFORE = [
  [CROSSFIRE, 3.2, 'fl_oz', null, true, 'Per bedroom: 1 quart mixed at 13 fl oz per gallon, covers 250 sq ft'],
  [ANTAPEX, 5, 'g', null, false, 'Per bedroom, off the bed only: 1 quart at 20 g per gallon'],
];
const USAGE_AFTER = { usage_amount: 6.5, notes: 'Per bedroom: 2 quarts mixed at 13 fl oz per gallon, 1 on the bed and 1 off it' };

const num = (value) => (value == null ? null : Number(value));
const key = (rows) => JSON.stringify(rows.map((row) => JSON.stringify(row)).sort());
const shape = (rows) => rows.map((r) => [r.name, num(r.usage_amount), r.usage_unit, num(r.usage_per_1000sf), r.is_primary === true, r.notes]);

const audit = (knex, step, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${step}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

async function changeServiceList(knex) {
  const [row] = await knex('services').where({ service_key: SERVICE_KEY, default_products: JSON.stringify(LIST_BEFORE) })
    .update({ default_products: JSON.stringify(LIST_AFTER), updated_at: knex.fn.now() }).returning('id');
  if (!row) return console.log(`${LOG} ${SERVICE_KEY}: not the list a migration wrote, kept`);
  return audit(knex, 'service_list', 'services', row.id, { service_key: SERVICE_KEY, before: LIST_BEFORE, after: LIST_AFTER });
}

const readUsage = (knex) => knex('service_product_usage as spu').join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', USAGE_TYPE).select('spu.*', 'pc.name');

async function changeUsage(knex) {
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const before = await readUsage(knex);
  if (key(shape(before)) !== key(USAGE_BEFORE)) return console.log(`${LOG} ${USAGE_TYPE}: not the list a migration wrote, kept`);
  const idOf = (name) => before.find((row) => row.name === name).id;
  await knex('service_product_usage').where({ id: idOf(ANTAPEX) }).del();
  await knex('service_product_usage').where({ id: idOf(CROSSFIRE) }).update({ ...USAGE_AFTER, updated_at: knex.fn.now() });
  return audit(knex, 'usage', 'service_product_usage', idOf(CROSSFIRE), { service_type: USAGE_TYPE, before, after: await readUsage(knex) });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('services')) await changeServiceList(knex);
  if (await knex.schema.hasTable('service_product_usage')) await changeUsage(knex);
};

// Documented no-op: see the header.
exports.down = async function down() {};
