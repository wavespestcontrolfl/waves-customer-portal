/**
 * The refund text's template (owner 2026-12-24, "Yes do all"). It sends only while GATE_REFUND_TEXT is on.
 * No STOP line: a transactional text to a customer (docs/sms-stop-line-policy.md). GSM-7 only.
 */
const TEMPLATE = {
  template_key: 'refund_issued',
  name: 'Refund Sent',
  category: 'billing',
  body: 'Hi {first_name}, Waves refunded ${amount} on {refund_date}. It can take 5 to 10 business days to reach your account.',
  variables: JSON.stringify(['first_name', 'amount', 'refund_date']),
  is_active: true,
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates').insert(TEMPLATE).onConflict('template_key').ignore();
};

exports.down = async function down() {
  // Intentionally no-op: the row may hold an office edit by then, and nothing reads it without the sender.
};

exports._TEMPLATE = TEMPLATE;
