'use strict';

/**
 * The payment plan email asks for each payment by its due date (owner 2027-01-01, "Do whatever you recommend."). It asked the
 * customer to keep a payment method up to date, but no plan charges one. It swaps that sentence in the live version only, so an
 * office edit elsewhere in the email stays.
 */
const KEY = 'payment.plan_confirmed';
const BEFORE = 'Please keep your payment method up to date so the plan can stay active and your account remains in good standing.';
const AFTER = 'Please make each payment by its due date so your plan stays active.';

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
