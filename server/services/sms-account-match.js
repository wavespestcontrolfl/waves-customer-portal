'use strict';

/**
 * A text from an unknown number that is probably an existing customer (owner 2026-12-23).
 *
 * The text-thread lead reader (sms-lead-extraction.js) is about to make a new lead. This asks the call path's own
 * evidence first, and answers with ONE account or nothing:
 *   - an earlier call from this number that is linked to one account, or whose open "may match an account" card
 *     (family_account_candidates, call-family-name-link.js) names one account; or
 *   - the texter's full name AND the address they typed, both on one account (findCrmAccountsByStatedAddresses).
 * A second phone staff saved never gets here: the reader already knows that number as the customer's.
 *
 * On one account the office gets a bell in place of the lead. Nothing is linked, booked, texted or changed.
 *
 * Nothing is suggested, and the lead is made as before, when: more than one account fits, the two kinds of evidence
 * disagree, the texter gives a name that is neither the account's nor the earlier caller's, the earlier caller was an
 * agent or gave the account's number for someone else, or a caller said this number is not theirs or staff took the
 * number's call off an account.
 */

const logger = require('./logger');
const { NOT_EXPLICITLY_UNLINKED_SQL, parseMetaObj } = require('../utils/call-link-override');
const { normalizeNamePart, sameFirstName } = require('../utils/name-match');
const { phoneMatchDigits } = require('../utils/phone');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const CARD_REASON = 'family_account_candidates';
// The caller gave another person's number: the account is that person's, not the caller's.
const OTHER_PERSON_BASIS = 'contact_phone_on_account';

// Does the name typed in the text fit this person? A part the texter did not give cannot disagree; one they gave must match.
function nameFits(stated, person) {
  const [first, last] = [normalizeNamePart(stated.first_name), normalizeNamePart(stated.last_name)];
  const [onFirst, onLast] = [normalizeNamePart(person?.first_name), normalizeNamePart(person?.last_name)];
  if (first && !(onFirst && sameFirstName(first, onFirst))) return false;
  return !last || last === onLast;
}

async function earlierCalls(conn, phone) {
  const rows = await conn('call_log')
    .whereRaw("regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g') = ANY(?::text[])", [phoneMatchDigits(phone)])
    .modify((qb) => whereNotSandboxCall(qb))
    .select('id', 'customer_id', 'ai_extraction', 'ai_extraction_enriched', conn.raw(`${NOT_EXPLICITLY_UNLINKED_SQL} AS linkable`));
  return rows.map((row) => {
    const flat = parseMetaObj(row.ai_extraction);
    const caller = parseMetaObj(row.ai_extraction_enriched).caller || {};
    return {
      id: row.id,
      customerId: row.customer_id ? String(row.customer_id) : null,
      caller: { first_name: caller.first_name || flat.first_name, last_name: caller.last_name || flat.last_name },
      role: String(caller.relationship_to_property || '').trim().toLowerCase(),
      disowned: !row.linkable || caller.caller_id_disclaimed === true || flat.caller_id_disclaimed === true,
    };
  });
}

// The accounts one call points at: the one it is linked to, and those on its open card.
async function accountsByCall(conn, calls) {
  const cards = await conn('triage_items').whereIn('call_log_id', calls.map((c) => c.id))
    .where({ reason_code: CARD_REASON }).whereIn('status', ['open', 'in_progress']).select('call_log_id', 'payload');
  const byCall = new Map(calls.map((c) => [String(c.id), new Set(c.customerId ? [c.customerId] : [])]));
  for (const card of cards) {
    const payload = parseMetaObj(card.payload);
    if (payload.match_basis === OTHER_PERSON_BASIS) continue;
    for (const id of payload.customer_ids || []) byCall.get(String(card.call_log_id)).add(String(id));
  }
  return byCall;
}

// Every live account the calls point at, each with the people who called about it.
async function fromEarlierCalls(conn, calls) {
  const { AGENT_ROLES } = require('./call-crm-address-link');
  const own = calls.filter((c) => !AGENT_ROLES.has(c.role));
  if (!own.length) return [];
  const byCall = await accountsByCall(conn, own);
  const ids = [...new Set([...byCall.values()].flatMap((set) => [...set]))];
  const accounts = await conn('customers').whereIn('id', ids).where({ active: true }).whereNull('deleted_at').select('id', 'first_name', 'last_name');
  return accounts.map((a) => ({ ...a, callers: own.filter((c) => byCall.get(String(c.id)).has(String(a.id))).map((c) => c.caller) }));
}

