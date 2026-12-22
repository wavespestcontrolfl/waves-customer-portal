/**
 * How a website lead asked for a price, by PERSON (owner 2026-12-21):
 *   form   = the web form (lead_type form_submission); no price is shown;
 *   wizard = the website price tool (lead_type quote_wizard);
 *   both   = the same person used both, so they count once. A quiz visitor who
 *            goes on into the price tool stays one form_submission lead; the
 *            tool's own stage on that lead says it was used.
 *
 * Read only and derived on every read. leads.lead_type is never rewritten: it
 * is a dedup key for the wizard and the web form.
 *
 * One person = leads joined by phone, email or linked customer, in chains: a
 * form with phone A and a wizard run with the same email and phone B are one
 * person. quotePathReport follows each person from their first web request.
 */

const db = require('../models/db');
const logger = require('./logger');
const { phoneIdentityKey } = require('../utils/phone');
const { canonPhoneExprSql } = require('../utils/known-caller-phone');
const { TERMINAL_UNBOOKED_STATUSES } = require('./accepted-unscheduled-estimates');
const { isAssessmentVisit } = require('./assessment-booking');
const { firstDeliveryEvidenceSql, countableViewAtSql } = require('./self-serve-estimates');
const { isInternalTestContact } = require('./internal-test-customers');

const WEB_LEAD_TYPES = { form_submission: 'form', quote_wizard: 'wizard' };
const QUOTE_PATH_LABELS = { form: 'Quote request', wizard: 'Quote wizard', both: 'Quote request + wizard' };

const DAY_MS = 86400000;
const WINDOW_DAYS = 90;
const BOOKED_DAYS = 14;
const PAID_DAYS = 30;
// Under this many people a percentage says more than the data does.
const MIN_GROUP = 30;

// The wizard's own snapshot says a price went back to the visitor's screen. A later
// run overwrites it, so personOutcome also reads what stays: its priced estimate (one held
// for a staff price keeps its open lines in result.specItems), its link.
const PRICE_SHOWN_SQL = `COALESCE(leads.extracted_data->>'stage' = 'quote_calculated'
  AND leads.extracted_data->>'quoteRequired' = 'false', false)`;

// The stages only the wizard writes (routes/public-property-lookup.js, public-quote.js).
const WIZARD_USED_SQL = `COALESCE(leads.extracted_data->>'stage'
  IN ('property_lookup_started', 'property_lookup_complete', 'quote_calculated'), false)`;

const emailKey = (email) => String(email || '').trim().toLowerCase();

function personKeys({ phone, email, customer_id: customerId }) {
  const phoneKey = phoneIdentityKey(phone);
  return [
    phoneKey && `p:${phoneKey}`,
    emailKey(email) && `e:${emailKey(email)}`,
    customerId && `c:${customerId}`,
  ].filter(Boolean);
}

function classifyQuotePath(leads) {
  const paths = new Set(leads.flatMap((lead) => [WEB_LEAD_TYPES[lead.lead_type], lead.wizard_used && 'wizard']).filter(Boolean));
  if (paths.size === 2) return 'both';
  return [...paths][0] || null;
}

// Joins leads that share any key, in chains. A lead with no key is its own person.
function groupByPerson(leads) {
  const personByKey = new Map();
  const withoutContact = [];
  for (const lead of leads) {
    const keys = personKeys(lead);
    const person = { leads: [lead], keys: new Set(keys) };
    for (const match of new Set(keys.map((key) => personByKey.get(key)).filter(Boolean))) {
      person.leads.push(...match.leads);
      match.keys.forEach((key) => person.keys.add(key));
    }
    person.keys.forEach((key) => personByKey.set(key, person));
    if (!keys.length) withoutContact.push(person);
  }
  // Every key of a joined person points at the join, so the values are the people.
  return { people: [...new Set(personByKey.values()), ...withoutContact], personByKey };
}

// Every web lead ever (468 on 2026-12-21), so a person's path and first request
// do not depend on the page or the dates being looked at.
function webLeads(conn, extraColumns = []) {
  return conn('leads')
    .whereIn('lead_type', Object.keys(WEB_LEAD_TYPES))
    .whereNull('deleted_at')
    .select('id', 'lead_type', 'phone', 'email', 'customer_id', conn.raw(`${WIZARD_USED_SQL} as wizard_used`), ...extraColumns);
}

