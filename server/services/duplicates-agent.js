'use strict';

/**
 * The duplicates agent's answers (owner 2026-12-24: "an agent that handles these ... ok go ahead"). A job on the office Mac
 * reads each open pair twice, blind, on the Claude plan, and leaves ONE done row in `notifications` with what it proposes.
 * This file is the only thing that acts on it, and all it can do is tie two different people to one home.
 *
 * The model's word is never enough. A tie is written only when both readings agreed with high confidence (the Mac sends no
 * others) and, on the records as they are now, under lock: both exist, they share a saved address, their names differ, the
 * quoted line is in their own call or lead notes word for word and calls that person by name what the tie says they are, and no person has answered the pair (home-people.js).
 * It never merges, never says "same person", and never touches a contact, a bill, a visit or a permission to text.
 */

const db = require('../models/db');
const logger = require('./logger');
const { fullName } = require('./admin-alert-names');
const { ROLES, HomePeopleError, setHomePerson } = require('./home-people');

const AGENT = 'duplicates-agent';
const MAX_TIES = 25;
const MIN_QUOTE = 15;
const plain = (text) => String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();

// What a line must call the person, right beside their first name: "the tenant Marlon", "Marlon, the new tenant". A line that
// says it any other way is left for a person. A guard only: two blind readings already agreed on who is who.
const NOW = '(?<!former |previous |past |prior |old |ex )';
const ROLE_WORDS = {
  household: `${NOW}(?:wife|husband|spouse|partner|fianc\\S*|girlfriend|boyfriend|mother|father|mom|dad|son|daughter|brother|sister|roommate)`,
  owner: `${NOW}(?:landlord|homeowner|owner)`,
  tenant: `${NOW}(?:tenant|renter)`,
  property_manager: 'property manager', realtor: 'realtor|real estate agent|listing agent|broker', lender: 'lender|loan officer|loan processor|mortgage officer',
  past_resident: '(?:former|previous|past|prior) (?:tenant|renter|owner|resident)',
};
// What only the name before it can do: "Grace rents from Marlon" makes nobody but Grace the tenant.
const ROLE_VERBS = { owner: 'owns', tenant: 'rents from|is renting from', past_resident: '(?:(?:has|already) )*moved out|used to live' };
const NAME_FIRST = '(?:(?:,|is|who|the|a|an|new|current) )*';
const ROLE_FIRST = '(?:(?:is|named|the|mr|mrs|ms) )*';
const NOT_SO = /\b(not|never|no longer|nor|isn't|wasn't|isn’t|wasn’t)\b/i;

const wordsOf = (text) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
const firstNameOf = (person) => wordsOf(person.first_name).split(' ')[0];

// One sentence calls this person that. "Marlon's tenant" says it of somebody else, and so does "Grace is the tenant, Marlon …".
function callsThem(sentence, person, role) {
  const name = firstNameOf(person);
  if (!name) return false;
  const wordsFor = (list) => (role === 'other' ? Object.values(list).join('|') : list[role]);
  const said = wordsFor(ROLE_WORDS);
  const does = wordsFor(ROLE_VERBS) || said;
  const theirs = role === 'household' ? '(?:his |her |their )?' : '';
  return new RegExp(`(?:^| )(?:${name} (?!s )${NAME_FIRST}${theirs}(?:${said}|${does})(?! s )|(?:${said}) ${ROLE_FIRST}${name}(?! s(?: |$)))(?= |$)`, 'u').test(` ${sentence.split(',').map(wordsOf).join(' , ')} `);
}

// The sentences of a note that a quote touches, whole: a quote may leave out the "former" or the "not" beside it.
function sentencesOf(note, words) {
  const at = plain(note).indexOf(words);
  if (at < 0) return [];
  const before = plain(note).slice(0, at).split(/[.!?;]/).pop();
  const after = plain(note).slice(at + words.length).split(/[.!?;]/)[0];
  return `${before}${words}${after}`.split(/[.!?;]/);
}

