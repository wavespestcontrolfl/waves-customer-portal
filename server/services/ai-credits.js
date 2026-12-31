'use strict';

/**
 * The API credit left on each of the owner's AI accounts, as he reads it on the company's page and saves it (owner 2026-12-30:
 * "Add those"). No company reports it to the portal, so each one keeps the day it was read. A credit that comes with a plan also
 * has the plan and its price: ai-subscriptions.js shows the plan from it when the charge is not in the books.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');

const COMPANIES = ['anthropic', 'openai', 'gemini'];
const MOST = 1000000;
const GONE = 'That credit is not there anymore.';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const wrong = (message, status) => Object.assign(new Error(message), { status });

function textOrNull(value, max, name) {
  if (value == null) return null;
  if (typeof value !== 'string') throw wrong(`${name} must be text.`, 400);
  if (value.trim().length > max) throw wrong(`${name} is longer than ${max} characters.`, 400);
  return value.trim() || null;
}

function moneyOrNull(value, name) {
  const text = String(value ?? '').replace(/[$,\s]/g, '');
  if (!text) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(text) || Number(text) > MOST) throw wrong(`${name} must be an amount, such as 12.50.`, 400);
  return Number(text);
}

function dayOrNull(value, name) {
  const text = textOrNull(value, 10, name);
  if (text && !validDateOnly(text)) throw wrong(`${name} is not a date.`, 400);
  return text;
}

const PROBLEMS = [
  [(row) => !COMPANIES.includes(row.company), 'Pick a company.'],
  [(row) => !row.account, 'Add the account.'],
  [(row) => row.credit_left == null, 'Add the credit left.'],
  [(row) => row.credit_total != null && row.credit_left > row.credit_total, 'Credit left is more than the full amount.'],
  [(row) => row.price && !(row.plan && row.expires_on), 'A plan price needs the plan and the day the credit expires.'],
];

function checked(body, now) {
  const row = {
    company: body?.company, account: textOrNull(body?.account, 120, 'Account'),
    credit_left: moneyOrNull(body?.left, 'Credit left'), credit_total: moneyOrNull(body?.total, 'Out of'), expires_on: dayOrNull(body?.expiresOn, 'Expires'),
    plan: textOrNull(body?.plan, 60, 'Plan'), price: moneyOrNull(body?.price, 'Plan price') || null, noted_on: etDateString(now), updated_at: now,
  };
  const problem = PROBLEMS.find(([bad]) => bad(row));
  if (problem) throw wrong(problem[1], 400);
  return row;
}

// One credit with a plan and one without for each account (ai_credits_one_each).
const once = (err) => {
  throw err.code === '23505' ? wrong('That account already has this credit. Open it to change it.', 400) : err;
};

const amount = (value) => (value == null ? null : Number(value));
async function list({ conn = db } = {}) {
  const rows = await conn('ai_credits').orderByRaw('expires_on nulls last, company, account, id')
    .select('*', conn.raw("to_char(expires_on, 'YYYY-MM-DD') as expires"), conn.raw("to_char(noted_on, 'YYYY-MM-DD') as noted"));
  return rows.map((r) => ({
    id: r.id, company: r.company, account: r.account, plan: r.plan, price: amount(r.price), left: amount(r.credit_left), total: amount(r.credit_total),
    expiresOn: r.expires, notedOn: r.noted,
  }));
}

async function add(body, { now = new Date(), conn = db } = {}) {
  const [{ id }] = await conn('ai_credits').insert(checked(body, now)).returning('id').catch(once);
  return { id };
}

async function change(id, body, { now = new Date(), conn = db } = {}) {
  const row = checked(body, now);
  if (!UUID.test(id) || !(await conn('ai_credits').where({ id }).update(row).catch(once))) throw wrong(GONE, 404);
  return { id };
}

// A credit with a plan always has both names, so a cleared one stays as it was.
async function rename(credit, { plan, account }, { now, conn }) {
  await conn('ai_credits').where({ id: credit.id }).update({ plan: plan || credit.plan, account: account || credit.account, updated_at: now }).catch(once);
}

async function remove(id, { conn = db } = {}) {
  if (!UUID.test(id) || !(await conn('ai_credits').where({ id }).del())) throw wrong(GONE, 404);
  return { deleted: true };
}

module.exports = { add, change, list, remove, rename, textOrNull, wrong };
