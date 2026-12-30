'use strict';

/**
 * The owner's AI subscriptions, worked out from the charges in the books (owner 2026-12-30: "add my current subscriptions
 * within the agent portal" and the API usage beside them). A charge says the company, the day and the amount. It never says
 * the account, so two plans at one price are told apart by the day of the month they bill, and the owner names each once
 * (ai_subscription_labels). Read-only on `expenses`.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { addDateOnlyDays, addMonthsSameDay, diffDateOnlyDays } = require('../utils/date-only');
const { readUsage } = require('./agent-control/usage-read');

const OTHER_DAYS = 30;
// A bank posts a charge up to a few days after the company makes it.
const EARLY_DAYS = 3;
const LATE_DAYS = 6;
// A receipt that came by email and the same charge from the bank, both booked.
const SAME_CHARGE_DAYS = 4;
// Days past its due day: until here a subscription with no new charge still counts, then it shows as not charged again, then it is gone.
const WAIT_DAYS = 4;
const GONE_DAYS = 7;
// Google One's storage plans and part-month upgrades cost less than any AI plan it sells.
const LEAST_PLAN = 15;
// Tax moves a price by less than this; another plan moves it by more.
const PRICE_MOVES = 0.15;

const wrong = (message, status) => Object.assign(new Error(message), { status });
const cents = (v) => Math.round(v * 100) / 100;

const KINDS = [
  [/claude sub/i, () => ({ company: 'anthropic', name: 'Claude', plan: true })],
  [/anthropic/i, () => ({ company: 'anthropic', name: 'Anthropic' })],
  [/chatgpt subscr/i, () => ({ company: 'openai', name: 'ChatGPT', plan: true })],
  [/chatgpt credit/i, () => ({ company: 'openai', name: 'ChatGPT credits' })],
  [/openai/i, () => ({ company: 'openai', name: 'OpenAI' })],
  [/google ?\*? ?one/i, ({ amount }) => (amount >= LEAST_PLAN ? { company: 'gemini', name: 'Google One', plan: true } : null)],
];

/** What an expense row paid for, or null when it is not AI. */
function kindOf(row) {
  const words = `${row.bank_words || ''} ${row.description || ''} ${row.vendor_name || ''}`;
  const match = KINDS.find(([pattern]) => pattern.test(words));
  return match ? match[1](row) : null;
}

// The part of a receipt number that stays the same for one billing account: "Invoice #ABCD1234-0012" → ABCD1234.
const payerOf = (description) => /invoice #(\w+)-\d+/i.exec(description || '')?.[1] || null;
const cardOf = (row) => (/\[Bank import [a-z-]*card-(\d{4})\]/i.exec(row.notes || '') || /card-(\d{4})$/i.exec(row.bank_account || ''))?.[1] || null;

function chargeOf(row) {
  const amount = Number(row.amount);
  const emailed = row.payment_method === 'invoice';
  return {
    ids: [row.id], kind: kindOf({ ...row, amount }), amount, day: row.day, card: cardOf(row), payer: payerOf(row.description), emailed,
    // The bank's line for this receipt was matched to it, so it was never booked on its own.
    linked: emailed && Boolean(row.bank_words),
    label: row.plan || row.account ? { plan: row.plan, account: row.account } : null,
  };
}

async function readCharges(conn) {
  const rows = await conn('expenses as e').leftJoin('ai_subscription_labels as l', 'l.expense_id', 'e.id')
    .leftJoin('bank_transactions as b', 'b.matched_expense_id', 'e.id')
    .where('e.amount', '>', 0)
    .whereRaw("concat_ws(' ', b.description, e.description, e.vendor_name) ~* ?", ['anthropic|claude|openai|chatgpt|google ?\\*? ?one'])
    .orderBy('e.expense_date').orderBy('e.created_at').orderBy('e.id')
    .select('e.id', 'e.description', 'e.vendor_name', 'e.amount', 'e.payment_method', 'e.notes', conn.raw("to_char(e.expense_date, 'YYYY-MM-DD') as day"), 'l.plan', 'l.account', 'b.description as bank_words', 'b.account_label as bank_account');
  return withBankedKinds(rows.map(chargeOf).filter((c) => c.kind));
}

// A receipt by email names only the company, and the bank says what it was for. So a receipt takes the kind of the bank's line
// for the same charge, a later receipt from a billing account the bank called a plan is that plan's, and any other stays as it is.
function withBankedKinds(charges) {
  const banked = charges.filter((c) => !c.emailed);
  const kindInBank = (receipt) => (receipt.linked ? receipt : banked.find((b) => b.kind.company === receipt.kind.company && b.amount === receipt.amount
    && b.day >= receipt.day && diffDateOnlyDays(receipt.day, b.day) <= SAME_CHARGE_DAYS))?.kind;
  const plans = new Map(charges.filter((c) => c.payer).map((c) => [c.payer, kindInBank(c)]).filter(([, kind]) => kind?.plan));
  return charges.map((c) => ({ ...c, kind: (c.emailed && kindInBank(c)) || plans.get(c.payer) || c.kind }));
}

