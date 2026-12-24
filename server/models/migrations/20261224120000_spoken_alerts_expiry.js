'use strict';

// The phone says a spoken alert (services/spoken-alerts.js) before this time or not at all.
const present = (knex) => knex.schema.hasColumn('spoken_alerts', 'expires_at');

exports.up = async (knex) => {
  if (!(await present(knex))) await knex.schema.alterTable('spoken_alerts', (t) => { t.timestamp('expires_at', { useTz: true }); });
};

exports.down = async (knex) => {
  if (await present(knex)) await knex.schema.alterTable('spoken_alerts', (t) => { t.dropColumn('expires_at'); });
};
