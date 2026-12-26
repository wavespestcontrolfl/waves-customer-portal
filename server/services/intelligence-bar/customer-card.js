/**
 * The card the ask bar shows about a second after a question that names a customer, while the answer is still being
 * written (owner 2026-12-24). server/services/intelligence-bar/customer-card.js
 *
 * Database reads only, no AI: name, today's visit, last visit, last bill, phone. It answers nothing and grants nothing:
 * the question itself runs separately and picks its own customer.
 *   - Speech to text spells names by ear, so a name that only sounds like one of today's stops is that stop.
 *   - Two people it could be = both are returned to choose from, never the first one.
 *   - A technician gets a card only for a customer on their route, only their own visits, and never a bill somebody else
 *     pays, as on the customer screen (techSafe360Payload, tech-customer-billing.js).
 */
const db = require('../../models/db');
const logger = require('../logger');
const TaskContext = require('./task-context');
const { loadLivePayerLinkage } = require('../payer-linkage');
const { excludeHeld } = require('../visit-hold');
const { isTechnicianRequest, technicianServicesCustomer, technicianCurrentVisitFilter, TECH_DEAD_ASSIGNMENT_STATUSES } = require('../technician-visit-scope');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString } = require('../../utils/datetime-et');

const MAX_CHOICES = 6;
const MATCH_LIMIT = 26;
const NOT_A_BILL = ['draft', 'scheduled', 'sending', 'void', 'voided', 'canceled', 'cancelled'];
const fullName = row => [row.first_name, row.last_name].filter(Boolean).join(' ');

// Whom the message is about. Words after a colon or a quote are a message to send, not a person asked about; "tell me
// about Jane Doe" is one, so it reads as "for". Not in a message: "text Alex about Jane Doe" is to Alex.
const CONTACTS = /\b(?:text|sms|message|e-?mail|call|send|reply|respond|remind|notify|write|ask|(?:let|tell)(?!\s+(?:me|us)\b))\b/i;
const askedOf = prompt => (CONTACTS.test(prompt) ? prompt : prompt.replace(/\babout\b/gi, 'for'));
const clauseOf = prompt => TaskContext.normalizeName(TaskContext.withoutContacts(TaskContext.targetClause(askedOf(prompt)))); // an email address is not a name

function phrasesOf(clause) {
  const words = clause.split(' ').slice(0, 300); // a full name, two to four words, can stand anywhere in a question
  return [2, 3, 4].flatMap(length => words.slice(length - 1).map((_, i) => words.slice(i, i + length).join(' ')));
}

// A name follows one of these, or starts the sentence. After any other word it may be the end of a longer name: "John
// Sample's number" is not Alice Sample, and "mary alex sample" is not Alex Sample. No card is the safe answer.
const BEFORE_A_NAME = /^(?:at|for|to|from|with|of|about|is|was|are|were|did|does|has|had|and|or|text|sms|message|call|email|show|open|find|tell|ask|remind|see|reschedule|move|book|cancel|schedule|update|change|check|pull|up|give|get|bill|charge|invoice|pay|visit|finish|finished|treat|spray|can|should|will|would|could|if|that|because|mr|mrs|ms|miss|dr|customer|please)$/;
const looksNamed = word => /^\p{Lu}\p{Ll}/u.test(word);

