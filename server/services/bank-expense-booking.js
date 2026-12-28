/**
 * Books a staged bank debit as an expense. One path for both callers: the
 * operator's create-expense (routes/admin-tax.js) and bookAlwaysExpenses(),
 * which books the charges of a payee the owner marked Always by itself.
 */
const db = require('../models/db');
const logger = require('./logger');
const bankImport = require('./bank-import');
const taxLedgerRules = require('./tax-ledger-rules');
const sharedBills = require('./tax-shared-bills');
const { categoryDeductibleAmount } = require('./expense-categorizer');
const { dateCellStr } = require('./pnl-report');
const { taxPeriodFor } = require('../utils/tax-period');

const MAX_ALWAYS_PER_PASS = 100; // the next hourly sync continues
const ALWAYS_PAGE = 500;

// A charge an Always rule may book without a person. It waits out the
// matcher's date window first, so a receipt entered or emailed a few days
// late is linked to the charge, never booked beside it. A row someone
// unlinked, a link the matcher reverted, an expense deleted after booking and
// a row parked for the owner's own link all stay the owner's to decide, as
// does anything in a tax year marked filed or a closed month.
const ALWAYS_BOOKABLE_SQL = `${taxLedgerRules.DECIDABLE_SQL} and ${taxLedgerRules.NOT_DECIDED_SQL}
  and not jsonb_exists_any(suggestion, array['lastUnlink','autoRevert','expenseDeleted','manualLink'])
  and txn_date < (now() at time zone 'America/New_York')::date - ${bankImport.EXPENSE_DATE_WINDOW_DAYS}
  and not exists (select 1 from tax_years y where y.status = 'filed' and y.tax_year = extract(year from txn_date))
  and not exists (select 1 from gl_periods p where p.status in ('soft_closed','locked') and p.period_month = to_char(txn_date, 'YYYY-MM'))`;
const ALWAYS_RULE = { source: 'owner', kind: 'expense', enabled: true };

function claimLost(message) {
  return Object.assign(new Error(message), { code: 'CLAIM_LOST' });
}

// Judged again inside the booking: the rule can be switched off or changed,
// and a receipt entered, after the pass read the row.
async function assertStillAlways(trx, row, rule) {
  const live = await trx('tax_ledger_rules').where({ id: rule.id, category_id: rule.category_id, pattern: rule.pattern, ...ALWAYS_RULE }).forShare().first('id');
  if (!live) throw claimLost('the Always rule changed');
  const candidates = await bankImport.surveyExpenseCandidatesForRow(row, { expenseIds: [], payoutIds: [] }, trx);
  if (candidates.length) throw claimLost('an expense already entered may be this charge');
}

// A shared bill fills in a category only when none was picked or suggested,
// and cuts the deductible to its business share after the category's own
// partial rule.
async function categoryAndDeductible(row, categoryId) {
  const bill = sharedBills.matchBill(row.description, await sharedBills.loadEnabledBills());
  const finalCategoryId = categoryId || bill?.category_id || null;
  let deductible = parseFloat(row.amount);
  if (finalCategoryId) {
    const cat = await db('expense_categories').where({ id: finalCategoryId }).first('name');
    if (!cat) return { error: [400, 'unknown categoryId'] };
    const partial = categoryDeductibleAmount(cat.name, deductible);
    if (partial !== null) deductible = partial;
  }
  if (!bill) return { categoryId: finalCategoryId, deductible };
  return { categoryId: finalCategoryId, deductible: sharedBills.shareOf(deductible, bill.business_pct), noteSuffix: sharedBills.sharedNote(bill) };
}