// One charge booked from its emailed receipt and again from the bank becomes one.
function withoutDoubles(charges) {
  const kept = [];
  for (const charge of charges) {
    const twin = !charge.linked && kept.find((k) => !k.linked && k.ids.length === 1 && k.emailed !== charge.emailed && k.kind.name === charge.kind.name
      && k.amount === charge.amount && diffDateOnlyDays(k.day, charge.day) <= SAME_CHARGE_DAYS && (k.emailed || k.day === charge.day));
    if (!twin) kept.push({ ...charge });
    else Object.assign(twin, { ids: [...twin.ids, ...charge.ids], card: twin.card || charge.card, payer: twin.payer || charge.payer, label: charge.label || twin.label });
  }
  return kept;
}

// Days off a bill's own day. A bank can post late but hardly early, so a day early counts double.
const misses = (late) => (late < 0 ? -2 * late : late);

// The day a subscription bills next. It has one charge a month, so each of the latest says which day it bills on. The one that
// explains the others best is used; a short month shortens only its own.
function nextDay(charges) {
  const days = charges.slice(-6).map((c) => c.day);
  const misfit = (from) => days.reduce((sum, day, i) => sum + misses(diffDateOnlyDays(addMonthsSameDay(days[from], i - from), day)), 0);
  const best = days.map((_, i) => i).sort((a, b) => misfit(a) - misfit(b) || b - a)[0];
  return addMonthsSameDay(days[best], days.length - best);
}

const samePrice = (a, b) => Math.abs(a - b) <= b * PRICE_MOVES;
const labelledCharge = ({ charges }) => charges.findLast((c) => c.label);
const labelOf = (sub) => labelledCharge(sub)?.label;
// A plan name goes with its price: after an upgrade or a downgrade the old name would be wrong, and the account is not.
function planOf(sub) {
  const named = labelledCharge(sub);
  const { amount } = sub.charges.at(-1);
  return named && samePrice(amount, named.amount) ? named.label.plan : null;
}

const payerOfSub = ({ charges }) => charges.find((c) => c.payer)?.payer;

// How badly a charge misses a subscription's next bill, or null when it cannot be that bill.
function daysOff(sub, charge) {
  const payer = payerOfSub(sub);
  if (sub.charges[0].kind.name !== charge.kind.name || (payer && charge.payer && payer !== charge.payer)) return null;
  const off = diffDateOnlyDays(nextDay(sub.charges), charge.day);
  return off >= -EARLY_DAYS && off <= LATE_DAYS ? misses(off) : null;
}

// Two plans can bill on one day. What a charge shares with a subscription's last one decides, in this order.
function likeness(sub, charge) {
  const last = sub.charges.at(-1);
  return [payerOfSub(sub) === charge.payer && Boolean(charge.payer), last.amount === charge.amount, -daysOff(sub, charge), last.card === charge.card].map(Number);
}
const closest = (a, b) => b.map((v, i) => v - a[i]).find(Boolean) || 0;

/** Plan charges → subscriptions: a charge joins the one it is most like among those it is due for, or starts its own. */
function subscriptionsOf(charges) {
  const found = [];
  charges.forEach((charge, at) => {
    // One at another price leaves a subscription to a charge still to come that has its price.
    const later = charges.slice(at + 1);
    const awaited = (sub) => sub.charges.at(-1).amount !== charge.amount
      && later.some((c) => c.amount === sub.charges.at(-1).amount && daysOff(sub, c) !== null);
    const [best] = found.filter((sub) => daysOff(sub, charge) !== null && !awaited(sub))
      .sort((a, b) => closest(likeness(a, charge), likeness(b, charge)));
    if (best) best.charges.push(charge);
    else found.push({ charges: [charge] });
  });
  return found;
}

const accountOf = (sub) => labelOf(sub)?.account?.toLowerCase();
const sameAccount = (a, b) => Boolean(accountOf(a)) && accountOf(a) === accountOf(b) && a.charges[0].kind.name === b.charges[0].kind.name;
// Charged again at its own price after the other one began, so both are being paid.
const stillPaid = (sub, other) => sub.charges.some((c, i) => i > 0 && c.day > other.charges[0].day && samePrice(c.amount, sub.charges[i - 1].amount));