/** "Alex Sample Jr" and "Mary Alex Sample" are not Alex Sample: a name word touching the name means somebody else is meant. */
function insideLongerName(prompt, name) {
  const words = prompt.trim().split(/\s+/);
  const size = name.split(' ').length;
  return words.some((_, i) => {
    const said = words.slice(i, i + size);
    if (TaskContext.normalizeName(said.join(' ')) !== name) return false;
    const [before = '', after = ''] = [words[i - 1], words[i + size]];
    const startsSentence = /[.?!:,]$/.test(before);
    return /^(?:jr|sr|ii|iii|iv)$/.test(TaskContext.normalizeName(after)) || !(!before || startsSentence || BEFORE_A_NAME.test(TaskContext.normalizeName(before)))
      || (looksNamed(after) && !/(?:[’']s|[^\p{L}])$/iu.test(said.at(-1)));
  });
}

const saidAlone = (clause, name) => clause.split(' ').some((word, i, words) => word === name && (i === 0 || BEFORE_A_NAME.test(words[i - 1])));
const saidOf = (clause, row) => ` ${clause} `.includes(` ${TaskContext.normalizeName(fullName(row))} `)
  || [row.first_name, row.last_name].some(name => name && saidAlone(clause, TaskContext.normalizeName(name)));

/** Today's stops whose name sounds like one that was said. Each sound is worked out once. */
function soundingLike(stops, said, prompt) {
  const { soundOf } = require('./voice-fast'); // loaded on use: it brings the senders with it
  const heard = new Map(said.map(name => [soundOf(name), name]));
  const isHeard = (own, alone) => {
    const name = own && heard.get(soundOf(own));
    return Boolean(name) && name.includes(' ') !== alone && !insideLongerName(prompt, name);
  };
  return stops.filter(row => isHeard(fullName(row), false) || isHeard(row.first_name, true) || isHeard(row.last_name, true));
}

function todaysStops(req) {
  const stops = db('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id').whereNull('c.deleted_at')
    .where('s.scheduled_date', etDateString()).whereNotIn('s.status', TECH_DEAD_ASSIGNMENT_STATUSES);
  if (isTechnicianRequest(req)) stops.where('s.technician_id', req.technicianId);
  return excludeHeld(stops, 's').distinct('c.id', 'c.first_name', 'c.last_name', 'c.address_line1', 'c.city');
}

/** Everyone the message could mean: a full name first, then a first or last name, else today's stops that sound like it. */
async function peopleNamed(req, prompt) {
  const clause = clauseOf(prompt);
  const phrases = phrasesOf(clause);
  const full = await db('customers').whereNull('deleted_at')
    .whereIn(TaskContext.normalizedStoredName("concat_ws(' ', first_name, last_name)"), phrases).limit(MATCH_LIMIT)
    .select('id', 'first_name', 'last_name', 'address_line1', 'city');
  if (full.some(row => insideLongerName(prompt, TaskContext.normalizeName(fullName(row))))) return [];
  // Two different people named: the question is about both, so neither card is the answer.
  if (new Set(full.map(row => TaskContext.normalizeName(fullName(row)))).size > 1 || full.length === MATCH_LIMIT) return [];
  // The bar's own name rules decide with it: a name they find only partly matched ("jon sampel tester") is nobody's card.
  const checked = await TaskContext.namedCustomers(askedOf(prompt));
  const named = full.length ? { ...checked, matches: full } : checked;
  if (named.multiple || !named.complete || !named.matches.every(row => saidOf(clause, row))) return [];
  // The office bar itself asks which of two same-name customers is meant, before any AI, and the pick comes back here.
  if (named.matches.length > 1 && !isTechnicianRequest(req)) return [];
  if (named.matches.length) return named.matches;
  const said = [...TaskContext.loneNames(prompt, clause.split(' ')).filter(name => saidAlone(clause, name)), ...phrases];
  return said.length ? soundingLike(await todaysStops(req), said, prompt) : [];
}

const onRoute = async (req, people) => {
  const allowed = await Promise.all(people.slice(0, 25).map(person => technicianServicesCustomer(req, person.id)));
  return people.filter((_, i) => allowed[i]);
};

async function lastBill(req, customerId) {
  let bills = await db('invoices').where({ customer_id: customerId }).whereNotIn('status', NOT_A_BILL).orderBy('created_at', 'desc')
    .select('id', 'status', 'total', 'paid_at', 'sent_at', 'sms_sent_at', 'email_sent_at');
  if (isTechnicianRequest(req)) {
    // Read after the bills, so a bill made in between can never be missing from it.
    const payer = await loadLivePayerLinkage(customerId);
    if (payer.failed) return undefined; // who pays is not known: leave the line out rather than guess
    bills = bills.filter(row => !payer.payerInvoiceIds.has(String(row.id)));
  }
  const [bill] = bills;
  if (!bill) return null;
  const paid = ['paid', 'prepaid'].includes(bill.status);
  const sent = [bill.sent_at, bill.sms_sent_at, bill.email_sent_at].filter(Boolean).map(at => new Date(at).getTime());
  // No balance: what is still owed takes the payment checks in billing-reader-tools.js, which the answer itself runs.
  return { status: bill.status, total: Number(bill.total) || 0,
    paid_on: paid && bill.paid_at ? etDateString(new Date(bill.paid_at)) : null, sent_on: sent.length ? etDateString(new Date(Math.min(...sent))) : null };
}

async function readCard(req, customerId) {
  const today = etDateString();
  const [customer, visits, last, bill] = await Promise.all([
    TaskContext.customerById(customerId),
    technicianCurrentVisitFilter(req, excludeHeld(db('scheduled_services').where({ customer_id: customerId, scheduled_date: today })
      .whereNotIn('status', TECH_DEAD_ASSIGNMENT_STATUSES))).orderBy('window_start').limit(4).select('id', 'service_type', 'window_start', 'status'),
    // An old record has no status and is a finished visit, as in the customer list.
    db('service_records').where({ customer_id: customerId }).whereRaw("COALESCE(status, 'completed') = 'completed'").where('service_date', '<', today)
      .orderBy('service_date', 'desc').first('service_type', 'service_date'),
    lastBill(req, customerId),
  ]);
  if (!customer) return {};
  return { card: {
    customer_id: customer.id, name: fullName(customer), phone: customer.phone || null,
    // Somebody else's visit is not named to a technician, so "none" is not claimed either: the line is left out.
    ...(!visits.length && isTechnicianRequest(req) ? {} : { today: visits.map(visit => ({ service: visit.service_type,
      time: String(visit.window_start || '').slice(0, 5) || null, status: visit.status })) }),
    last_visit: last ? { service: last.service_type, date: dateOnlyString(last.service_date) } : null,
    ...(bill === undefined ? {} : { last_bill: bill }),
  } };
}

/** { card }, { choices } when it could be more than one person, or {} (nobody named, nobody allowed, or a failed read). */
async function customerCard({ req, prompt, customerId }) {
  try {
    const picked = TaskContext.UUID_RE.test(String(customerId || '')) ? [{ id: customerId }] : null;
    const people = await onRoute(req, picked || await peopleNamed(req, String(prompt || '').slice(0, 4000)));
    if (people.length === 1) return await readCard(req, people[0].id);
    return people.length ? { choices: people.slice(0, MAX_CHOICES).map(person => ({ customer_id: person.id, name: fullName(person),
      address: [person.address_line1, person.city].filter(Boolean).join(', ') })) } : {};
  } catch (err) {
    logger.warn(`[intelligence-bar] customer card not read (${err.code || err.name || 'error'})`);
    return {};
  }
}

module.exports = { customerCard };
