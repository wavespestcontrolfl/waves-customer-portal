'use strict';

/**
 * visit_call_note_marks: what staff decided about one line of the "Before you go" box (owner 2026-12-22, "build").
 *
 * The lines themselves are never copied here: services/visit-call-notes.js reads them from the call's stored extraction, so a
 * reprocessed call, or a call linked to its customer later, shows its current words. A row here is a person's decision only:
 * the line was put on this visit, is done, is wrong, is not needed, or was confirmed. No name, phone digit or note text.
 * Keyed to one visit, so the next visit of a series never inherits it. Both links cascade.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('visit_call_note_marks')) return;
  await knex.schema.createTable('visit_call_note_marks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('scheduled_service_id').notNullable().references('id').inTable('scheduled_services').onDelete('CASCADE');
    t.uuid('call_log_id').notNullable().references('id').inTable('call_log').onDelete('CASCADE');
    t.string('note_key', 40).notNullable();
    t.string('state', 12).notNullable();
    t.timestamp('confirmed_at', { useTz: true });
    t.uuid('marked_by');
    t.string('marked_by_role', 20);
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.unique(['scheduled_service_id', 'call_log_id', 'note_key'], { indexName: 'uq_visit_call_note_marks_line' });
    t.index(['call_log_id'], 'idx_visit_call_note_marks_call');
    t.check("state IN ('on_visit', 'done', 'wrong', 'dismissed')", [], 'chk_visit_call_note_marks_state');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('visit_call_note_marks');
};
