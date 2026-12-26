'use strict';

/**
 * Likes on emails (owner 2026-12-23). reaction_emoji and reaction_to: set on a synced email that is only
 * an emoji reaction, with the Message-ID of the email it reacts to. office_like: the office's thumbs-up
 * on a received email, claimed before it is sent, so two taps send one. Additive, nullable, idempotent.
 */
const COLUMNS = { reaction_emoji: 'text', reaction_to: 'text', office_like: 'jsonb' };

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('emails'))) return;
  for (const [column, type] of Object.entries(COLUMNS)) {
    if (!(await knex.schema.hasColumn('emails', column))) await knex.schema.alterTable('emails', (t) => t[type](column));
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('emails'))) return;
  for (const column of Object.keys(COLUMNS)) {
    if (await knex.schema.hasColumn('emails', column)) await knex.schema.alterTable('emails', (t) => t.dropColumn(column));
  }
};
