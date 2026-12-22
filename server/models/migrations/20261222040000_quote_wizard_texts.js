/**
 * The website quote tool's text waits 10 minutes (owner 2026-12-21 "build quote
 * text"; GATE_QUOTE_TOOL_TEXT_SINCE, dark; services/quote-tool-text.js).
 *
 * One row per phone: the text waiting for its 10 minutes (due_at) and then what
 * became of it (outcome). 'sending' is committed before Twilio is called; a row
 * left there is a text nobody knows the fate of, and it counts as sent.
 */
const TABLE = 'quote_wizard_texts';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (t) => {
      t.string('phone_digits', 10).primary();
      t.string('to_phone', 20).notNullable();
      t.uuid('lead_id').notNullable();
      t.uuid('estimate_id').notNullable();
      t.jsonb('details').notNullable();
      t.timestamp('due_at', { useTz: true }).notNullable();
      t.string('outcome', 24);
      t.timestamp('decided_at', { useTz: true });
      t.string('twilio_sid', 64);
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });
    await knex.raw(`CREATE INDEX quote_wizard_texts_due_idx ON ${TABLE} (due_at) WHERE outcome IS NULL`);
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
};
