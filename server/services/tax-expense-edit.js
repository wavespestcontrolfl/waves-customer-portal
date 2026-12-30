// Edit and delete one charge on Taxes > Expenses. What the bank says (amount and date) stays the bank's.
// Refused where the books are final, for payroll, and for a delete that would strand a refund.
const { moveExpense, usualDeductible, assertOpenBooks, stop } = require('./expense-category-move');
const { recordAuditEvent } = require('./audit-log');
const { taxPeriodFor } = require('../utils/tax-period');
const { dateOnlyString } = require('../utils/date-only');

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MOST = 9999999999.99; // the column's own limit

// The bank lines behind a charge: the one it was booked from or matched to, and refunds taken off it.
const bankLines = (conn, ids) => conn('bank_transactions')
  .whereIn('matched_expense_id', ids)
  .orWhereRaw("suggestion->>'refundAppliedTo' = any(?::text[])", [ids])
  .orWhereRaw("suggestion->>'releasedRefundOf' = any(?::text[])", [ids])
  .select('matched_expense_id', 'matched_payroll_check_id', 'matched_tax_filing_id',
    conn.raw("coalesce(suggestion->>'refundAppliedTo', suggestion->>'releasedRefundOf') as refund_of"));

/** The ids, of those given, whose amount and date come from the bank. */
async function bankBacked(conn, ids) {
  if (!ids.length) return new Set();
  return new Set((await bankLines(conn, ids)).flatMap((line) => [line.matched_expense_id, line.refund_of]).filter(Boolean));
}

function typedAmount(value) {
  const amount = ['string', 'number'].includes(typeof value) && String(value).trim() !== '' ? Number(value) : NaN;
  if (!(amount >= 0 && amount <= MOST)) throw stop(400, 'Enter an amount of 0 or more');
  return Math.round(amount * 100) / 100;
}

const categoryName = async (trx, expense) => (await trx('expense_categories').where({ id: expense.category_id }).first('name'))?.name;

// The category's usual deductible follows a new amount. One set by hand stays, never above the charge.
// `before` is the charge as it was; a category picked in the same save is on the row by now.
async function changeAmount(trx, before, value) {
  const amount = typedAmount(value);
  const row = trx('expenses').where({ id: before.id });
  const now = await row.clone().first('category_id', 'notes', 'tax_deductible_amount');
  // None saved means all of it. A category picked in this save has filled one in, from the old amount.
  if (now.tax_deductible_amount == null) return row.update({ amount });
  const booked = before.tax_deductible_amount;
  const usual = booked == null || Number(booked) === usualDeductible(await categoryName(trx, before), before);
  return row.update({ amount, tax_deductible_amount: usual ? usualDeductible(await categoryName(trx, now), { ...now, amount }) : Math.min(Number(booked), amount) });
}

function wordChanges({ description, vendorName }) {
  const words = {};
  if (description !== undefined) {
    words.description = String(description || '').trim().slice(0, 300);
    if (!words.description) throw stop(400, 'Enter a description');
  }
  if (vendorName !== undefined) words.vendor_name = String(vendorName || '').trim().slice(0, 200) || null;
  return words;
}

// Both months are checked, the earlier one first, so two edits never wait on each other.
async function dateChange(trx, expense, value) {
  const period = taxPeriodFor(value);
  if (!period) throw stop(400, 'Enter a real date');
  // The books correct a posted amount or category by themselves, never a date.
  const posted = await trx('gl_journal_entries').where({ source_type: 'expense', source_id: String(expense.id), status: 'posted' }).whereNull('reversed_by_entry_id').first('id');
  if (posted) throw stop(409, 'This charge is in the books under its old date. Delete it, then add it again with the right date.');
  for (const day of [period.date, dateOnlyString(expense.expense_date)].sort()) await assertOpenBooks(trx, day);
  return { expense_date: period.date, tax_year: period.tax_year, quarter: period.quarter };
}

// Holds the charge, makes the change and keeps what it said before in the audit log.
async function changeExpense(conn, id, action, actorId, write) {
  if (!UUID.test(id)) throw stop(404, 'That charge is gone');
  const before = await conn.transaction(async (trx) => {
    const expense = await trx('expenses').where({ id }).forUpdate().first();
    if (!expense) throw stop(404, 'That charge is gone');
    await write(trx, expense, await bankLines(trx, [id]));
    const { category_id, description, vendor_name, amount, tax_deductible_amount, expense_date } = expense;
    await recordAuditEvent({
      actor_type: 'technician', actor_id: actorId || null, action: `finance.expense.${action}`,
      resource_type: 'expense', resource_id: id, critical: true, trx,
      metadata: { before: { category_id, description, vendor_name, amount, tax_deductible_amount, expense_date: dateOnlyString(expense_date) } },
    });
    return expense;
  });
  // A visit's saved cost and profit include its own charges.
  if (before.scheduled_service_id) require('./job-costing').calculateJobCost(before.scheduled_service_id).catch(() => {});
}

const updateExpense = (conn, id, body, actorId) => changeExpense(conn, id, 'update', actorId, async (trx, expense, lines) => {
  const { amount, expenseDate, categoryId } = body;
  if (lines.length && (amount !== undefined || expenseDate !== undefined)) throw stop(409, 'The amount and date come from the bank');
  if (categoryId !== undefined && !UUID.test(categoryId)) throw stop(400, 'Pick a category');
  const update = { ...wordChanges(body), updated_at: new Date() };
  if (expenseDate === undefined) await assertOpenBooks(trx, expense.expense_date);
  else Object.assign(update, await dateChange(trx, expense, expenseDate));
  await trx('expenses').where({ id }).update(update);
  if (categoryId !== undefined) await moveExpense(trx, id, categoryId);
  if (amount !== undefined) await changeAmount(trx, expense, amount);
});

const deleteExpense = (conn, id, actorId) => changeExpense(conn, id, 'delete', actorId, async (trx, expense, lines) => {
  if (lines.some((line) => line.refund_of)) throw stop(409, 'A refund was taken off this charge, so it cannot be deleted');
  if (lines.some((line) => line.matched_payroll_check_id || line.matched_tax_filing_id)) throw stop(409, 'This charge is matched to payroll, so it cannot be deleted');
  await assertOpenBooks(trx, expense.expense_date);
  await trx('expenses').where({ id }).del();
});

module.exports = { bankBacked, updateExpense, deleteExpense };
