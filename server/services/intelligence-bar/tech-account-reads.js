/**
 * Intelligence Bar: what a technician may read about a customer's money and messages.
 * server/services/intelligence-bar/tech-account-reads.js
 *
 * Owner 2026-12-28: one Intelligence Bar, where a technician sees what the app already shows them. Each lookup runs the
 * read behind the screen it matches, so the bar never shows more than that screen:
 *   get_visit_prices      the Price section of a stop's Brief (services/visit-price.js)
 *   get_customer_billing  the Billing tab (services/customers/tech-customer-billing.js)
 *   get_customer_texts    Messages (GET /api/admin/communications/log)
 * Who the customer may be is decided in tech-tools.js (resolveAuthorizedCustomer): someone on the technician's own route.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { technicianCurrentVisitFilter, TECH_DEAD_ASSIGNMENT_STATUSES } = require('../technician-visit-scope');

const WHO = {
  customer_name: { type: 'string', description: 'Customer name (partial match OK)' },
  customer_id: { type: 'string', format: 'uuid' },
};
const PRICED_VISITS = 15;
const TEXTS = { usual: 10, most: 30 };

const accountTools = [
  {
    name: 'get_visit_prices',
    description: `What the customer pays for the technician's own visits: the price, what makes it up, and for one visit the price list for that work. With no input it prices today's stops.
Say each amount as written. Never add amounts up or work out a price.
Use for: "what does this visit cost them?", "how much is the next stop?", "what do we charge for an extra trap check?"`,
    input_schema: {
      type: 'object',
      properties: {
        ...WHO,
        service_id: { type: 'string', format: 'uuid', description: 'Scheduled service ID' },
        date: { type: 'string', description: 'YYYY-MM-DD: that day only' },
      },
    },
  },
  {
    name: 'get_customer_billing',
    description: `A customer's bills, as the Billing tab shows them: balance, overdue amount, invoices with their lines, payments, annual prepay and prepaid plans, monthly rate.
A balance that is not complete could not be worked out: say so, never that nothing is owed.
Use for: "do they owe us anything?", "is this customer current on payments?", "what was on the last invoice?", "are they prepaid?"`,
    input_schema: { type: 'object', properties: { ...WHO } },
  },
  {
    name: 'get_customer_texts',
    description: `The texts between Waves and a customer, newest first, as Messages shows them. A text with card, account or sign-in details is left out.
Use for: "what did they text us?", "did she say anything about the dog?", "did we tell them we're coming?"`,
    input_schema: {
      type: 'object',
      properties: {
        ...WHO,
        search: { type: 'string', description: 'Words to look for in the texts' },
        limit: { type: 'number', description: `How many (usual ${TEXTS.usual}, most ${TEXTS.most})` },
      },
    },
  },
];

const nameOf = (row) => `${row.first_name || ''} ${row.last_name || ''}`.trim();
// The caller as the screens' own reads expect it. A caller that is not known to be an admin is a technician.
const callerOf = ({ techId, technician }) => ({ techRole: technician ? 'technician' : 'admin', technicianId: techId });

function visitsQuery(input, customer, context) {
  const query = technicianCurrentVisitFilter(callerOf(context), db('scheduled_services'))
    .whereNotIn('scheduled_services.status', TECH_DEAD_ASSIGNMENT_STATUSES);
  if (context.techId) query.where('scheduled_services.technician_id', context.techId);
  if (input.service_id) return query.where('scheduled_services.id', input.service_id);
  if (customer) query.where('scheduled_services.customer_id', customer.id);
  if (input.date || !customer) return query.where('scheduled_services.scheduled_date', input.date || etDateString());
  return query.where('scheduled_services.scheduled_date', '>=', etDateString());
}

async function pricedVisit(visit, { withList }) {
  const shown = { service_id: visit.id, date: dateOnlyString(visit.scheduled_date), time_window: visit.window_start || null, service_type: visit.service_type };
  try {
    const price = await require('../visit-price').visitPrice(visit, db);
    return { ...shown, price: price?.amount ?? null, made_up_of: price?.rows || [], ...(withList && price?.groups.length ? { price_list: price.groups } : {}) };
  } catch (err) {
    logger.warn(`[intelligence-bar:tech] visit price failed for ${visit.id}: ${err.message}`);
    return { ...shown, error: 'The price of this visit could not be read.' };
  }
}

async function getVisitPrices(input, context) {
  const asked = input.customer_id || input.customer_name;
  const customer = asked && !input.service_id ? await context.resolveAuthorizedCustomer(input, context.techId) : null;
  if (asked && !input.service_id && !customer) return { error: 'Customer not found' };
  const visits = await visitsQuery(input, customer, context)
    .orderBy(['scheduled_services.scheduled_date', 'scheduled_services.window_start', 'scheduled_services.id'])
    .limit(PRICED_VISITS + 1).select('scheduled_services.*');
  if (!visits.length) return { visits: [], message: 'No visit of yours matches.' };
  const names = new Map((await db('customers').whereIn('id', visits.map((visit) => visit.customer_id)).select('id', 'first_name', 'last_name'))
    .map((row) => [row.id, nameOf(row)]));
  const priced = [];
  for (const visit of visits.slice(0, PRICED_VISITS)) {
    priced.push({ customer: names.get(visit.customer_id), ...await pricedVisit(visit, { withList: visits.length === 1 }) });
  }
  return { visits: priced, has_more: visits.length > PRICED_VISITS };
}

async function getCustomerBilling(input, context) {
  const customer = await context.resolveAuthorizedCustomer(input, context.techId);
  if (!customer) return { error: 'Customer not found' };
  const billing = await require('../../routes/admin-customers').billingForTechnician(callerOf(context), customer.id);
  return { customer: nameOf(customer), monthly_rate: customer.monthly_rate, ...billing };
}

async function getCustomerTexts(input, context) {
  const customer = await context.resolveAuthorizedCustomer(input, context.techId);
  if (!customer) return { error: 'Customer not found' };
  const limit = Math.min(Math.max(Math.trunc(Number(input.limit)) || TEXTS.usual, 1), TEXTS.most);
  const { status, json } = await require('../../routes/admin-communications')
    .readSmsLog({ caller: callerOf(context), query: { customerId: customer.id, search: input.search, limit: String(limit) } });
  if (status !== 200) return { error: 'The texts could not be read.' };
  return {
    customer: nameOf(customer),
    texts: json.messages.map((text) => ({
      at: text.createdAt, from: text.direction === 'inbound' ? 'customer' : 'Waves', body: text.body,
      ...(text.media?.length ? { attachments: text.media.length } : {}),
    })),
    has_more: json.hasMore,
  };
}

const accountHandlers = { get_visit_prices: getVisitPrices, get_customer_billing: getCustomerBilling, get_customer_texts: getCustomerTexts };

module.exports = { accountReads: { tools: accountTools, handlers: accountHandlers } };