// They tie the two together: one is called that (for a role, the person who has it) in a sentence that denies nothing, and
// the other is named there too or is the customer whose note this is.
function backs(sentences, noteOf, people, { personId, role }) {
  const names = (sentence, person) => Boolean(firstNameOf(person)) && ` ${wordsOf(sentence)} `.includes(` ${firstNameOf(person)} `);
  return people.some((person) => {
    if (role !== 'household' && person.id !== personId) return false;
    const other = people.find(({ id }) => id !== person.id);
    return sentences.some((sentence) => (other.id === noteOf || names(sentence, other)) && !NOT_SO.test(sentence) && callsThem(sentence, person, role));
  });
}

const NOTES = [
  { table: 'call_log', live: {}, columns: ['call_summary', 'ai_summary', 'lead_synopsis'] },
  { table: 'leads', live: { deleted_at: null }, columns: ['transcript_summary', 'lead_synopsis'] },
];

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const refuse = (code, message) => { throw new HomePeopleError(code, message); };
// Lower case, as the database keeps them: a pair's own answer is looked up by the two ids in order.
const idOf = (value) => { const id = plain(value); return UUID.test(id) ? id : refuse('gone', 'That is not a customer.'); };

/** The agent's newest run since `since`: { ranAt, readPairs, model, write, ties }, or null when it did not run. */
async function latestAgentRun(since, conn = db) {
  const row = await conn('notifications').where({ recipient_type: 'admin' }).where('created_at', '>=', since)
    .whereRaw("metadata->>'opsJob' = ?", [AGENT]).orderBy('created_at', 'desc').first('created_at', 'metadata');
  return row ? { ranAt: row.created_at, ...row.metadata.run } : null;
}

// Word for word, in the two customers' own notes, and saying how the two are related.
async function quoteBacksIt(trx, people, tie) {
  const words = plain(tie.quote);
  if (words.length < MIN_QUOTE) return false;
  for (const { table, live, columns } of NOTES) {
    const rows = await trx(table).whereIn('customer_id', people.map((person) => person.id)).where(live).select('customer_id', ...columns);
    if (rows.some((row) => columns.some((column) => backs(sentencesOf(row[column], words), row.customer_id, people, tie)))) return true;
  }
  return false;
}

// The Duplicates page's own rule: a street and house number, and in a stacked building the same unit, named on both.
async function isOneHome(trx, people, addressKey) {
  const { isStackedUnitPropertyType } = require('./estimator-engine/unit-scope-model');
  const { normalizePropertyType } = require('./pricing-engine/commercial-helpers');
  const typeOf = new Map(people.map((person) => [person.id, person.property_type]));
  // An apartment building is one address too.
  const manyHomes = (type) => isStackedUnitPropertyType(type) || normalizePropertyType(type) === 'commercial';
  const homes = await trx('customer_properties').whereIn('customer_id', [...typeOf.keys()]).where({ address_key: addressKey, active: true });
  return require('./customer-address-match').pairCustomersAtSameAddress(homes.map((home) => ({
    ...home, customerId: home.customer_id, multiUnit: manyHomes(home.property_type) || manyHomes(typeOf.get(home.customer_id)),
  }))).length > 0;
}

async function writeTie({ homeId, personId, role, quote }, conn) {
  return conn.transaction(async (trx) => {
    const both = await trx('customers').whereIn('id', [homeId, personId]).whereNull('deleted_at').orderBy('id').forShare().select('id', 'first_name', 'last_name', 'property_type');
    const names = both.map((row) => plain(fullName(row)));
    if (both.length !== 2 || !names[0] || !names[1]) refuse('gone', 'One record was merged, or has no name.');
    // One first name, and a line about "Marlon" does not say which of the two.
    if (firstNameOf(both[0]) === firstNameOf(both[1])) refuse('same_name', 'Two records with one first name are for a person to answer.');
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
  for (const proposed of run.ties.slice(0, MAX_TIES)) {
    try {
      const tie = { ...proposed, homeId: idOf(proposed.homeId), personId: idOf(proposed.personId) };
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
