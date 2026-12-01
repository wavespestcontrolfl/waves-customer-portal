/**
 * Keep quote_wizard_booking_invite brand copy strictly "Waves" (owner 2026-12-01).
 *
 * The previous template "Hi {first_name}, your Waves {service_label} quote is ready."
 * rendered "Waves Pest Control" whenever {service_label} was "Pest Control", violating
 * the standing brand rule that customer texts say "Waves" only (never "Waves Pest Control").
 *
 * Exact-body CAS on sms_templates and sms_template_variants: any admin-edited body is preserved.
 */
const SWAPS = [
  [
    'quote_wizard_booking_invite',
    'Hi {first_name}, your Waves {service_label} quote is ready.\n\nPick a time: {booking_url}\n\nReply STOP to opt out.',
    'Hi {first_name}, your Waves quote for {service_label} is ready.\n\nPick a time: {booking_url}\n\nReply STOP to opt out.',
  ],
];

const MIGRATION = '20261201170000_quote_wizard_booking_invite_waves_only';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  const hasAudit = await knex.schema.hasTable('audit_log');
  const tables = ['sms_templates'];
  if (await knex.schema.hasTable('sms_template_variants')) tables.push('sms_template_variants');
  const swaps = new Map(SWAPS.map(([key, before, after]) => [key, { before, after }]));
  for (const table of tables) {
    const rows = await knex(table).whereIn('template_key', [...swaps.keys()]).select('id', 'template_key', 'body');
    for (const row of rows) {
      const { before, after } = swaps.get(row.template_key);
      if (row.body !== before) continue;
      const changed = await knex(table)
        .where({ id: row.id, body: before })
        .update({ body: after, updated_at: knex.fn.now() });
      if (changed && hasAudit) {
        const { recordAuditEvent } = require('../../services/audit-log');
        await recordAuditEvent({
          actor_type: 'system',
          action: 'sms_template.delivery_copy_updated',
          resource_type: table,
          resource_id: String(row.id),
          metadata: { migration: MIGRATION, template_key: row.template_key },
          critical: true,
          trx: knex,
        });
      }
    }
  }
};

exports.down = async function down() {
  // Intentionally no-op: up() preserves admin edits, and reverting seeded copy could overwrite them.
};

exports._SWAPS = SWAPS;
