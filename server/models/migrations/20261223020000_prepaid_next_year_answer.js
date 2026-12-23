'use strict';

/**
 * annual_prepay_terms.next_year_answer: what the customer said when asked, on the last visit of a
 * prepaid year, about prepaying next year (owner 2026-12-23): yes, no or unsure, with when, who
 * tapped it and on which visit. It changes no coverage, billing or renewal decision; the office
 * acts on it. Written by services/prepaid-year-ask.js. Additive and idempotent.
 */
const TABLE = 'annual_prepay_terms';

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn(TABLE, 'next_year_answer')) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.string('next_year_answer', 10);
    t.timestamp('next_year_answered_at', { useTz: true });
    t.uuid('next_year_answered_by').references('id').inTable('technicians').onDelete('SET NULL');
    t.uuid('next_year_answer_visit_id').references('id').inTable('scheduled_services').onDelete('SET NULL');
    t.check("next_year_answer in ('yes', 'no', 'unsure')", [], 'annual_prepay_terms_next_year_answer_check');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn(TABLE, 'next_year_answer'))) return;
  await knex.schema.alterTable(TABLE, (t) => {
    t.dropColumns('next_year_answer', 'next_year_answered_at', 'next_year_answered_by', 'next_year_answer_visit_id');
  });
};
