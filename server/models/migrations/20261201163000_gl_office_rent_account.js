/**
 * Seed canonical GL account 6480 (Office & Storage Rent, IRS Schedule C Line 20b)
 * and link it to the legacy `Rent` expense category so commercial rent expenses
 * no longer fall through to 6990 Uncategorized Expense.
 */
const { SYSTEM_CODES, SYSTEM_ACCOUNTS } = require('../../services/accounting/coa-seed');

const RENT_ACCOUNT = SYSTEM_ACCOUNTS.find((a) => a.code === SYSTEM_CODES.OPEX_RENT);

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gl_accounts'))) return;
  if (!RENT_ACCOUNT) {
    throw new Error(`Missing canonical system account definition for ${SYSTEM_CODES.OPEX_RENT}`);
  }

  let rentCategoryId = null;
  if (await knex.schema.hasTable('expense_categories')) {
    const cat = await knex('expense_categories')
      .whereRaw('lower(trim(name)) = ?', ['rent'])
      .orderBy('id', 'asc')
      .first('id');
    if (cat?.id) {
      const alreadyOwned = await knex('gl_accounts')
        .where({ expense_category_id: cat.id })
        .first('id');
      if (!alreadyOwned) {
        rentCategoryId = cat.id;
      }
    }
  }

  await knex('gl_accounts')
    .insert({
      code: RENT_ACCOUNT.code,
      name: RENT_ACCOUNT.name,
      account_type: RENT_ACCOUNT.account_type,
      sub_type: RENT_ACCOUNT.sub_type,
      normal_balance: RENT_ACCOUNT.normal_balance,
      expense_category_id: rentCategoryId,
      schedule_c_line: RENT_ACCOUNT.schedule_c_line || null,
      form_1120s_line: RENT_ACCOUNT.form_1120s_line || null,
      deductible_pct: RENT_ACCOUNT.deductible_pct ?? 100,
      is_system: true,
      active: true,
      description: RENT_ACCOUNT.description || null,
      sort_order: RENT_ACCOUNT.sort_order,
    })
    .onConflict('code')
    .ignore();

  if (rentCategoryId) {
    await knex('gl_accounts')
      .where({ code: RENT_ACCOUNT.code, is_system: true })
      .whereNull('expense_category_id')
      .update({ expense_category_id: rentCategoryId });
  }
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('gl_accounts'))) return;
  const row = await knex('gl_accounts')
    .where({ code: SYSTEM_CODES.OPEX_RENT, is_system: true })
    .first('id', 'active', 'plaid_account_id');
  if (!row) return;

  if (row.active === false || row.plaid_account_id != null) {
    throw new Error('gl_accounts 6480 has customized settings. Preserve the account and roll forward; do not drop it.');
  }

  const refTables = [
    ['gl_journal_lines', 'account_id'],
    ['gl_reconciliations', 'account_id'],
    ['gl_vendors', 'default_account_id'],
    ['gl_accounts', 'parent_account_id'],
  ];
  for (const [tbl, col] of refTables) {
    if (await knex.schema.hasTable(tbl)) {
      const hit = await knex(tbl).where(col, row.id).first('id');
      if (hit) {
        throw new Error(`gl_accounts 6480 is referenced by ${tbl}. Preserve the account and roll forward; do not drop it.`);
      }
    }
  }

  await knex('gl_accounts').where({ id: row.id }).del();
};
