'use strict';

/** What he asked for and what he was asked, one line each, kept with the note of the work (services/chat-note-asks.js, owner "Yes." 2027-01-01). */
exports.up = async function up(knex) {
  await knex.schema.alterTable('chat_notes', (t) => { t.jsonb('asks').notNullable().defaultTo('[]'); });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('chat_notes', (t) => { t.dropColumn('asks'); });
};
