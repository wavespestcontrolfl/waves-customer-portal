/**
 * 20261223050000 lowered the pest cost lists when their products and amounts were the ones a migration wrote, without looking at the
 * notes or the main product mark. The office can edit both, and such a list should have been kept. That file is pushed and cannot
 * change; this one runs in the same deploy, after it.
 *
 * From its audit events: a list with a note or a mark no migration wrote goes back exactly as it was, unless its rows changed since.
 * Each list put back gets an audit_log event and a log line. down() is a documented no-op: the rows are office-editable.
 */
const TAG = 'migration:20261224120000';
const LOG = '[20261224120000]';
const SOURCE = 'migration:20261223050000:usage';

const EVERY_VISIT_NOTE = 'Regular pest visit (owner 2026-12-22): Crosscheck 2.5 fl oz + Surfactant 0.25 fl oz + Antapex 1 g. Taurus SC is on Quarterly only.';
const NOTE = {
  'Quarterly Pest Control': 'Regular quarterly pest COGS recipe (owner 2026-12-21): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 1 g + Surfactant 0.25 fl oz.',
  'Bi-Monthly Pest Control': EVERY_VISIT_NOTE,
  'Monthly Pest Control': EVERY_VISIT_NOTE,
};
const SURFACTANT = 'LESCO 90/10 Nonionic Surfactant';
const migrationWrote = (serviceType) => (row) => row.notes === NOTE[serviceType] && row.is_primary === (row.name !== SURFACTANT);

const num = (value) => (value == null ? null : Number(value));
const key = (rows) => JSON.stringify(rows
  .map((r) => JSON.stringify([r.id, r.product_id, r.usage_unit, r.is_primary, r.notes ?? null, num(r.usage_amount), num(r.usage_per_1000sf)]))
  .sort());

async function putBack(knex, { service_type: serviceType, before, after }) {
  if (before.every(migrationWrote(serviceType))) return;
  const current = await knex('service_product_usage').where({ service_type: serviceType });
  if (key(current) !== key(after)) {
    console.log(`${LOG} ${serviceType}: changed since, left as it is`);
    return;
  }
  for (const { id, usage_amount, notes, updated_at } of before) {
    await knex('service_product_usage').where({ id }).update({ usage_amount, notes, updated_at });
  }
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(before[0].id),
    metadata: { service_type: serviceType, before: after, after: before }, critical: true, trx: knex,
  });
  console.log(`${LOG} ${serviceType}: the office had edited it, list put back`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage')) || !(await knex.schema.hasTable('audit_log'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  const events = await knex('audit_log').where({ action: SOURCE }).select('metadata');
  for (const { metadata } of events) await putBack(knex, metadata);
};

// Documented no-op: see the header.
exports.down = async function down() {};
