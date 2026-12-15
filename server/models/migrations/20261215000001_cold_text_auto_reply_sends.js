/**
 * Dedicated atomic per-phone claim table for the cold-text auto-reply
 * (services/cold-text-auto-reply.js, GATE_COLD_TEXT_AUTO_REPLY).
 *
 * Kept separate from lead_auto_reply_sends so form/webhook confirmation
 * dedup and readers are never affected. `phone_digits` (10-digit US/NANP
 * key) is the PRIMARY KEY so INSERT ... ON CONFLICT DO NOTHING serializes
 * concurrent inbound texts and guarantees at most one automatic cold-text
 * reply per phone number.
 *
 * Provable non-sends (other than carrier/opt-out suppressions such as
 * Twilio 21610) delete the claim row; sent, uncertain, and suppressed
 * outcomes keep the row fail-closed.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('cold_text_auto_reply_sends')) return;
  await knex.schema.createTable('cold_text_auto_reply_sends', (t) => {
    t.string('phone_digits', 10).primary();
    t.string('to_line', 32).notNullable();
    t.string('variant', 32).notNullable();
    t.string('outcome', 32).notNullable().defaultTo('claimed');
    t.string('twilio_sid', 64);
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
  await knex.schema.raw(
    'CREATE INDEX IF NOT EXISTS idx_cold_text_auto_reply_sends_created_at ON cold_text_auto_reply_sends (created_at DESC)',
  );
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('cold_text_auto_reply_sends'))) return;
  await knex.schema.dropTable('cold_text_auto_reply_sends');
};
