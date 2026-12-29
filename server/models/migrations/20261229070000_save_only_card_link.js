'use strict';

/**
 * Card screen (owner 2026-12-29, "Okay, go ahead and build this"): a customer on annual prepay, monthly dues or a
 * one-time job saves a card from the same /secure link, and nothing turns Auto Pay on. `save_only` marks that kind of
 * customer link. The text is the one the card screen sends for a link that belongs to no visit; its words hold for the
 * Auto Pay page and the save-only page alike. Nothing reads either until GATE_IN_PERSON_CARD is on.
 */
const TABLE = 'appointment_card_requests';
const COLUMN = 'save_only';
const TEMPLATE = {
  template_key: 'save_card_link', name: 'Save a card link',
  body: 'Hi {first_name}, save a card with Waves here: {secure_link}\n\nNothing is charged today. We never take card numbers by phone.',
  variables: ['first_name', 'secure_link'],
};

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE) && !(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.schema.alterTable(TABLE, (t) => { t.boolean(COLUMN).notNullable().defaultTo(false); });
  }
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates')
    .insert({ ...TEMPLATE, category: 'billing', variables: JSON.stringify(TEMPLATE.variables), is_active: true })
    .onConflict('template_key').ignore();
};

// The text stays: the row may hold an office edit by then, and nothing reads it without the sender. Open save-only
// links go first: without the column they would read as Auto Pay links.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE)) || !(await knex.schema.hasColumn(TABLE, COLUMN))) return;
  await knex(TABLE).where({ [COLUMN]: true }).whereIn('status', ['pending', 'completing']).update({ status: 'expired' });
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn(COLUMN); });
};
