/**
 * Atticus Talak 7.9 F leaves the lawn sheet's product list (owner 2026-12-29: "keep Atticus in inventory, but I don't think we're
 * going to use it", then "take Talak off the lawn sheet"). The sheet lists products tagged "lawn", so that tag comes off; the row
 * stays active, with its count, price and history, and the sheet's search still finds it.
 *
 * Any other tag stays. An untagged row, or one without the tag, is left as it is. The write is guarded by the value read, so a
 * concurrent edit is never overwritten. One audit_log row per catalog row written, with before and after. With no audit_log table
 * or no service_lines column nothing is written. Down is a documented no-op (waves-db: a data fill never reverts on rollback);
 * the audit rows keep every before value.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261229230000_talak_off_the_lawn_sheet';
const TALAK = 'Atticus Talak 7.9 F';

// pg hands jsonb back parsed; a json string is read the same way. Anything else is not a tag list.
function tagList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function audit(knex, row, before, after) {
  // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
  await recordAuditEvent({
    actor_type: 'system',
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
  const rows = await knex('products_catalog').where({ name: TALAK }).select('id', 'name', 'service_lines');
  for (const row of rows) {
    const before = tagList(row.service_lines);
    if (!before?.includes('lawn')) continue;
    const after = before.filter((line) => line !== 'lawn');
    const updated = await knex('products_catalog').where({ id: row.id, service_lines: JSON.stringify(before) })
      .update({ service_lines: JSON.stringify(after), updated_at: knex.fn.now() });
    if (updated) await audit(knex, row, before, after);
  }
};

// Documented no-op: see the header. The audit rows keep every before value.
exports.down = async function down() {};

exports.MIGRATION = MIGRATION;
