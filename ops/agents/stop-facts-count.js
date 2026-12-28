#!/usr/bin/env node
/**
 * READ-ONLY. How much callers and texters told us, and how much of it a stop can show (owner 2026-12-28, "look at all call
 * recordings, all texts"). Totals only: no name, number, address or word of any call or text is printed.
 *
 *   PROD_RO_URL=<restricted read-only url> node ops/agents/stop-facts-count.js
 *
 * Reads the stored call extractions and text bodies in one READ ONLY transaction. No model call, so no cost.
 */
const path = require('node:path');

const PAGE = 500;
const root = path.join(__dirname, '..', '..', 'server');

const has = (value) => typeof value === 'string' && value.trim() !== '';
const people = (x) => (Array.isArray(x.secondary_contacts) && x.secondary_contacts.length ? x.secondary_contacts : [x.secondary_contact]).filter(Boolean);
const named = (p) => has(p.first_name) || has(p.last_name) || has(p.name_full);

// One call -> the facts it holds, by label. `lines` = what the stop's box makes of it.
function factsOf(x, lines) {
  const said = people(x).filter((p) => named(p) && (p.on_site === true || p.role === 'tenant'));
  const shown = new Set(lines.map((line) => line.key));
  return {
    'names a tenant or on-site person': said.length > 0,
    '  with no phone number': said.some((p) => !has(p.phone_e164)),
    'the caller is the tenant': x.caller?.relationship_to_property === 'tenant',
    'says something about access': has(x.property?.access_notes),
    '  and the stop still leaves it out': has(x.property?.access_notes) && !shown.has('access'),
    'where, since when or what they tried': shown.has('pest'),
    'how to reach them': shown.has('contact_by'),
    'days that do not work': shown.has('away') || (x.scheduling?.blackout_dates || []).length > 0,
    'pets': shown.has('pets'),
    'do not spray or sensitive': shown.has('no_spray') || shown.has('sensitivity'),
  };
}

async function eachRow(trx, table, columns, scope, visit) {
  let after = null;
  for (;;) {
    const q = scope(trx(table)).orderBy('id').limit(PAGE).select('id', ...columns);
    const rows = await (after ? q.where('id', '>', after) : q);
    rows.forEach(visit);
    if (rows.length < PAGE) return;
    after = rows[rows.length - 1].id;
  }
}

async function countCalls(trx, noteLines) {
  const totals = {};
  let calls = 0;
  await eachRow(trx, 'call_log', ['ai_extraction_enriched as x'], (q) => q.where({ v2_extraction_status: 'valid' }).whereNotNull('ai_extraction_enriched'), ({ x }) => {
    if (!x || typeof x !== 'object' || x.meta?.is_spam === true) return;
    calls += 1;
    for (const [label, yes] of Object.entries(factsOf(x, noteLines(x)))) totals[label] = (totals[label] || 0) + (yes ? 1 : 0);
  });
  return { calls, totals };
}

async function countTexts(trx) {
  const texts = { all: 0, 'with a link': 0, 'with 3 or more digits in a row': 0 };
  await eachRow(trx, 'sms_log', ['message_body'], (q) => q.where({ direction: 'inbound' }).whereNotNull('customer_id'), ({ message_body: body }) => {
    texts.all += 1;
    if (/https?:\/\/|www\./i.test(body || '')) texts['with a link'] += 1;
    if (/\d{3}/.test(body || '')) texts['with 3 or more digits in a row'] += 1;
  });
  return texts;
}

async function main() {
  const connection = process.env.PROD_RO_URL;
  if (!connection) throw new Error('Set PROD_RO_URL to a read-only database url.');
  const { noteLines } = require(path.join(root, 'services/visit-call-notes'))._test;
  const knex = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 1 } });
  try {
    await knex.transaction(async (trx) => {
      const all = await trx('call_log').count('id as n').first();
      const { calls, totals } = await countCalls(trx, noteLines);
      const texts = await countTexts(trx);
      console.log(`Calls on file: ${all.n}. Read into facts: ${calls}.`);
      for (const [label, n] of Object.entries(totals)) console.log(`  ${label}: ${n}`);
      console.log(`Texts from customers: ${texts.all}`);
      for (const [label, n] of Object.entries(texts).slice(1)) console.log(`  ${label}: ${n}`);
    }, { readOnly: true });
  } finally { await knex.destroy(); await require(path.join(root, 'models/db')).destroy(); }
}

if (require.main === module) main().catch((err) => { console.error(err.code || err.message); process.exitCode = 1; });

module.exports = { factsOf };
