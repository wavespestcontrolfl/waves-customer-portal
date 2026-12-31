'use strict';

/**
 * linked_day_choices keeps the office's answers for a job (owner 2026-12-30, linked jobs are one visit). `linked` stays its
 * place on the shared invoice, and may now be missing: a prepaid job can be linked with no say about an invoice.
 * `unlinked` = the office took this very job out. `visit_group` = the jobs it linked by hand carry the same id.
 * Until now a tapped Unlink was only `linked` false with who tapped it; a close-out saves the same without a name.
 */
const TABLE = 'linked_day_choices';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'unlinked')) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.boolean('unlinked').notNullable().defaultTo(false);
    t.uuid('visit_group');
  });
  await knex.raw('ALTER TABLE ?? ALTER COLUMN linked DROP NOT NULL', [TABLE]);
  await knex(TABLE).where({ linked: false }).whereNotNull('chosen_by').update({ unlinked: true });
};

exports.down = async function down(knex) {
  if (!await knex.schema.hasColumn(TABLE, 'unlinked')) return;
  await knex(TABLE).whereNull('linked').del();
  await knex.raw('ALTER TABLE ?? ALTER COLUMN linked SET NOT NULL', [TABLE]);
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumns('unlinked', 'visit_group'); });
};
