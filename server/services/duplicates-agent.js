'use strict';

/**
 * The duplicates agent's answers (owner 2026-12-24: "an agent that handles these ... ok go ahead"). A job on the office Mac
 * reads each open pair twice, blind, on the Claude plan, and leaves ONE done row in `notifications` with what it proposes.
 * This file is the only thing that acts on it, and all it can do is tie two different people to one home.
 *
 * The model's word is never enough. A tie is written only when both readings agreed with high confidence (the Mac sends no
 * others) and, on the records as they are now, under lock: both exist, they share a saved address, their names differ, the
 * quoted line names one of them and says how they are related in words that fit the role, and is in their own call or lead
 * notes word for word, and no person has answered the pair (home-people.js).
 * It never merges, never says "same person", and never touches a contact, a bill, a visit or a permission to text.
 */

const db = require('../models/db');
const logger = require('./logger');
const { fullName } = require('./admin-alert-names');
const { ROLES, HomePeopleError, setHomePerson } = require('./home-people');

const AGENT = 'duplicates-agent';
const MAX_TIES = 25;
const MIN_QUOTE = 15;
// The quote has to say who they are to each other, in words that fit the role: a true line about spiders proves nothing.
const FAMILY = /\b(wife|husband|spouse|partner|fianc\w*|girlfriend|boyfriend|mother|father|mom|dad|parents?|son|daughter|brother|sister|family|roommate)\b/i;
const TENANT = /\b(tenants?|renters?|rents|renting)\b/i;
const OWNER = /\b(landlord|owners?|owns)\b/i;
const ROLE_WORDS = {
  household: FAMILY, owner: OWNER, tenant: TENANT,
  property_manager: /\bproperty manage\w*/i, realtor: /\b(realtor|agent|broker|buyers?|sellers?)\b/i, lender: /\b(lender|loan|mortgage|bank)\b/i,
  past_resident: /\b(moved|former|previous|past|sold|new (tenant|owner)|used to live)\b/i,
};
// A line with both an owner and a tenant does not say which of the two is which.
const fitsRole = (words, role) => (role === 'other' ? Object.values(ROLE_WORDS).some((said) => said.test(words))
  : ROLE_WORDS[role].test(words) && !(['owner', 'tenant'].includes(role) && OWNER.test(words) && TENANT.test(words)));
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

// Word for word, in the two customers' own notes. The line names the person who has the role (a line about somebody else's
// tenant proves nothing); for two of one family, either of them.
async function quoteBacksIt(trx, people, { personId, quote, role }) {
  const words = plain(quote);
  const said = new Set(words.split(/[^\p{L}\p{N}]+/u));
  const named = people.filter((person) => role === 'household' || person.id === personId)
    .some((person) => plain(person.first_name).split(' ').some((name) => name && said.has(name)));
  if (words.length < MIN_QUOTE || !named || !fitsRole(words, role)) return false;
  for (const { table, columns } of NOTES) {
    const rows = await trx(table).whereIn('customer_id', people.map((person) => person.id)).select(columns);
    if (rows.some((row) => columns.some((column) => plain(row[column]).includes(words)))) return true;
  }
  return false;
}

// The Duplicates page's own rule: a street and house number, and in a stacked building the same unit, named on both.
async function isOneHome(trx, people, addressKey) {
  const { isStackedUnitPropertyType } = require('./estimator-engine/unit-scope-model');
  const typeOf = new Map(people.map((person) => [person.id, person.property_type]));
  const homes = await trx('customer_properties').whereIn('customer_id', [...typeOf.keys()]).where({ address_key: addressKey, active: true });
  return require('./customer-address-match').pairCustomersAtSameAddress(homes.map((home) => ({
    ...home, customerId: home.customer_id, multiUnit: isStackedUnitPropertyType(home.property_type || typeOf.get(home.customer_id)),
  }))).length > 0;
}

async function writeTie({ homeId, personId, role, quote }, conn) {
  return conn.transaction(async (trx) => {
    const both = await trx('customers').whereIn('id', [homeId, personId]).whereNull('deleted_at').orderBy('id').forShare().select('id', 'first_name', 'last_name', 'property_type');
    const names = both.map((row) => plain(fullName(row)));
    if (both.length !== 2 || !names[0] || !names[1]) refuse('gone', 'One record was merged, or has no name.');
    if (names[0] === names[1]) refuse('same_name', 'Two records with one name are for a person to answer.');
    if (Object.hasOwn(ROLES, role) && !await quoteBacksIt(trx, both, { personId, quote, role })) refuse('no_quote', 'No line in their notes backs this.');
    const row = await setHomePerson({ homeId, personId, role, source: 'agent', setBy: AGENT, quote: String(quote).trim() }, trx);
    if (!row.address_key || !await isOneHome(trx, both, row.address_key)) refuse('two_addresses', 'They do not share a saved home.');
    return row;
  });
}

/** Write what the run proposes. Returns { tied, refused: [code], failed }; a pair already tied is left as it is. */
async function applyAgentTies(run, conn = db) {
  const result = { tied: 0, refused: [], failed: 0 };
  if (run?.write !== true || run.model !== 'ok' || !Array.isArray(run.ties)) return result;
  for (const tie of run.ties.slice(0, MAX_TIES)) {
    try {
      const standing = await conn('home_people').whereNull('removed_at').whereIn('customer_id', [tie.homeId, tie.personId])
        .whereIn('person_customer_id', [tie.homeId, tie.personId]).first('id');
      if (standing) continue;
      await writeTie(tie, conn);
      result.tied += 1;
    } catch (err) {
      // One bad proposal never stops the others. A refusal is the rules at work; anything else is a fault the email names.
      if (err instanceof HomePeopleError) result.refused.push(err.code);
      else {
        result.failed += 1;
        // A code only: the message of a database error can hold a customer's words.
        logger.error(`[duplicates-agent] a tie was not saved (${err.code || err.name})`);
      }
    }
  }
  logger.info(`[duplicates-agent] tied ${result.tied}, refused ${result.refused.length} (${result.refused.join(', ') || 'none'}), failed ${result.failed}`);
  return result;
}

module.exports = { AGENT, latestAgentRun, applyAgentTies };
