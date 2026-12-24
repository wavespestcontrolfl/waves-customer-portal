/**
 * Which bank deposit is which check. Pure rules, no database: check-deposit-reconciler.js runs them on each hourly pass and again on
 * fresh reads under its locks before it writes (owner 2026-12-24 "fix checks").
 *
 * A READING of a deposit is one waiting check of the same amount, or two or more automatic checks of ONE customer (different bills,
 * marked paid one by one, never two different check numbers) that add up to it. Then:
 *   match     one reading, and none of its checks could be another deposit; or as many deposits as same-amount checks: paired in date
 *             order, so no question is left hanging once every deposit has arrived.
 *   question  anything else that has a reading: a person says which check it is.
 *   explained a check payment with no check record (an old one, a payer statement, an account credit) accounts for the deposit:
 *             nothing to match, ask or suggest. Such payments compete for deposits like any check, so a tie with a waiting check is asked.
 */
const { etDateString, parseETDateTime, addETDays, dateOnlyString } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { RECORD_CHECK_SOURCE } = require('./check-deposit-auto');

// Days a deposit may come before and after the check's date. The office often marks a bill paid after the deposit, so every check except
// one from the Record check window looks further back. 14 days came from replaying Oct-Dec 2026: 21 doubled the questions and matched fewer.
const RECORD_CHECK_WINDOW = { before: 2, after: 14 };
const MARKED_PAID_WINDOW = { before: 14, after: 14 };
// More waiting checks than this for one customer: no sums are tried (each one can still match by itself).
const MAX_CHECKS_FOR_SUMS = 10;

function toDay(value) { const s = dateOnlyString(value); return s && validDateOnly(s) ? s : null; }
function shiftEtDay(dateStr, days) { const c = toDay(dateStr); return c ? etDateString(addETDays(parseETDateTime(`${c}T12:00`), days)) : null; }
function windowOf(check) { return check.source === RECORD_CHECK_SOURCE ? RECORD_CHECK_WINDOW : MARKED_PAID_WINDOW; }
function inCheckWindow(depositDay, check) {
  const received = toDay(check.received_date);
  const { before, after } = windowOf(check);
  return Boolean(depositDay && received && depositDay >= shiftEtDay(received, -before) && depositDay <= shiftEtDay(received, after));
}

const depositId = (deposit) => String(deposit.plaid_transaction_id);
const depositCents = (deposit) => Math.round(Number(deposit.amount) * 100);
const centsOf = (check) => Number(check.amount_cents);
const readingKey = (checks) => checks.map((c) => String(c.id)).sort().join('+');
const byDate = (field) => (a, b) => String(toDay(a[field])).localeCompare(String(toDay(b[field]))) || String(a.id).localeCompare(String(b.id));

// Parts of one piece of paper: different bills, and no two different check numbers.
const canBeOneCheck = (a, b) => a.invoice_id !== b.invoice_id && (!a.check_number || !b.check_number || a.check_number === b.check_number);
// Every set of two or more such checks that adds up to exactly `target` cents.
function sumsTo(checks, target, picked = []) {
  if (target === 0) return picked.length > 1 ? [picked] : [];
  return checks.flatMap((check, i) => (centsOf(check) > target || !picked.every((p) => canBeOneCheck(p, check))
    ? [] : sumsTo(checks.slice(i + 1), target - centsOf(check), [...picked, check])));
}

function readingsFor(deposit, checks) {
  const cents = depositCents(deposit);
  const near = checks.filter((check) => inCheckWindow(toDay(deposit.txn_date), check));
  const byCustomer = new Map();
  for (const check of near) {
    if (check.source === RECORD_CHECK_SOURCE || !check.invoice_id || !check.customer_id) continue;
    const key = `${check.customer_id}:${Boolean(check.unrecorded)}`;
    byCustomer.set(key, [...(byCustomer.get(key) || []), check]);
  }
  const sums = [...byCustomer.values()].filter((list) => list.length <= MAX_CHECKS_FOR_SUMS).flatMap((list) => sumsTo(list, cents));
  return [...near.filter((check) => centsOf(check) === cents).map((check) => [check]), ...sums];
}

