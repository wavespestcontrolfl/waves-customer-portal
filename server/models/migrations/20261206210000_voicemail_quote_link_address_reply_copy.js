/**
 * Update the `voicemail_quote_link` SMS template (owner 2026-12-06) so mobile
 * voicemail callers can reply directly with their street address or tap the
 * quote link.
 *
 * Uses exact-body CAS so any operator edit in Settings -> SMS Templates is
 * preserved untouched. down() is an intentional no-op (waves-db rule).
 */

const MIGRATION = '20261206210000_voicemail_quote_link_address_reply_copy';
const TEMPLATE_KEY = 'voicemail_quote_link';

const PRIOR_BODY = [
  "Hi {first_name}, it's Waves. We got your message about {service_label}.",
  '',
  'Your quote: {quote_url}',
  '',
  'Someone from the Waves team will follow up as soon as possible.',
  '',
  'Reply STOP to opt out.',
].join('\n');

const NEXT_BODY = [
  "Hi {first_name}, it's Waves. Got your {service_label} message. Reply with your street address for a quote, or finish here: {quote_url}",
  '',
  'Reply STOP to opt out.',
].join('\n');

const AUDIT_ACTION = 'sms_template.voicemail_copy_updated';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  const hasAudit = await knex.schema.hasTable('audit_log');
  const tables = ['sms_templates'];
  if (await knex.schema.hasTable('sms_template_variants')) tables.push('sms_template_variants');

  for (const table of tables) {
    const rows = await knex(table)
      .where({ template_key: TEMPLATE_KEY })
      .select('id', 'template_key', 'body');
    for (const row of rows) {
      if (row.body !== PRIOR_BODY) continue;
      const changed = await knex(table)
        .where({ id: row.id, body: PRIOR_BODY })
        .update({ body: NEXT_BODY, updated_at: knex.fn.now() });
      if (changed && hasAudit) {
        const { recordAuditEvent } = require('../../services/audit-log');
        await recordAuditEvent({
          actor_type: 'system',
          action: AUDIT_ACTION,
          resource_type: table,
          resource_id: String(row.id),
          metadata: { migration: MIGRATION, template_key: TEMPLATE_KEY },
          critical: true,
          trx: knex,
        });
      }
    }
  }
};

exports.down = async function down() {
  // Intentionally no-op: up() preserves admin edits via exact-body CAS, and a
  // row matching NEXT_BODY may reflect an operator's own saved copy.
};

exports._TEMPLATE_KEY = TEMPLATE_KEY;
exports._PRIOR_BODY = PRIOR_BODY;
exports._NEXT_BODY = NEXT_BODY;
exports._AUDIT_ACTION = AUDIT_ACTION;
