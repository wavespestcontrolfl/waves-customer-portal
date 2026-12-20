'use strict';

/**
 * lawn_diagnostics.staff_edits / pest_identifications.staff_edits — the light
 * edits staff make to a photo assessment's customer report before sending it
 * (owner 2026-12-20: hide a finding, reword the summary, correct a pest ID).
 *
 * Nullable JSONB beside the model's output, which is never rewritten:
 *   { draft, released, edited_by, edited_at }
 * `draft` is the working copy; `released` is the copy on the customer's link,
 * set from the draft when staff send the report or get its link. Written and
 * read only through services/assessment-staff-edits.js and the two report
 * builders. NULL on every existing row, which reads as "no edits".
 *
 * Tree & shrub has no customer report, so its table gets no column.
 * Additive and idempotent (hasTable / hasColumn guards).
 */
const TABLES = ['lawn_diagnostics', 'pest_identifications'];

exports.up = async function up(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (await knex.schema.hasColumn(table, 'staff_edits')) continue;
    await knex.schema.alterTable(table, (t) => {
      t.jsonb('staff_edits').nullable();
    });
  }
};

exports.down = async function down(knex) {
  for (const table of TABLES) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, 'staff_edits'))) continue;
    await knex.schema.alterTable(table, (t) => {
      t.dropColumn('staff_edits');
    });
  }
};