/** Adds quote_path and quote_path_label to website leads; other leads pass through. */
async function withQuotePath(leads, conn = db) {
  if (!leads.some((lead) => WEB_LEAD_TYPES[lead.lead_type])) return leads;
  try {
    const pathById = new Map();
    for (const person of groupByPerson(await webLeads(conn)).people) {
      const path = classifyQuotePath(person.leads);
      person.leads.forEach((lead) => pathById.set(lead.id, path));
    }
    return leads.map((lead) => {
      const path = pathById.get(lead.id);
      return path ? { ...lead, quote_path: path, quote_path_label: QUOTE_PATH_LABELS[path] } : lead;
    });
  } catch (err) {
    // The label is an extra: the leads list must load without it.
    logger.warn(`[lead-quote-paths] label unavailable: ${err.message}`);
    return leads;
  }
}

const ms = (value) => (value ? new Date(value).getTime() : null);
const within = (value, start, days) => ms(value) >= start && ms(value) < start + days * DAY_MS;

// Customer rows reached by a lead's link, phone or email. A customer belongs to
// one person: the linked one first, then the phone, then the email.
async function attachCustomers(conn, { people, personByKey }) {
  const values = (prefix) => [...personByKey.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(2));
  const rows = await conn('customers')
    .whereNull('deleted_at')
    .where((q) => q
      .whereIn('id', values('c:'))
      .orWhereRaw(`${canonPhoneExprSql('phone')} = ANY(?)`, [values('p:')])
      .orWhereRaw("lower(trim(coalesce(email, ''))) = ANY(?)", [values('e:')]))
    .select('id', 'phone', 'email');
  const personByCustomer = new Map();
  for (const row of rows) {
    const [person] = [`c:${row.id}`, ...personKeys(row)].map((key) => personByKey.get(key)).filter(Boolean);
    if (person) personByCustomer.set(row.id, person);
  }
  people.forEach((person) => Object.assign(person, { visits: [], payments: [], estimates: [] }));
  return personByCustomer;
}

async function attachHistory(conn, grouped) {
  const personByCustomer = await attachCustomers(conn, grouped);
  const customerIds = [...personByCustomer.keys()];
  const [visits, payments, estimates] = await Promise.all([
    conn('scheduled_services as v')
      .leftJoin('services as s', 's.id', 'v.service_id')
      .whereIn('v.customer_id', customerIds)
      .whereRaw("COALESCE(v.status, '') <> ALL (?)", [TERMINAL_UNBOOKED_STATUSES])
      .whereNull('v.reservation_expires_at')
      // No time yet = the placeholder an accepted quote leaves (same rule as accepted-unscheduled-estimates).
      .whereRaw("(COALESCE(v.status, '') <> 'pending' OR v.window_start IS NOT NULL)")
      .select('v.customer_id', 'v.created_at', 'v.service_type', 's.service_key as catalog_service_key', 's.name as catalog_service_name'),
    conn('invoices')
      .whereIn('customer_id', customerIds)
      .where({ status: 'paid' })
      .where('total', '>', 0)
      .select('customer_id', conn.raw('COALESCE(paid_at, created_at) as at')),
    conn('estimates')
      .whereIn('customer_id', customerIds)
      .orWhereIn('id', grouped.people.flatMap((person) => person.leads.map((lead) => lead.estimate_id).filter(Boolean)))
      .select(
        'id', 'customer_id', 'created_at',
        conn.raw(`${firstDeliveryEvidenceSql('estimates')} as delivered_at`),
        conn.raw(`CASE WHEN COALESCE(monthly_total, 0) + COALESCE(annual_total, 0) + COALESCE(onetime_total, 0) > 0
          THEN ${countableViewAtSql('estimates')} END as price_viewed_at`),
        conn.raw(`(source = 'quote_wizard'
          AND COALESCE(monthly_total, 0) + COALESCE(annual_total, 0) + COALESCE(onetime_total, 0) > 0
          AND estimate_data #> '{result,specItems,0}' IS NULL) as wizard_priced`),
      ),
  ]);
  visits.forEach((row) => personByCustomer.get(row.customer_id).visits.push(row));
  payments.forEach((row) => personByCustomer.get(row.customer_id).payments.push(row));
  const personByEstimate = new Map(grouped.people
    .flatMap((person) => person.leads.map((lead) => [lead.estimate_id, person])).filter(([id]) => id));
  estimates.forEach((row) => (personByEstimate.get(row.id) || personByCustomer.get(row.customer_id))?.estimates.push(row));
}

