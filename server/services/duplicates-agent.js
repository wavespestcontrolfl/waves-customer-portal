'use strict';

/**
 * The duplicates agent's answers (owner 2026-12-24: "an agent that handles these ... ok go ahead"). A job on the office Mac
 * reads each open pair twice, blind, on the Claude plan, and leaves ONE done row in `notifications` with what it proposes.
 * This file is the only thing that acts on it, and all it can do is tie two different people to one home.
 *
 * The model's word is never enough. A tie is written only when both readings agreed with high confidence (the Mac sends no
 * others) and, on the records as they are now, under lock: both exist, they share a saved address, their names differ, the
 * quoted line names a relationship and is in their own call or lead notes word for word, and no person has answered the pair (home-people.js).
 * It never merges, never says "same person", and never touches a contact, a bill, a visit or a permission to text.
 */

const db = require('../models/db');
const logger = require('./logger');
const { fullName } = require('./admin-alert-names');
const { HomePeopleError, setHomePerson } = require('./home-people');

const AGENT = 'duplicates-agent';
const MAX_TIES = 25;
const MIN_QUOTE = 15;
// The quote has to say who they are to each other: a true line about spiders proves nothing about two people.
const RELATION = /\b(wife|husband|spouse|partner|fianc\w*|girlfriend|boyfriend|mother|father|mom|dad|parents?|son|daughter|brother|sister|family|roommate|tenants?|renters?|landlord|owners?|property manager|realtor|agent|broker|lender|loan officer|buyers?|sellers?|resident)\b/i;
const NOTES = [
  { table: 'call_log', columns: ['call_summary', 'ai_summary', 'lead_synopsis'] },
  { table: 'leads', columns: ['transcript_summary', 'lead_synopsis'] },
];

const plain = (text) => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
const refuse = (code, message) => { throw new HomePeopleError(code, message); };

/** The agent's newest run since `since`: { ranAt, readPairs, model, write, ties }, or null when it did not run. */
async function latestAgentRun(since, conn = db) {
  const row = await conn('notifications').where({ recipient_type: 'admin' }).where('created_at', '>=', since)
    .whereRaw("metadata->>'opsJob' = ?", [AGENT]).orderBy('created_at', 'desc').first('created_at', 'metadata');
  return row ? { ranAt: row.created_at, ...row.metadata.run } : null;
}

// Word for word, in the two customers' own notes. A short scrap ("yes", a name) proves nothing.
async function quoteIsInNotes(trx, ids, quote) {
  const words = plain(quote);
  if (words.length < MIN_QUOTE || !RELATION.test(words)) return false;
  for (const { table, columns } of NOTES) {
    const rows = await trx(table).whereIn('customer_id', ids).select(columns);
    if (rows.some((row) => columns.some((column) => plain(row[column]).includes(words)))) return true;
  }
  return false;
}

async function writeTie({ homeId, personId, role, quote }, conn) {
  return conn.transaction(async (trx) => {
    const both = await trx('customers').whereIn('id', [homeId, personId]).whereNull('deleted_at').orderBy('id').forShare().select('id', 'first_name', 'last_name');
    const names = both.map((row) => plain(fullName(row)));
    if (both.length !== 2 || !names[0] || !names[1]) refuse('gone', 'One record was merged, or has no name.');
    if (names[0] === names[1]) refuse('same_name', 'Two records with one name are for a person to answer.');
    if (!await quoteIsInNotes(trx, [homeId, personId], quote)) refuse('no_quote', 'The quoted line is not in their notes.');
    const row = await setHomePerson({ homeId, personId, role, source: 'agent', setBy: AGENT, quote: String(quote).trim() }, trx);
    if (!row.address_key) refuse('two_addresses', 'They do not share a saved address.');
    return row;
  });
}

/** Write what the run proposes. Returns { tied, refused: [code] }; a pair already tied is left as it is. */
async function applyAgentTies(run, conn = db) {
  const result = { tied: 0, refused: [] };
  if (!run?.write) return result;
  for (const tie of (run.ties || []).slice(0, MAX_TIES)) {
    try {
      const standing = await conn('home_people').whereNull('removed_at').whereIn('customer_id', [tie.homeId, tie.personId])
        .whereIn('person_customer_id', [tie.homeId, tie.personId]).first('id');
      if (standing) continue;
      await writeTie(tie, conn);
      result.tied += 1;
    } catch (err) {
      // One bad proposal never stops the others. A code only: the message of a database error can hold a customer's words.
      result.refused.push(err.code || err.name);
    }
  }
  logger.info(`[duplicates-agent] tied ${result.tied}, refused ${result.refused.length} (${result.refused.join(', ') || 'none'})`);
  return result;
}

module.exports = { AGENT, latestAgentRun, applyAgentTies };
