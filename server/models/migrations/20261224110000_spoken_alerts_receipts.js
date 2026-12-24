'use strict';

// A spoken alert on its way to the phone and back (services/spoken-alerts.js). Never a word of what was said.
// expires_at: the phone says it before this time or not at all.
// heard: the ids of the items that were spoken. app_started: the push had to start the app. not_useful_at: the
// technician marked it so in the list of today.
const COLUMNS = {
  expires_at: (t) => t.timestamp('expires_at', { useTz: true }),
  heard: (t) => t.jsonb('heard'),
  app_started: (t) => t.boolean('app_started'),
  not_useful_at: (t) => t.timestamp('not_useful_at', { useTz: true }),
};

exports.up = async function up(knex) {
  for (const [name, add] of Object.entries(COLUMNS)) {
    if (!(await knex.schema.hasColumn('spoken_alerts', name))) await knex.schema.alterTable('spoken_alerts', (t) => { add(t); });
  }
};

exports.down = async function down(knex) {
  for (const name of Object.keys(COLUMNS)) {
    if (await knex.schema.hasColumn('spoken_alerts', name)) await knex.schema.alterTable('spoken_alerts', (t) => { t.dropColumn(name); });
  }
};
