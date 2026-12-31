'use strict';

/**
 * Replaces `visit_linked` (20261231140000, same PR, never deployed) with the two facts it mixed (owner 2026-12-30, linked jobs
 * are one visit). `unlinked` = the office took this very job out. `visit_group` = the jobs it linked by hand carry the same id.
 * Until now a tapped Unlink was only `linked` false with who tapped it; a close-out saves the same without a name.
 */
const TABLE = 'linked_day_choices';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'unlinked')) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.boolean('unlinked').notNullable().defaultTo(false);
    t.uuid('visit_group');
    t.dropColumn('visit_linked');
  });
  await knex(TABLE).where({ linked: false }).whereNotNull('chosen_by').update({ unlinked: true });
};

exports.down = async function down(knex) {
  if (!await knex.schema.hasColumn(TABLE, 'unlinked')) return;
  await knex.schema.alterTable(TABLE, (t) => { t.boolean('visit_linked'); });
  await knex(TABLE).where({ unlinked: true }).update({ visit_linked: false });
  await knex(TABLE).whereNotNull('visit_group').update({ visit_linked: true });
  await knex.schema.alterTable(TABLE, (t) => { t.dropColumns('unlinked', 'visit_group'); });
};
