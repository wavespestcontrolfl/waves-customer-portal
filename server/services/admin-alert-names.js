'use strict';

// Small helpers for admin alerts that must say WHO and WHAT (owner audit 2026-10-01):
// the customer's name leads the headline and the words behind the alert ride in the
// why, so the bell is actionable without opening anything. Contract:
// docs/admin-notifications.md. Pure except lookupCustomerName; nothing here rings a bell.
const { MAX_HEADLINE_CHARS, MAX_WHY_CHARS, cutAtWord, breaksAlertRules } = require('./admin-alert-compose');

const DASH = ' — ';

const fullName = (row) => [row?.first_name, row?.last_name]
  .map((part) => String(part || '').trim()).filter(Boolean).join(' ');

// The customer's display name, or '' when there is no usable one. Best effort: a failed
// lookup must never cost the alert its bell.
async function lookupCustomerName(conn, customerId) {
  if (!customerId) return '';
  try {
    return fullName(await conn('customers').where({ id: customerId }).first('first_name', 'last_name'));
  } catch (_) {
    return '';
  }
}

// A person's real name from a record's name fields, or null for a placeholder (call-commitments' one list).
function realName(row, first = 'first_name', last = 'last_name') {
  const name = [row?.[first], row?.[last]].filter(Boolean).join(' ').trim();
  return name && !require('./call-commitments').isMissingName(name) ? name : null;
}

// The real names one source holds for a number, reduced to one person: undefined = no real name
// here (try the next source); null = two or more different people (stop: name nobody); else the
// newest spelling of the one name.
const identityKey = (name) => String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function oneIdentity(names) {
  const real = names.filter(Boolean);
  if (!real.length) return undefined;
  return new Set(real.map(identityKey)).size === 1 ? real[0] : null;
}

// The name on file for a phone number (owner 2026-10-21, first for the promise chaser's headline;
// 2026-11-04: "it should be the name of the person rather than just the number, if possible, if we
// have it on file"): the customer records carrying it, then estimates, then leads. At each step the
// real names must agree on ONE person (duplicates of one person are common); two different people
// on the number name nobody, and the lookup stops there: an estimate or lead must not pick between
// them (Codex #6417 r4). Null when nothing on the number names one person. Throws on a failed read;
// a caller keeps its alert without the name.
async function nameOnFileForPhone(conn, phone) {
  const commitments = require('./call-commitments');
  const key = commitments.phoneDigits(phone);
  if (!key || key.length < 10) return null;
  const phones = [phone];
  const customers = await commitments.phoneWhereAny(conn('customers'), 'phone', phones)
    .whereNull('deleted_at').orderBy('created_at', 'desc').select('first_name', 'last_name');
  const fromCustomers = oneIdentity(customers.map((c) => realName(c)));
  if (fromCustomers !== undefined) return fromCustomers;
  const estimates = await commitments.phoneWhereAny(conn('estimates'), 'customer_phone', phones)
    .whereRaw("COALESCE(customer_name, '') <> ''").orderBy('created_at', 'desc').limit(50).select('customer_name');
  const fromEstimates = oneIdentity(estimates.map((e) => realName(e, 'customer_name', null)));
  if (fromEstimates !== undefined) return fromEstimates;
  const leads = await commitments.phoneWhereAny(conn('leads'), 'phone', phones)
    .whereNull('deleted_at').orderBy('created_at', 'desc').limit(50).select('first_name', 'last_name');
  return oneIdentity(leads.map((l) => realName(l))) ?? null;
}

// A name typed by a customer can carry code-shaped characters (underscores, dots) that the
// headline rule refuses; spaces read the same to a person.
const tidyName = (name) => String(name || '').replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();

// The name as an alert may say it, or '' when the alert rule would refuse it, so a name never costs the alert its bell.
// An initial loses its full stop: the rule reads "J. Fixture" as two sentences.
function safeName(name) {
  const tidy = tidyName(name);
  return breaksAlertRules(tidy) ? '' : tidy;
}

// The action half of a headline ("<Area> — <action>"), using the first template whose
// result fits the 60 characters. Each template takes the name. When none fits, the last
// template runs with the name cut to what is left.
function fitAction(area, name, templates) {
  const room = MAX_HEADLINE_CHARS - (area + DASH).length;
  const who = tidyName(name);
  for (const template of templates) {
    const action = template(who);
    if (action.length <= room) return action;
  }
  // Too long even with the last template: shorten the NAME at a word boundary with a visible
  // ellipsis (room is reserved for the action around it). If not even the first word fits,
  // that word is cut and gets the ellipsis.
  const last = templates[templates.length - 1];
  const words = who.split(' ');
  for (let n = words.length - 1; n >= 1; n -= 1) {
    const action = last(`${words.slice(0, n).join(' ')}…`);
    if (action.length <= room) return action;
  }
  let first = words[0];
  while (first.length > 1 && last(`${first}…`).length > room) first = first.slice(0, -1);
  return last(`${first}…`);
}

// Names as a person lists them: "A", "A and B", "A, B and C", "A, B and 2 more".
function listWords(names, more) {
  const parts = more > 0 ? [...names, `${more} more`] : names;
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

// A short ET date a person would say ("Sep 29").
function shortDateET(value) {
  const at = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' });
}

// A customer's (or our own) words, redacted the way every other bell body is: contact
// details and street addresses are masked. The registry's helper is read at call time so
// this module never loads the notification stack just to compose copy.
function redactedWords(text) {
  const { redactSensitiveText } = require('./notification-triggers').__private;
  return redactSensitiveText(String(text || '').replace(/\s+/g, ' ').trim());
}

// `<lead>“quote”<tail>` inside the why budget: the quote gives up characters first, and
// is cut at a word with an ellipsis. Returns the whole why.
function whyWithQuote({ lead = '', quote, tail = '', max = MAX_WHY_CHARS }) {
  const room = max - lead.length - tail.length - 2;
  if (!quote || room < 12) return cutAtWord(`${lead}${tail}`.trim(), max);
  return `${lead}“${cutAtWord(quote, room)}”${tail}`;
}

module.exports = { fullName, lookupCustomerName, realName, nameOnFileForPhone, tidyName, safeName, fitAction, listWords, shortDateET, redactedWords, whyWithQuote };
