/**
 * The website quote tool's text with the price in it (owner 2026-12-21 "build
 * quote text"; GATE_WIZARD_PRICE_TEXT_SINCE, dark; services/wizard-price-text.js).
 *
 * - quote_wizard_texts: one row per phone, the text waiting for its 10 minutes
 *   (due_at) and then what became of it (outcome). 'sending' is committed before
 *   Twilio is called; a row left there is a text nobody knows the fate of, and
 *   it counts as sent (fail closed).
 * - sms_templates quote_wizard_price_link: inserted only when absent, so a row
 *   the office edited is never overwritten. It keeps the STOP line, like
 *   quote_wizard_booking_invite: the reader is often not a customer yet
 *   (docs/sms-stop-line-policy.md).
 */
const TABLE = 'quote_wizard_texts';
const KEY = 'quote_wizard_price_link';
const BODY = 'Hi {first_name}, your Waves {service} quote is {price}. See it and pick a time: {quote_url}\n\nQuestions? Reply here. Reply STOP to opt out.';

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
  await knex('sms_templates').insert({
    template_key: KEY,
    name: 'Quote Wizard: Price and Link',
    category: 'estimates',
    body: BODY,
    description: 'Text 10 minutes after the website quote tool shows one price per visit, to a person who has not booked or been in touch. {price} is the page\'s own number, with the setup fee when there is one.',
    variables: JSON.stringify(['first_name', 'service', 'price', 'quote_url']),
    is_active: true,
    sort_order: 26,
  }).onConflict('template_key').ignore();
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
  await knex('sms_templates').where({ template_key: KEY, body: BODY }).del();
};

exports.BODY = BODY;
