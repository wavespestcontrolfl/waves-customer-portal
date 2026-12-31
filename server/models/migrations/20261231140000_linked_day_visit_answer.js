'use strict';

/**
 * linked_day_choices keeps two answers for a job (owner 2026-12-30, linked jobs are one visit): `linked` = its place on the
 * shared invoice, as before, and `visit_linked` = the office's own Link (true) or Unlink (false) of this very job. Either
 * one may be missing: a prepaid job can be linked with no say about an invoice.
 * Until now an Unlink was only known as `linked` false, so every such row counts as one.
 */
const TABLE = 'linked_day_choices';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'visit_linked')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.boolean('visit_linked'); });
  await knex.raw('ALTER TABLE ?? ALTER COLUMN linked DROP NOT NULL', [TABLE]);
  await knex(TABLE).where({ linked: false }).update({ visit_linked: false });
};

exports.down = async function down(knex) {
  if (!await knex.schema.hasColumn(TABLE, 'visit_linked')) return;
  await knex(TABLE).whereNull('linked').where({ visit_linked: false }).update({ linked: false });
  await knex(TABLE).whereNull('linked').del();
  await knex.raw('ALTER TABLE ?? ALTER COLUMN linked SET NOT NULL', [TABLE]);
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumn('visit_linked'); });
};
