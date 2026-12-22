/**
 * The first text to a new person who sent a website quote form (owner 2026-12-21
 * "build quote text"; GATE_FORM_FIRST_TEXT_SINCE, dark; services/form-first-text.js).
 *
 * - form_first_texts: one row per form, written instead of the immediate CALL or
 *   TEXT text. The minute job decides each row once: `outcome` is written before
 *   any send, so a row is never decided or texted twice.
 * - Three sms_templates rows, inserted only when absent (an edited row is never
 *   overwritten). They keep the STOP line: the reader is not a customer yet
 *   (docs/sms-stop-line-policy.md).
 */
const TABLE = 'form_first_texts';
const HELLO = 'Hello {first_name}, Waves here. We got your quote request.';
const STOP = '\n\nReply STOP to opt out.';
const TEMPLATES = {
  form_first_text_staff: ['Form First Text: Staff Will Price It', `${HELLO} We're checking the details and will send your price. Questions? Reply here.${STOP}`,
    'First text after a website quote form that our team has to price.'],
  form_first_text_address: ['Form First Text: Asks for the Address', `${HELLO} What's the address for the service (street and city)?${STOP}`,
    'First text after a website quote form with no usable street address.'],
  form_first_text_service: ['Form First Text: Asks for the Service', `${HELLO} What do you need: pest control, lawn care or something else?${STOP}`,
    'First text after a website quote form that names no service.'],
};

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) {
    await knex.schema.createTable(TABLE, (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('customer_id').notNullable();
      t.string('location_id', 64);
      t.string('lead_source', 64);
      t.timestamp('received_at', { useTz: true }).notNullable();
      t.timestamp('due_at', { useTz: true }).notNullable();
      t.string('outcome', 32);
      t.timestamp('decided_at', { useTz: true });
    });
    await knex.raw(`CREATE INDEX ${TABLE}_waiting ON ${TABLE} (due_at) WHERE outcome IS NULL`);
  }
  await knex('sms_templates').insert(Object.entries(TEMPLATES).map(([key, [name, body, description]]) => ({
    template_key: key, name, category: 'estimates', body, description,
    variables: JSON.stringify(['first_name']), is_active: true, sort_order: 27,
  }))).onConflict('template_key').ignore();
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists(TABLE);
  for (const [key, [, body]] of Object.entries(TEMPLATES)) {
    await knex('sms_templates').where({ template_key: key, body }).del();
  }
};

exports.TEMPLATES = TEMPLATES;
