/**
 * Move one expense to another category: the owner fixing where a charge was filed. The amount and date stay the bank's.
 * Refused where the books are final (a tax year marked filed, a closed month) and for payroll, which comes from pay runs.
 */
const { categoryDeductibleAmount } = require('./expense-categorizer');
const { bookedSharePct, shareOf } = require('./tax-shared-bills');
const { acquirePeriodLock } = require('./accounting/ledger');
const { dateOnlyString } = require('../utils/date-only');

const stop = (status, message) => Object.assign(new Error(message), { status });

// What a category deducts by itself: its own partial rule, then the shared bill's business share booked with the expense.
function usualDeductible(categoryName, expense) {
  const base = categoryDeductibleAmount(categoryName, expense.amount) ?? Number(expense.amount);
  const pct = bookedSharePct(expense.notes);
  return pct === null ? base : shareOf(base, pct);
}

async function assertOpenBooks(trx, expenseDate) {
  const day = dateOnlyString(expenseDate);
  const filed = await trx('tax_years').where({ tax_year: Number(day.slice(0, 4)), status: 'filed' }).first('tax_year');
  if (filed) throw stop(409, `${day.slice(0, 4)} taxes are filed, so its charges cannot change`);
  // The lock closing a month takes: the month cannot close between this check and the move.
  await acquirePeriodLock(trx, day.slice(0, 7));
  const closed = await trx('gl_periods').where({ period_month: day.slice(0, 7) }).whereIn('status', ['soft_closed', 'locked']).first('period_month');
  if (closed) throw stop(409, 'That month is closed, so its charges cannot change');
}

/** Returns { from, to } category names. Throws an error carrying `status` when the move is not allowed. */
async function moveExpense(db, id, categoryId) {
  return db.transaction(async (trx) => {
    const expense = await trx('expenses').where({ id }).forUpdate().first('id', 'amount', 'category_id', 'tax_deductible_amount', 'expense_date', 'notes');
    if (!expense) throw stop(404, 'That charge is gone');
    const categories = await trx('expense_categories').whereIn('id', [categoryId, expense.category_id].filter(Boolean)).select('id', 'name', 'irs_line', 'counted_from_pay_runs');
    const to = categories.find((c) => c.id === categoryId);
    const from = categories.find((c) => c.id === expense.category_id);
    if (!to) throw stop(400, 'Pick a category');
    if (to.counted_from_pay_runs || from?.counted_from_pay_runs) throw stop(409, 'Payroll comes from pay runs, so it cannot move here');
    if (String(to.irs_line) === '13') throw stop(409, 'Depreciation comes from the equipment list');
    await assertOpenBooks(trx, expense.expense_date);
    const update = { category_id: to.id, updated_at: new Date() };
    // A deductible someone set by hand stays; the old category's own figure becomes the new one's.
    const booked = expense.tax_deductible_amount;
    if (booked == null || Number(booked) === usualDeductible(from?.name, expense)) update.tax_deductible_amount = usualDeductible(to.name, expense);
    await trx('expenses').where({ id }).update(update);
    return { from: from?.name || null, to: to.name };
  });
}

module.exports = { moveExpense, usualDeductible, assertOpenBooks, stop };
