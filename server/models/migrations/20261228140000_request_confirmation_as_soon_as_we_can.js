/**
 * A portal request's confirmation text no longer promises a reply time
 * (owner 2026-12-28, "the customer portal is the same as text messages. I
 * don't know what this 1 business hour thing is all about"). The row's own
 * body becomes the new one. A body an administrator edited keeps every word
 * except "within {response_time}", which becomes "as soon as we can"; a row
 * with neither is left alone and named in the log.
 */
const MIGRATION = '20261228140000_request_confirmation_as_soon_as_we_can';
const KEY = 'service_request_confirmation';
const BEFORE = "Hi {first_name}, Waves got your {category} request. We'll review it within {response_time}, then follow up.";
const AFTER = "Hi {first_name}, Waves got your {category} request. We'll reply as soon as we can.";
const PHRASE = /within \{response_time\}/g;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  const hasAudit = await knex.schema.hasTable('audit_log');
  const tables = ['sms_templates'];
  if (await knex.schema.hasTable('sms_template_variants')) tables.push('sms_template_variants');
  for (const table of tables) {
    const rows = await knex(table).where({ template_key: KEY }).select('id', 'body');
    for (const row of rows) {
      const body = row.body === BEFORE ? AFTER : String(row.body || '').replace(PHRASE, 'as soon as we can');
      if (body === row.body) {
        console.warn(`[${MIGRATION}] ${table} ${row.id} left as it is: no reply time in its body`);
        continue;
      }
      // The exact old body protects an administrator's save racing this migration.
      const changed = await knex(table).where({ id: row.id, body: row.body }).update({ body, updated_at: knex.fn.now() });
      if (changed && hasAudit) {
        const { recordAuditEvent } = require('../../services/audit-log');
        await recordAuditEvent({
          actor_type: 'system', action: 'sms_template.delivery_copy_updated',
          resource_type: table, resource_id: String(row.id),
          metadata: { migration: MIGRATION, template_key: KEY }, critical: true, trx: knex,
        });
      }
    }
  }
};

exports.down = async function down() {
  // Intentionally no-op: up() preserves admin edits, and a body matching this
  // copy may be an administrator's own (waves-db data-correction rule).
};