async function fromNameAndAddress(conn, extracted) {
  if (!extracted.first_name || !extracted.last_name || !extracted.address_line1) return [];
  const { collectStatedAddresses, findCrmAccountsByStatedAddresses } = require('./call-crm-address-link');
  const { candidates, ambiguousBareStreetCities } = await findCrmAccountsByStatedAddresses(conn, collectStatedAddresses({ extracted }));
  if (ambiguousBareStreetCities.length) return [];
  return candidates.filter((c) => nameFits(extracted, c));
}

/** The one account this texter may be: { id, first_name, last_name, basis }, or null. Read-only. */
async function findTexterAccount(conn, { phone, extracted }) {
  const calls = await earlierCalls(conn, phone);
  if (calls.some((c) => c.disowned)) return null;
  const called = await fromEarlierCalls(conn, calls);
  const typed = await fromNameAndAddress(conn, extracted);
  // A typed name and address decide between the accounts that called, never against them.
  const agrees = (a) => !called.length || called.some((c) => String(c.id) === String(a.id));
  const fits = typed.length ? typed : called.filter((a) => [a, ...a.callers].some((person) => nameFits(extracted, person)));
  // With no typed address, the number itself must point at one account only.
  if (fits.length !== 1 || !agrees(fits[0]) || (!typed.length && called.length !== 1)) return null;
  const [{ id, first_name, last_name }] = fits;
  return { id: String(id), first_name, last_name, basis: typed.length ? 'name_and_address' : 'earlier_call' };
}

const HOW = {
  earlier_call: 'An earlier call from this number points to this account.',
  name_and_address: 'The name and address in the text are on this account.',
};

// One open bell per number and account: a later text rewrites it, and once someone closes it a new request rings again.
async function ringAccountBell({ account, phone, extracted }) {
  const { raiseAdminAlert, cutAtWord } = require('./admin-alert-compose');
  const { fitAction, fullName, redactedWords } = require('./admin-alert-names');
  const service = redactedWords(extracted.requested_service || 'service').replace(/[.!?]+/g, ',');
  const tail = '; the number is not on the account and no lead was made.';
  const typed = [
    fullName(extracted), [extracted.address_line1, extracted.city, extracted.zip].filter(Boolean).join(', '), extracted.email,
  ].filter(Boolean).join(' | ');
  return raiseAdminAlert('lead', {
    area: 'Leads',
    action: fitAction('Leads', fullName(account) || 'a customer', [
      (who) => `may be ${who}, link this number`,
      (who) => `may be ${who}, link number`,
    ]),
    why: `${cutAtWord(`Asked by text for ${service}`, 110 - tail.length)}${tail}`,
    severity: 'needs-you',
    link: `/admin/communications?phone=${encodeURIComponent(phone)}`,
    subject: { type: 'customer', id: account.id },
    doneWhen: 'number_linked',
    who: 'person',
    contact: true,
  }, {
    bell: true,
    dedupeKey: `sms-account-match:${account.id}:${phoneMatchDigits(phone)[0]}`,
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    detail: [
      extracted.call_summary ? `What they asked: ${extracted.call_summary}` : null,
      typed ? `Typed in the text: ${typed}` : null,
      HOW[account.basis],
      'If it is them, save this number as the second phone on their profile. If not, add a lead for the request.',
      'Nothing was linked, booked or sent.',
    ].filter(Boolean).join('\n'),
    metadata: { source: 'sms_account_match', customerId: account.id, basis: account.basis },
  });
}

/**
 * Tell the office who this texter may be, in place of a new lead. True only once the bell is saved: a failed lookup or
 * bell answers false, and the caller makes the lead as before, so a request is never lost.
 */
async function suggestTexterAccount(conn, { phone, extracted }) {
  try {
    const account = await findTexterAccount(conn, { phone, extracted });
    return Boolean(account && await ringAccountBell({ account, phone, extracted }));
  } catch (err) {
    // Never err.message: knex puts names and addresses in it.
    logger.warn(`[sms-account-match] skipped, a lead is made instead (${String(err.code || err.name || 'error').slice(0, 60)})`);
    return false;
  }
}

module.exports = { findTexterAccount, suggestTexterAccount };
