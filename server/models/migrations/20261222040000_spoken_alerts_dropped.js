'use strict';

// How many items one message left out because it was over 50 words (services/spoken-alerts.js). A count only.
// Left out = not heard: the next engine off can say them.
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('spoken_alerts', 'dropped')) return;
  await knex.schema.alterTable('spoken_alerts', (t) => { t.integer('dropped').notNullable().defaultTo(0); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('spoken_alerts', 'dropped'))) return;
  await knex.schema.alterTable('spoken_alerts', (t) => { t.dropColumn('dropped'); });
};
