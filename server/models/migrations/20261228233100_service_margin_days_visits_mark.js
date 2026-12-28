'use strict';

/**
 * Which visits a saved month held (services/margin-days.js). The same mark on two days means the very same visits, so a margin that
 * moved between them was changed after the fact; the same count alone could be one visit out and another in. A row saved without a
 * mark ('') matches no month.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('service_margin_days', 'visits_mark')) return;
  await knex.schema.alterTable('service_margin_days', (t) => { t.string('visits_mark', 16).notNullable().defaultTo(''); });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('service_margin_days', 'visits_mark'))) return;
  await knex.schema.alterTable('service_margin_days', (t) => { t.dropColumn('visits_mark'); });
};
