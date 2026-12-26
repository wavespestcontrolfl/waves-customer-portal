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
 * person.
 */

const db = require('../models/db');
const logger = require('./logger');
const { phoneIdentityKey } = require('../utils/phone');

const WEB_LEAD_TYPES = { form_submission: 'form', quote_wizard: 'wizard' };
const QUOTE_PATH_LABELS = { form: 'Quote request', wizard: 'Quote wizard', both: 'Quote request + wizard' };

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
  return [...new Set(personByKey.values()), ...withoutContact];
}

// Every web lead ever (468 on 2026-12-21), so a person's path and first request
// do not depend on the page or the dates being looked at.
function webLeads(conn) {
  return conn('leads')
    .whereIn('lead_type', Object.keys(WEB_LEAD_TYPES))
    .whereNull('deleted_at')
    .select('id', 'lead_type', 'phone', 'email', 'customer_id', conn.raw(`${WIZARD_USED_SQL} as wizard_used`));
}

/** Adds quote_path and quote_path_label to website leads; other leads pass through. */
async function withQuotePath(leads, conn = db) {
  if (!leads.some((lead) => WEB_LEAD_TYPES[lead.lead_type])) return leads;
  try {
    const pathById = new Map();
    for (const person of groupByPerson(await webLeads(conn))) {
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

module.exports = { groupByPerson, personKeys, withQuotePath };