// When a plan is charged on a new day (an upgrade, a downgrade, a restart), the owner gives that charge the same account and the
// newest one stands for both, so the old plan is not counted beside the new. Two that are both still paid stay two.
function onePerAccount(subs) {
  const kept = [];
  for (const sub of subs) {
    const at = kept.findIndex((k) => sameAccount(k, sub) && !stillPaid(k, sub));
    if (at < 0) kept.push(sub);
    else {
      const [older, newer] = kept[at].charges.at(-1).day <= sub.charges.at(-1).day ? [kept[at], sub] : [sub, kept[at]];
      kept[at] = { ...newer, before: [...(older.before || []), ...(newer.before || []), ...older.charges] };
    }
  }
  return kept;
}

function stateOf(due, today) {
  if (due >= today) return 'renews';
  return diffDateOnlyDays(due, today) <= WAIT_DAYS ? 'due' : 'stopped';
}

function subscriptionRow(sub, today) {
  const { charges, before = [] } = sub;
  const last = charges.at(-1);
  const due = nextDay(charges);
  const all = [...before, ...charges].sort((a, b) => a.day.localeCompare(b.day));
  return {
    id: last.ids[0], company: last.kind.company, name: last.kind.name, amount: last.amount,
    plan: planOf(sub), account: labelOf(sub)?.account || null, due, state: stateOf(due, today), last: last.day,
    charges: all.slice(-4).reverse().map(({ day, amount, card }) => ({ day, amount, card })),
  };
}

function otherRows(charges, today) {
  const from = addDateOnlyDays(today, -OTHER_DAYS);
  const rows = new Map();
  for (const { kind, amount, day } of charges.filter((c) => !c.kind.plan && c.day > from)) {
    const row = rows.get(kind.name) || { company: kind.company, name: kind.name, amount: 0 };
    rows.set(kind.name, { ...row, amount: cents(row.amount + amount), last: day });
  }
  return [...rows.values()].sort((a, b) => b.amount - a.amount);
}

const API_COMPANIES = ['anthropic', 'openai', 'gemini'];
async function apiCost(conn, now) {
  const { costed, rows } = await readUsage({ window: '30d', now, conn });
  if (!costed) return null;
  const sum = (list, key) => cents(list.reduce((t, r) => t + (r[key] || 0), 0));
  const companies = [...API_COMPANIES, null].map((company) => ({
    company, usd: sum(rows.filter((r) => (company ? r.provider === company : !API_COMPANIES.includes(r.provider))), 'usd'),
  })).filter((c) => c.usd > 0).sort((a, b) => b.usd - a.usd);
  return { days: 30, usd: sum(rows, 'usd'), creditUsd: sum(rows, 'creditUsd'), mainUsd: sum(rows, 'mainUsd'), unpricedCalls: sum(rows, 'unpricedCalls'), companies };
}

/** GET /admin/agents/subscriptions */
async function list({ now = new Date(), conn = db } = {}) {
  const today = etDateString(now);
  const [read, api] = await Promise.all([readCharges(conn), apiCost(conn, now)]);
  const charges = withoutDoubles(read);
  const rows = onePerAccount(subscriptionsOf(charges.filter((c) => c.kind.plan))).map((sub) => subscriptionRow(sub, today))
    .sort((a, b) => a.name.localeCompare(b.name) || a.due.localeCompare(b.due));
  return {
    subscriptions: rows.filter((r) => r.state !== 'stopped'),
    stopped: rows.filter((r) => r.state === 'stopped' && diffDateOnlyDays(r.due, today) <= GONE_DAYS),
    other: otherRows(charges, today),
    api,
  };
}

function textOrNull(value, max, name) {
  if (value == null) return null;
  if (typeof value !== 'string') throw wrong(`${name} must be text.`, 400);
  if (value.trim().length > max) throw wrong(`${name} is longer than ${max} characters.`, 400);
  return value.trim() || null;
}

/** Name a subscription's plan and account. Kept on every charge it has, so a charge taken out of the books does not lose it. */
async function label(id, body = {}, { now = new Date(), conn = db } = {}) {
  const plan = textOrNull(body?.plan, 60, 'Plan');
  const account = textOrNull(body?.account, 120, 'Account');
  const charges = withoutDoubles(await readCharges(conn)).filter((c) => c.kind.plan);
  const sub = onePerAccount(subscriptionsOf(charges)).find((s) => [...s.charges, ...(s.before || [])].some((c) => c.ids.includes(id)));
  if (!sub) throw wrong('That subscription is not in the books anymore.', 404);
  const rowsOf = (list, planFor) => list.flatMap((c) => c.ids.map((expense_id) => ({ expense_id, plan: planFor(c), account, updated_at: now })));
  // A plan it replaced moves to the new account with it and keeps its own name.
  const rows = [...rowsOf(sub.charges, () => plan), ...rowsOf(sub.before || [], (c) => c.label?.plan || null)];
  await conn('ai_subscription_labels').insert(rows).onConflict('expense_id').merge(['plan', 'account', 'updated_at']);
  await conn('ai_subscription_labels').whereNull('plan').whereNull('account').del();
  return { saved: true };
}

module.exports = { label, list };
