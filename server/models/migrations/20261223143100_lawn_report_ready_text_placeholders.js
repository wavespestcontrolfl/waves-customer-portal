/**
 * Follows 20261223143000. The "lawn report is ready" sender no longer fills {overall_score} or {delta_line}, so
 * they come off the template's placeholder list even when an operator has edited the wording. Settings refuses a
 * placeholder that is not on the list, so neither can be saved again. The wording is not touched.
 * down() is an intentional no-op: the sender does not fill them.
 */
const { _copy: { TEMPLATE_KEY, VARIABLES } } = require('./20261223143000_lawn_report_ready_text_without_score');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates').where({ template_key: TEMPLATE_KEY }).update({ variables: JSON.stringify(VARIABLES) });
};

exports.down = async function down() { /* See above. */ };
