/**
 * Intelligence Bar — enter a business expense
 * server/services/intelligence-bar/enter-expense-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to office work, office logins). enter_expense runs the handler behind Save on the Tax
 * page's Expenses tab (POST /admin/tax/expenses, in process through admin-tax.js createExpenseFromBar), which owns the tax
 * period and the deductible amount. The page lets the server pick a missing category while it saves; here the same categorizer
 * answers with its pick first and the card is made with that name, so what is approved is what is saved.
 *
 * Always a confirm card, admin only, never owner-direct, platform path only, dark behind GATE_IB_ENTER_EXPENSE. No page can
 * edit or delete an expense, so the card says it can't be undone.
 *
 *   unconfirmed -> a PREVIEW: nothing is saved. `_version` pins every field, the category and look-alike expenses.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then saves once. The check
 *                  and the save share one lock per amount, so two cards for one expense can't both save.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { addETDays, etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { taxPeriodFor } = require('../../utils/tax-period');

// The words the ledger and the bank match read (accounting/sync-bridge.js paymentAccountCodeForExpense, bank-import.js).
const PAID_BY = { card: 'business card', ach: 'bank transfer', check: 'check', cash: 'cash', owner_paid: "the owner's own money" };
const LOOKALIKE_DAYS = 5;
const MAX_AMOUNT = 9999999.99;

const ENTER_EXPENSE_TOOLS = [
  {
    name: 'enter_expense',
    description: `Record ONE business expense in the books: Add expense on the Tax page. The first call returns a PREVIEW and saves nothing; the operator approves on the confirmation card. No page can edit or delete a saved expense, so get it right first.
Needs what was bought, the amount and the date it was paid. If the amount or the date wasn't said, ask. Never guess them.
Leave category out unless the operator named one: Waves answers with its pick, and you call again with that name. Leave paid_by out unless they said how it was paid.
Not for payroll, a payment to a customer, a vendor order, or miles driven.
Use for: "log $42.10 at Home Depot for sprayer parts today", "enter an expense", "I paid $300 cash for the banner on Friday".`,
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string', maxLength: 300, description: 'What was bought, in a few words' },
        amount: { type: 'number', exclusiveMinimum: 0, description: 'Dollars paid, tax included' },
        expense_date: { type: 'string', description: 'The day it was paid, YYYY-MM-DD. Not in the future.' },
        vendor: { type: 'string', maxLength: 200, description: 'Who was paid' },
        category: { type: 'string', description: 'A category name: the one the operator named, or the one Waves just picked' },
        paid_by: { type: 'string', enum: Object.keys(PAID_BY), description: 'card unless the operator said otherwise. owner_paid = with their own money' },
      },
      required: ['description', 'amount', 'expense_date'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const text = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const dollars = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const wholeCents = (value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;

function readAmount(value) {
  const amount = typeof value === 'number' ? value : NaN;
  return amount > 0 && amount <= MAX_AMOUNT && wholeCents(amount) ? Math.round(amount * 100) / 100 : null;
}

// What was typed or heard, checked. `today` is the Eastern calendar day.
function readFields(input, today = etDateString()) {
  const fields = { description: text(input.description), vendor: text(input.vendor), amount: readAmount(input.amount), paid_by: input.paid_by || 'card' };
  const period = taxPeriodFor(input.expense_date);
  const wrong = [
    [!fields.description, 'Ask what was bought.'],
    [fields.description.length > 300 || fields.vendor.length > 200, 'That description or vendor name is too long.'],
    [!fields.amount, 'Ask for the amount, in dollars and cents.'],
    [!period, 'Ask which day it was paid.'],
    [period && period.date > today, 'That date is in the future. An expense is entered once it is paid.'],
    [!Object.hasOwn(PAID_BY, fields.paid_by), 'Ask how it was paid.'],
  ].find(([bad]) => bad);
  return wrong ? refusal(wrong[1], 'invalid_input') : { ...fields, date: period.date, tax_year: period.tax_year };
}

// The books work these out themselves and leave a typed one out (accounting/sync-bridge.js syncExpenses).
const computedElsewhere = (c) => c.counted_from_pay_runs === true || ['13', '30'].includes(String(c.irs_line || ''));

// The card needs a category by name, so Confirm checks that one and never asks the categorizer for another.
async function findCategory(input, fields) {
  const all = await db('expense_categories').orderBy('sort_order');
  const choices = all.filter((c) => !computedElsewhere(c)).map((c) => c.name);
  const wanted = text(input.category).toLowerCase();
  if (!wanted) return noCategoryYet(all, choices, await suggestedId(fields));
  const category = all.find((c) => c.name.toLowerCase() === wanted);
  if (!category) return refusal('There is no category with that name. Ask which one.', 'category_needed', { categories: choices });
  if (computedElsewhere(category)) return refusal(`${category.name} is worked out by the books, so it can't be entered by hand. Ask which category instead.`, 'category_not_allowed', { categories: choices });
  return category;
}

function noCategoryYet(all, choices, id) {
  const pick = all.find((c) => c.id === id && !computedElsewhere(c));
  return pick
    ? refusal(`Waves picked ${pick.name}. Call enter_expense again now with the same details and category "${pick.name}"; the operator sees it on the card.`, 'use_suggested_category', { suggested_category: pick.name })
    : refusal('Waves could not pick a category. Ask which one.', 'category_needed', { categories: choices });
}

async function suggestedId(fields) {
  try {
    return (await require('../expense-categorizer').autoCategorizeExpense(fields.vendor, fields.description, fields.amount))?.categoryId || null;
  } catch (err) {
    logger.warn(`[intelligence-bar:enter-expense] no category suggestion (${err.code || err.name || 'error'})`);
    return null;
  }
}

// The same amount within a few days, however it got into the books (typed, bank import, emailed invoice, a job). Only the vendor
// is shown: an old description can name a customer.
async function lookalikes({ amount, date }) {
  const noon = new Date(`${date}T17:00:00Z`);
  const days = [-LOOKALIKE_DAYS, LOOKALIKE_DAYS].map((n) => etDateString(addETDays(noon, n)));
  const rows = await db('expenses').where({ amount }).whereBetween('expense_date', days).orderBy('id').select('id', 'vendor_name', 'expense_date');
  return rows.map((row) => ({ id: row.id, what: row.vendor_name || 'no vendor given', date: dateOnlyString(row.expense_date) }));
}

async function buildPlan(input) {
  const fields = readFields(input);
  if (fields.error) return fields;
  const category = await findCategory(input, fields);
  if (category.error) return category;
  const partial = require('../expense-categorizer').categoryDeductibleAmount(category.name, fields.amount);
  const alike = await lookalikes(fields);
  const { date, tax_year: taxYear, ...shown } = fields;
  return {
    preview: true,
    tool: 'enter_expense',
    ...shown,
    amount_text: dollars(fields.amount),
    expense_date: date,
    category: category.name,
    deductible: partial ?? fields.amount,
    other_tax_year: taxYear === etDateString().slice(0, 4) ? null : taxYear,
    lookalikes: alike.map(({ what, date: day }) => ({ what, date: day })),
    _version: { ...fields, category_id: category.id, category: category.name, deductible: partial ?? fields.amount, alike: alike.map((row) => row.id) },
    note: 'PREVIEW ONLY: nothing was saved.',
  };
}

const alikeText = (rows, amount) => `${rows.length === 1 ? 'An expense' : `${rows.length} expenses`} for ${amount} already in the books near that date: ${rows.slice(0, 3).map((r) => `${r.what} on ${r.date}`).join('; ')}. This adds another`;

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const amount = preview.amount_text;
  const lines = [
    ['billing', `Records ${amount}${preview.vendor ? ` paid to ${preview.vendor}` : ''} on ${preview.expense_date}`],
    ['operational', `For: ${preview.description}`],
    ['operational', `Category: ${preview.category}`],
    ['operational', `Paid with: ${PAID_BY[preview.paid_by]}`],
    ['billing', preview.deductible !== preview.amount && `Only ${dollars(preview.deductible)} of it counts as tax deductible`],
    ['operational', preview.other_tax_year && `Counts in the ${preview.other_tax_year} tax year, not this one`],
    ['operational', preview.lookalikes.length > 0 && alikeText(preview.lookalikes, amount)],
  ];
  return lines.filter(([, line]) => line).map(([kind, label]) => ({ kind, text: label }));
}

const UNKNOWN = { outcome_unknown: true, code: 'execution_interrupted', error: 'The expense may or may not have been saved. Check the Tax page’s Expenses tab before trying again.' };

async function checkAndSave(input, actionContext) {
  const pinned = input._verified_expense_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was saved: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('Something changed after the card was shown, so nothing was saved. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  // The body the Expenses tab sends.
  const body = {
    categoryId: plan._version.category_id, description: plan.description, amount: plan.amount,
    expenseDate: plan.expense_date, vendorName: plan.vendor, paymentMethod: plan.paid_by,
  };
  try {
    const { status, json } = await require('../../routes/admin-tax').createExpenseFromBar({ body, technicianId: actionContext.technicianId || null });
    if (status !== 200 || !json?.expense?.id) return { failed: true, code: 'not_saved', error: `The expense was not saved: ${json?.error || 'the books refused it'}` };
    return { success: true, expense_id: json.expense.id, note: `${dollars(json.expense.amount)} is in the books under ${plan.category}.` };
  } catch (err) {
    logger.error(`[intelligence-bar:enter-expense] handler failed (${err.code || err.name || 'error'})`);
    return UNKNOWN;
  }
}

// Another card for the same amount waits for nobody: it is refused, so no connection is held in a queue.
async function commit(input, actionContext) {
  let answer = null;
  try {
    await db.transaction(async (trx) => {
      const { rows } = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?)) AS free', ['ib.enter_expense', String(readAmount(input.amount))]);
      answer = rows[0].free
        ? await checkAndSave(input, actionContext)
        : refusal('Another expense for the same amount is being saved right now, so this one was not saved. Check it, then ask again for a fresh card.', 'preview_changed', { preview_changed: true });
    });
  } catch (err) {
    // Losing the lock's own connection afterwards does not change what the save answered.
    if (!answer) throw err;
  }
  return answer;
}

async function executeEnterExpenseTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'enter_expense') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refusal('Entering an expense from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibEnterExpenseLive()) return refusal('Entering expenses from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:enter-expense] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_saved', error: 'The expense could not be checked, so nothing was saved.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { ENTER_EXPENSE_TOOLS, executeEnterExpenseTool, cardLines };
