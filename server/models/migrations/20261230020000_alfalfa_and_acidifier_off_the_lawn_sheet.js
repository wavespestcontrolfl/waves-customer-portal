/**
 * Espoma Organic Alfalfa Meal and Espoma Organic Soil Acidifier leave the lawn sheet's product list (owner 2026-12-30: "The alfalfa and
 * the organic soil acidifier, not related to fertilizer", then yes to taking both off the lawn sheet). Both rows stay active, with their
 * count, price and history.
 *
 * The sheet lists products tagged "lawn", and untagged soil products by their category. So "lawn" comes off the alfalfa, and the untagged
 * acidifier gets an empty tag list, as Talak has. Any other tag stays.
 *
 * The write is guarded by the value read, so a concurrent edit is never overwritten. One audit_log row per catalog row written, with before
 * and after. With no audit_log table or no service_lines column nothing is written. Down is a documented no-op (waves-db: a data fill never
 * reverts on rollback); the audit rows keep every before value.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261230020000_alfalfa_and_acidifier_off_the_lawn_sheet';
// By the start of the catalog name: the alfalfa's ends in its analysis.
const PRODUCTS = ['Espoma Organic Alfalfa Meal', 'Espoma Organic Soil Acidifier'];

// pg hands jsonb back parsed; a json string is read the same way. Null is a row nobody tagged; undefined is a value that is not a list.
function tagList(value) {
  if (value === null || Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function untag(knex, row) {
  const before = tagList(row.service_lines);
  if (before === undefined || (before && !before.includes('lawn'))) return;
  const after = (before || []).filter((line) => line !== 'lawn');
  const same = knex('products_catalog').where({ id: row.id });
  if (row.service_lines === null) same.whereNull('service_lines');
  else same.where({ service_lines: JSON.stringify(before) });
  const updated = await same.update({ service_lines: JSON.stringify(after), updated_at: knex.fn.now() });
  if (!updated) return;
  await recordAuditEvent({
    actor_type: 'system', // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
    action: `migration:${MIGRATION}:tags`,
    resource_type: 'products_catalog',
    resource_id: String(row.id),
    metadata: { migration: MIGRATION, product: row.name, before: { service_lines: before }, after: { service_lines: after } },
    critical: true,
    trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'service_lines'))) return;
  for (const name of PRODUCTS) {
    const rows = await knex('products_catalog').where('name', 'like', `${name}%`).select('id', 'name', 'service_lines');
    for (const row of rows) await untag(knex, row);
  }
};

// Documented no-op: see the header. The audit rows keep every before value.
exports.down = async function down() {};