// Leads whose website quote went out with its link: the wizard's own text, or
// its email when that email carried the link (a quote held for staff has none).
async function linkedLeadIds(conn) {
  const [texts, emails] = await Promise.all([
    conn('messaging_audit_log')
      .where({ entry_point: 'public_quote_booking_sms' })
      .whereNotNull('lead_id')
      .whereNotNull('sent_at')
      .distinct('lead_id as id'),
    conn('email_messages')
      .where({ template_key: 'quote.request_received', recipient_type: 'lead' })
      .whereNotNull('sent_at')
      .whereRaw("COALESCE(payload_snapshot->>'booking_url', '') <> ''")
      .distinct('recipient_id as id'),
  ]);
  return new Set([...texts, ...emails].map((row) => String(row.id)));
}

function personOutcome(person, linked, now) {
  const own = person.leads;
  const askedAt = Math.min(...own.map((lead) => ms(lead.asked_at)));
  const booked = person.visits.filter((visit) => within(visit.created_at, askedAt, BOOKED_DAYS));
  const sales = person.visits.filter((visit) => !isAssessmentVisit(visit));
  const quotes = person.estimates.filter((estimate) => ms(estimate.delivered_at || estimate.price_viewed_at) >= askedAt);
  return {
    path: classifyQuotePath(own),
    askedAt,
    ageDays: (now.getTime() - askedAt) / DAY_MS,
    test: own.some((lead) => isInternalTestContact({
      customerId: lead.customer_id, firstName: lead.first_name, lastName: lead.last_name, email: lead.email, phone: lead.phone,
    })),
    // Already a customer: a real visit or a payment from before the first request.
    existing: sales.some((visit) => ms(visit.created_at) < askedAt) || person.payments.some((row) => ms(row.at) < askedAt),
    priceSeen: own.some((lead) => lead.price_shown || linked.has(lead.id)) || quotes.some((estimate) => estimate.price_viewed_at)
      || person.estimates.some((estimate) => estimate.wizard_priced && ms(estimate.created_at) >= askedAt),
    linkSent: own.some((lead) => linked.has(lead.id)) || quotes.some((estimate) => estimate.delivered_at),
    booked: booked.some((visit) => !isAssessmentVisit(visit)),
    assessment: booked.some(isAssessmentVisit),
    paid: person.payments.some((row) => within(row.at, askedAt, PAID_DAYS)),
  };
}

function pathRow(path, outcomes) {
  const own = outcomes.filter((person) => person.path === path);
  const settled = own.filter((person) => person.ageDays >= BOOKED_DAYS);
  const payable = own.filter((person) => person.ageDays >= PAID_DAYS);
  const count = (people, key) => people.filter((person) => person[key]).length;
  return {
    path,
    label: QUOTE_PATH_LABELS[path],
    people: settled.length,
    stillOpen: own.length - settled.length,
    priceSeen: count(settled, 'priceSeen'),
    linkSent: count(settled, 'linkSent'),
    booked: count(settled, 'booked'),
    assessment: count(settled, 'assessment'),
    paid: count(payable, 'paid'),
    paidOf: payable.length,
    small: settled.length < MIN_GROUP,
  };
}

/** Form / wizard / both: people -> price seen -> link sent -> booked -> paid, last 90 days. */
async function quotePathReport({ now = new Date(), conn = db } = {}) {
  const [leads, linked] = await Promise.all([
    webLeads(conn, [
      'estimate_id', 'first_name', 'last_name',
      conn.raw('COALESCE(first_contact_at, created_at) as asked_at'),
      conn.raw(`${PRICE_SHOWN_SQL} as price_shown`),
    ]),
    linkedLeadIds(conn),
  ]);
  const grouped = groupByPerson(leads);
  await attachHistory(conn, grouped);
  const recent = grouped.people
    .map((person) => personOutcome(person, linked, now))
    .filter((person) => !person.test && person.ageDays <= WINDOW_DAYS);
  const prospects = recent.filter((person) => !person.existing);
  return {
    windowDays: WINDOW_DAYS,
    bookedDays: BOOKED_DAYS,
    paidDays: PAID_DAYS,
    minGroup: MIN_GROUP,
    existingCustomers: recent.length - prospects.length,
    rows: Object.keys(QUOTE_PATH_LABELS).map((path) => pathRow(path, prospects)),
  };
}

module.exports = { QUOTE_PATH_LABELS, classifyQuotePath, groupByPerson, withQuotePath, quotePathReport };
