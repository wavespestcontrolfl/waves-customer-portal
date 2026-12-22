/**
 * 20261222110000 replaced a Product usage list when its amounts and notes were the ones a migration wrote, without looking at the
 * product. The office can change only the product of a row (Termidor SC to Taurus SC), and such a list should have been kept. That
 * file is pushed and cannot change; this one runs in the same deploy, after it.
 *
 * From its audit events: a replaced list with a product no migration put under that note goes back exactly as it was, unless its rows
 * changed since. Each list put back gets an audit_log event and a log line. down() is a documented no-op: the rows are office-editable.
 */
const TAG = 'migration:20261222170000';
const LOG = '[20261222170000]';
const SOURCE = 'migration:20261222110000:usage';

// Start of each note a migration wrote -> the products migrations put under it. The seeds matched part of the catalog name, and the
// Talstar rows later moved to Talak and then to Crosscheck Plus, so these are patterns.
const PRODUCTS = [
  ['Localized foam drill', /termidor foam/i],
  ['Bora-Care accessible wood', /bora[- ]?care/i],
  ['Loaded station', /trelona/i],
  ['Liquid perimeter/trench-and-rod', /termidor sc/i],
  ['Pre-construction soil treatment', /termidor sc/i],
  ['Systemic insecticide', /dominion/i],
  ['Granular fungicide', /headway/i],
  ['Systemic drench', /ferti-?\s?lome/i],
  ['Contact insecticide', /talstar|bifen|talak|crosscheck/i],
  ['Trail-focused bait', /advion (ant|wdg)/i],
];
const migrationProduct = (row) => PRODUCTS.some(([note, product]) => String(row.notes).startsWith(note) && product.test(row.name));

const FIELDS = ['id', 'product_id', 'usage_unit', 'is_primary', 'notes'];
const AMOUNTS = ['usage_amount', 'usage_per_1000sf'];
const num = (value) => (value == null ? null : Number(value));
const key = (rows) => JSON.stringify(rows
  .map((row) => JSON.stringify([...FIELDS.map((f) => row[f] ?? null), ...AMOUNTS.map((f) => num(row[f]))]))
  .sort());
// The stored columns only: the audit events also hold the product's name.
const stored = ({ name, ...row }) => row;

async function putBack(knex, { service_type: serviceType, before, after }) {
  if (before.every(migrationProduct)) return;
  const current = await knex('service_product_usage').where({ service_type: serviceType });
  if (key(current) !== key(after)) {
    console.log(`${LOG} ${serviceType}: changed since, left as it is`);
    return;
  }
  if (after.length) await knex('service_product_usage').whereIn('id', after.map((row) => row.id)).del();
  await knex('service_product_usage').insert(before.map(stored));
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(before[0].id),
    metadata: { service_type: serviceType, before: after, after: before }, critical: true, trx: knex,
  });
  console.log(`${LOG} ${serviceType}: the office had changed its product, list put back`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage')) || !(await knex.schema.hasTable('audit_log'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const events = await knex('audit_log').where({ action: SOURCE }).select('metadata');
  for (const { metadata } of events) await putBack(knex, metadata);
};

// Documented no-op: see the header.
exports.down = async function down() {};
