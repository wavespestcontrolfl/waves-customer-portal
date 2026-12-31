'use strict';

/**
 * The plan-choice invitation email says "pay per application", the unit customers see on their estimate (owner
 * 2026-12-30, "Yes."). It swaps those words in the live version only, so an office edit elsewhere in the email stays.
 */
const KEY = 'autopay.plan_choice_invitation';
const BEFORE = 'or pay per visit';
const AFTER = 'or pay per application';

async function swap(knex, from, to) {
  if (!(await knex.schema.hasTable('email_templates'))) return;
  // The admin publish takes this same lock first.
  const template = await knex('email_templates').where({ template_key: KEY }).forUpdate().first('active_version_id');
  if (!template?.active_version_id) return;
  await knex('email_template_versions').where({ id: template.active_version_id }).update({
    blocks: knex.raw('replace(blocks::text, ?, ?)::jsonb', [from, to]),
    text_body: knex.raw('replace(text_body, ?, ?)', [from, to]),
    updated_at: new Date(),
  });
}

exports.up = (knex) => swap(knex, BEFORE, AFTER);
exports.down = (knex) => swap(knex, AFTER, BEFORE);
