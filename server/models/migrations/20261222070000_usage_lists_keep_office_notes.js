/**
 * 20261222050000 and 20261222060000 replaced a Product usage list when its products and amounts were the ones a migration wrote,
 * without looking at the notes. Notes are office-editable and can hold costing tags, so a list whose notes the office had changed
 * should have been kept. Those files are pushed and cannot change; this one runs in the same deploy, right after them.
 *
 * From their audit events: a replaced list with a note no migration wrote goes back exactly as it was, unless its rows changed since.
 * Each list put back gets an audit_log event and a log line. down() is a documented no-op: the rows are office-editable.
 */
const TAG = 'migration:20261222070000';
const LOG = '[20261222070000]';
const SOURCES = ['migration:20261222050000:usage', 'migration:20261222060000:usage'];

// Every note a migration wrote on the lists those two replaced.
const PEST_MIX = 'Regular pest visit mix (owner 2026-11-19). Taurus SC (0.03%, 1.6 fl oz per 4 gal) is on at most 4 visits a year, so only the Quarterly mapping carries it.';
const MIGRATION_NOTES = new Set([
  PEST_MIX,
  'Interior treatment',
  'Interior treatment (0.5 x 10 g label dose)',
  'Exterior perimeter band',
  'Exterior general pest perimeter band; use existing recurring pest pricing logic for customer price.',
  '[usage:max_base_or_per_1000] Standard barrier adulticide for monthly/seasonal mosquito programs.',
  'IGR added where breeding pressure exists.',
  '2-4 blocks per tamper-resistant station',
]);

const FIELDS = ['id', 'product_id', 'usage_unit', 'is_primary', 'notes'];
const AMOUNTS = ['usage_amount', 'usage_per_1000sf'];
const num = (value) => (value == null ? null : Number(value));
const key = (rows) => JSON.stringify(rows
  .map((row) => JSON.stringify([...FIELDS.map((f) => row[f] ?? null), ...AMOUNTS.map((f) => num(row[f]))]))
  .sort());
// The stored columns only: the audit events also hold the product's name.
const stored = ({ name, ...row }) => row;

async function putBack(knex, { service_type: serviceType, before, after }) {
  if (before.every((row) => row.notes == null || MIGRATION_NOTES.has(row.notes))) return;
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
  console.log(`${LOG} ${serviceType}: the office had edited its notes, list put back`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage')) || !(await knex.schema.hasTable('audit_log'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const events = await knex('audit_log').whereIn('action', SOURCES).select('metadata');
  for (const { metadata } of events) await putBack(knex, metadata);
};

// Documented no-op: see the header.
exports.down = async function down() {};