// Insert + claim in ONE transaction with a CAS on status='unmatched'.
async function insertExpenseAndClaim({ row, categoryId, usedAi, deductible, noteSuffix = '', txnPeriod, fromLedger, ownerRule, expectedCategoryId, alwaysRule = null }) {
  return db.transaction(async trx => {
    if (alwaysRule) await assertStillAlways(trx, row, alwaysRule);
    const [inserted] = await trx('expenses').insert({
      category_id: categoryId,
      description: row.description.slice(0, 300),
      amount: row.amount,
      tax_deductible_amount: deductible,
      expense_date: txnPeriod.date,
      vendor_name: row.description.slice(0, 200),
      // debit-card/ACH spend from checking books as 'ach'; card accounts as 'card'
      payment_method: row.account_type === 'card' ? 'card' : 'ach',
      tax_year: txnPeriod.tax_year,
      quarter: txnPeriod.quarter,
      notes: `[Bank import ${row.account_label}]${usedAi ? ' [AI-categorized — verify]' : ''}${alwaysRule ? ' [Always rule]' : ''}${noteSuffix}`,
    }).returning('*');
    let claim = trx('bank_transactions')
      .where({ id: row.id, status: 'unmatched' })
      .whereRaw(bankImport.BANK_CHANGE_UNRESOLVED_SQL_NOT)
      // an Income decision is never an expense, from any tab
      .whereRaw("coalesce(suggestion ->> 'decision', '') <> 'income'");
    // the Inbox's Business action is two requests (decide = preflight, then
    // this claim). Business is offered on the Later shelf too, so a Later
    // decision is the one this action replaces (its shelf key goes with
    // it); any other decision made in between is the newer owner action
    // and wins, so the claim repeats the check
    const patch = { status: 'created_expense', matched_expense_id: inserted.id, match_method: 'created', matched_at: new Date(), updated_at: new Date() };
    if (fromLedger) {
      claim = claim.whereRaw(taxLedgerRules.MATCHER_EXAMINED_SQL).whereRaw(taxLedgerRules.NO_LIVE_CANDIDATES_SQL).whereRaw(taxLedgerRules.NOT_DECIDED_OR_LATER_SQL);
      // an untouched default books the category the Inbox showed, or nothing
      if (expectedCategoryId !== undefined) claim = claim.whereRaw("coalesce(suggestion ->> 'categoryId', '') = ?", [expectedCategoryId || '']);
      // the owner's decision supersedes the rule reading the row carried
      // (and the Later keys): a row reopened later (its expense deleted)
      // starts clean, so the next rule pass classifies it afresh instead
      // of skipping a stale stamp. A transfer rule's flag and reason
      // (ignore + reason, the keys the matcher's own flag uses) go with
      // the rule, judged on the stored row: a reopened row must never read
      // as a matcher-flagged transfer the seeds then defer to
      patch.suggestion = bankImport.suggestionMerge({}, [...taxLedgerRules.LATER_KEYS, ...bankImport.LEDGER_RULE_KEYS, ...bankImport.LEDGER_RULE_CATEGORY_KEYS],
        { alsoWhen: { sql: "coalesce(suggestion->'rule'->>'kind','') = 'transfer'", keys: ['ignore', 'reason'] } });
    }
    if (alwaysRule) claim = claim.whereRaw(ALWAYS_BOOKABLE_SQL).whereRaw("suggestion -> 'rule' ->> 'id' = ?", [alwaysRule.id]);
    const claimed = await claim.update(patch);
    if (!claimed) {
      throw claimLost('row was matched by someone else mid-flight'); // rolls the expense insert back with it
    }
    if (ownerRule) await taxLedgerRules.createRule({ ...ownerRule, conn: trx });
    return inserted;
  });
}

// true when the charge was booked; one that cannot be stays in the Inbox.
async function bookOneAlways({ row, rule }) {
  try {
    const txnPeriod = taxPeriodFor(dateCellStr(row.txn_date));
    const category = await categoryAndDeductible(row, rule.category_id);
    if (!txnPeriod || category.error) return false;
    await insertExpenseAndClaim({
      row, ...category, usedAi: false, txnPeriod, fromLedger: true, expectedCategoryId: rule.category_id, alwaysRule: rule,
    });
    return true;
  } catch (err) {
    if (err.code !== 'CLAIM_LOST') logger.warn(`[bank-expense] Always charge ${row.id} not booked: ${err.message}`);
    return false;
  }
}

// One page of rows carrying an owner's Always expense rule, oldest first.
function alwaysRowsPage(after) {
  const page = db('bank_transactions')
    .join('tax_ledger_rules as r', db.raw("r.id::text = suggestion -> 'rule' ->> 'id'"))
    .where({ 'bank_transactions.status': 'unmatched', direction: 'debit' })
    .where({ 'r.source': ALWAYS_RULE.source, 'r.kind': ALWAYS_RULE.kind, 'r.enabled': ALWAYS_RULE.enabled })
    .whereRaw("r.category_id::text = suggestion ->> 'categoryId'")
    .whereRaw(ALWAYS_BOOKABLE_SQL)
    .orderBy('txn_date', 'asc').orderBy('bank_transactions.id', 'asc')
    .limit(ALWAYS_PAGE)
    .select('bank_transactions.*');
  return after ? page.whereRaw('(txn_date, bank_transactions.id) > (?::date, ?::uuid)', [dateCellStr(after.txn_date), after.id]) : page;
}

// The rule a row carries was judged when the row was last examined. The rules
// are matched again here: an edited pattern, or another rule that now wins,
// leaves the charge in the Inbox. Every page is read until the pass is full,
// so charges left behind this way never hold up the newer ones.
async function bookableCharges() {
  const compiled = taxLedgerRules.compileRules(await taxLedgerRules.loadRules());
  const charges = [];
  let rows = [];
  do {
    rows = await alwaysRowsPage(rows.at(-1));
    const matched = await taxLedgerRules.matchPage(compiled, rows.map((row) => row.description));
    if (!matched) break; // matching ran out of time: the next pass retries
    charges.push(...rows
      .map((row, i) => ({ row, rule: taxLedgerRules.matchRule(row.description, compiled, row.direction, matched[i]) }))
      .filter(({ row, rule }) => rule && rule.id === row.suggestion.rule.id));
  } while (rows.length === ALWAYS_PAGE && charges.length < MAX_ALWAYS_PER_PASS);
  return charges.slice(0, MAX_ALWAYS_PER_PASS);
}

// Runs after every rule pass, and is never a reason that pass (or the
// decision before it) fails.
async function bookAlwaysExpenses() {
  let booked = 0;
  try {
    for (const charge of await bookableCharges()) booked += (await bookOneAlways(charge)) ? 1 : 0;
  } catch (err) {
    logger.warn(`[bank-expense] Always pass failed: ${err.message}`);
  }
  if (booked) logger.info(`[bank-expense] ${booked} Always charge(s) booked`);
  return booked;
}

module.exports = { categoryAndDeductible, insertExpenseAndClaim, bookAlwaysExpenses };
