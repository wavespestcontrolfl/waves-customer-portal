'use strict';

// What the phone reports back about one spoken alert (services/spoken-alerts.js). Never a word of what was said.
// heard: the ids of the items that were spoken. app_started: the push had to start the app. not_useful_at: the
// technician marked it so in the list of today.
const COLUMNS = {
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
