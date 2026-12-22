/**
 * Tools, uniforms and AI get their own cost lines (owner 2026-12-22: "yes fix the 2026 books").
 *
 * Tools and shirts sat in Supplies, so a sprayer part or an Amazon order counted as chemicals
 * in the cost of a job, and AI sat in Software. Each now has one expense category tied to one
 * Ledger account. 6410 and 6420 were made by hand in production on 2026-12-15 with no category:
 * they are adopted here, name and history untouched. 6355 is new.
 *
 * No expense moves: old purchases keep their category until the 2026 data repair sorts them.
 * Safe to run twice. What someone set up by hand stands: an account already used another way is
 * left alone, and a category that already has an account keeps that one.
 */
const { SYSTEM_CODES, SYSTEM_ACCOUNTS, ensureSystemAccounts } = require('../../services/accounting/coa-seed');

const LINES = [
  [SYSTEM_CODES.OPEX_TOOLS_EQUIPMENT, 'Supplies', 'Sprayer parts, hand tools, hardware and field gear. Chemicals, fertilizer, bait and PPE stay in Supplies.'],
  [SYSTEM_CODES.OPEX_UNIFORMS, 'Other expenses', 'Branded shirts, hats, patches and transfers.'],
  [SYSTEM_CODES.OPEX_AI_TOOLS, 'Other expenses', 'Claude, ChatGPT and other AI: subscriptions and API usage. Hosting and other software stay in Software & Technology.'],
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('expense_categories')) || !(await knex.schema.hasTable('gl_accounts'))) return;
  const lines = LINES.map(([code, irsDescription, notes]) => ({ ...SYSTEM_ACCOUNTS.find((a) => a.code === code), irsDescription, notes }));

  for (const { code, legacy_category_name: name, schedule_c_line: irsLine, irsDescription, notes } of lines) {
    const made = await knex('gl_accounts').where({ code }).first('account_type', 'active', 'expense_category_id');
    // Used another way: adding the category would leave it with no account to post to.
    if (made && (made.expense_category_id || !made.active || made.account_type !== 'expense')) continue;
    // The sorting rules and reports look the name up exactly, so a near-match takes the exact name.
    if (await knex('expense_categories').whereRaw('lower(trim(name)) = ?', [name.toLowerCase()]).update({ name })) continue;
    const last = await knex('expense_categories').max('sort_order as max').first();
    await knex('expense_categories').insert({
      name, irs_line: irsLine, irs_description: irsDescription, is_deductible: true, notes, sort_order: (Number(last?.max) || 0) + 1,
    });
  }

  await ensureSystemAccounts(knex);
  for (const { code, legacy_category_name: name, schedule_c_line: scheduleC, form_1120s_line: form1120s } of lines) {
    await knex.raw(
      `UPDATE gl_accounts a SET expense_category_id = c.id, is_system = true,
              schedule_c_line = COALESCE(a.schedule_c_line, ?), form_1120s_line = COALESCE(a.form_1120s_line, ?)
         FROM expense_categories c
        WHERE a.code = ? AND a.active AND a.account_type = 'expense' AND a.expense_category_id IS NULL AND c.name = ?
          AND NOT EXISTS (SELECT 1 FROM gl_accounts other WHERE other.expense_category_id = c.id)`,
      [scheduleC, form1120s, code, name],
    );
  }

  // Emailed Anthropic receipts take their category from this label.
  if (await knex.schema.hasTable('vendor_email_domains')) {
    await knex('vendor_email_domains').where({ domain: 'anthropic.com', expense_category: 'Software & Services' })
      .update({ expense_category: 'AI Tools' });
  }
};

exports.down = async function down() {
  // Intentional no-op: posted entries and real expenses point at these rows. Roll forward.
};