// Payments without a check record, where no waiting check competes: each accounts for the nearest deposit it could be.
function explainedByPayments(group) {
  const daysApart = (deposit, checks) => Math.abs(Date.parse(toDay(deposit.txn_date)) - Date.parse(toDay(checks[0].received_date)));
  const options = group.flatMap(({ deposit, readings }) => readings.map((checks) => ({ deposit, checks })))
    .sort((a, b) => a.checks.length - b.checks.length || daysApart(a.deposit, a.checks) - daysApart(b.deposit, b.checks) || byDate('txn_date')(a.deposit, b.deposit));
  const explained = new Set();
  const used = new Set();
  for (const { deposit, checks } of options) {
    if (explained.has(depositId(deposit)) || checks.some((check) => used.has(check.id))) continue;
    explained.add(depositId(deposit));
    checks.forEach((check) => used.add(check.id));
  }
  return explained;
}

// Deposits that compete for the same checks, directly or through one another.
function connectedGroups(entries) {
  let groups = [];
  for (const entry of entries) {
    const checkIds = new Set(entry.readings.flat().map((check) => check.id));
    const linked = groups.filter((group) => [...checkIds].some((id) => group.checkIds.has(id)));
    groups = groups.filter((group) => !linked.includes(group));
    groups.push({ entries: [...linked.flatMap((group) => group.entries), entry], checkIds: new Set([...linked.flatMap((group) => [...group.checkIds]), ...checkIds]) });
  }
  return groups.map((group) => group.entries);
}

// The one certain pairing of a group, or null when a person has to say.
function certainPairs(group) {
  if (group.length === 1 && group[0].readings.length === 1) return [{ deposit: group[0].deposit, checks: group[0].readings[0] }];
  const readings = group.flatMap((entry) => entry.readings);
  if (readings.some((reading) => reading.length > 1)) return null;
  const checks = [...new Map(readings.map(([check]) => [check.id, check])).values()].sort(byDate('received_date'));
  if (checks.length !== group.length) return null;
  const inOrder = [...group].sort((a, b) => byDate('txn_date')(a.deposit, b.deposit));
  if (!inOrder.every((entry, i) => entry.readings.some(([check]) => check.id === checks[i].id))) return null;
  return inOrder.map((entry, i) => ({ deposit: entry.deposit, checks: [checks[i]] }));
}

/**
 * deposits    open mobile deposits; checks: waiting check records { id, customer_id, invoice_id, amount_cents, received_date, source }
 * unrecorded  check payments without a check record, same shape
 * notThese    Map deposit id -> Set of check ids a person already said it is not
 * claimable   false for a deposit something else may own: it still counts as a deposit, but is never matched or asked about
 */
function planDeposits({ deposits, checks, unrecorded = [], notThese = new Map(), claimable = () => true }) {
  const pool = [...checks, ...unrecorded.map((payment) => ({ ...payment, unrecorded: true }))];
  const entries = deposits
    .map((deposit) => ({ deposit, readings: readingsFor(deposit, pool.filter((check) => !notThese.get(depositId(deposit))?.has(String(check.id)))) }))
    .filter((entry) => entry.readings.length);
  const recorded = (reading) => !reading[0].unrecorded;
  const plan = { matches: [], questions: [], explained: new Set() };
  for (const group of connectedGroups(entries)) {
    if (!group.some((entry) => entry.readings.some(recorded))) { explainedByPayments(group).forEach((id) => plan.explained.add(id)); continue; }
    const pairs = certainPairs(group);
    // Asked: only the waiting checks can be picked. A deposit that only a payment without a record fits is explained by it.
    const answers = pairs || group.map((entry) => ({ deposit: entry.deposit, readings: entry.readings.filter(recorded) }));
    for (const answer of answers) {
      if (pairs ? answer.checks[0].unrecorded : !answer.readings.length) plan.explained.add(depositId(answer.deposit));
      else if (claimable(answer.deposit)) plan[pairs ? 'matches' : 'questions'].push(answer);
    }
  }
  return plan;
}

module.exports = { toDay, shiftEtDay, windowOf, depositId, depositCents, readingKey, readingsFor, planDeposits, MARKED_PAID_WINDOW };
