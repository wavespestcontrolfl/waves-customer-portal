/**
 * Follow-up to 20261222150000, which takes over any unused expense account with the code 6410, 6420
 * or 6355. One that is named for something else is not ours: this gives it back. The Anthropic
 * receipt label goes back too when AI Tools has no account to post to. Where the names match,
 * nothing changes.
 */
const { SYSTEM_CODES, SYSTEM_ACCOUNTS } = require('../../services/accounting/coa-seed');

const CODES = [SYSTEM_CODES.OPEX_TOOLS_EQUIPMENT, SYSTEM_CODES.OPEX_UNIFORMS, SYSTEM_CODES.OPEX_AI_TOOLS];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('expense_categories')) || !(await knex.schema.hasTable('gl_accounts'))) return;

  for (const seed of SYSTEM_ACCOUNTS.filter((a) => CODES.includes(a.code))) {
    await knex('gl_accounts')
      .where({ code: seed.code })
      .whereNot({ name: seed.name })
      .whereIn('expense_category_id', knex('expense_categories').where({ name: seed.legacy_category_name }).select('id'))
      .update({
        expense_category_id: null,
        is_system: false,
        // Filled in by the first migration when blank. A blank line shows as unmapped; a wrong one hides.
        schedule_c_line: knex.raw('NULLIF(schedule_c_line, ?)', [seed.schedule_c_line]),
        form_1120s_line: knex.raw('NULLIF(form_1120s_line, ?)', [seed.form_1120s_line]),
      });
  }

  if (await knex.schema.hasTable('vendor_email_domains')) {
    await knex('vendor_email_domains').where({ domain: 'anthropic.com', expense_category: 'AI Tools' })
      .whereNotExists(knex('gl_accounts as a').join('expense_categories as c', 'c.id', 'a.expense_category_id').where('c.name', 'AI Tools').select(knex.raw('1')))
      .update({ expense_category: 'Software & Services' });
  }
};

exports.down = async function down() {
  // Intentional no-op, as in the migration this follows.
};
