/**
 * Intelligence Bar: a technician books a visit, as Book on a stop does (client BookVisitSheet, services/tech-book-visit.js).
 * server/services/intelligence-bar/tech-book-action.js
 *
 * The service list, the price, the overlap check and the save are the app's own routes, called with the technician's sign-in,
 * so whose stop it is, which home, the price, plans and double taps are all decided there.
 */
const db = require('../../models/db');
const { refusal, callApp } = require('./tech-app-call');
const { addedByTechnicianFilter } = require('../technician-visit-scope');
const { resolveCloseCatalogService } = require('./booking-service-match');

const REPEATS = {
  weekly: 'every week', biweekly: 'every 2 weeks', monthly: 'every month', every_6_weeks: 'every 6 weeks', bimonthly: 'every 2 months', quarterly: 'every 3 months',
  triannual: 'every 4 months', semiannual: 'every 6 months', annual: 'every year', seasonal_feb_oct: 'every month, February to October',
};

const tool = {
  name: 'book_visit',
  description: `Book a visit for the technician themself, as Book on a stop does. It returns a PREVIEW first and books nothing.
Pass service_id (one of their stops) for that stop's customer and home. For a customer they added in the last 7 days who has no stop yet, pass customer_name as they said it. Ask for the service, the day and the start hour when they did not say them. Never guess one.
The app sets the price. Pass own_price only when the technician named a price, and repeat only when they asked for a repeating plan.
The customer gets the usual visit reminders and no confirmation text. Moving or cancelling a visit is not done here.
Use for: "book her a flea treatment Thursday at 10", "put them on quarterly pest from January 12 at 9".`,
  input_schema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', format: 'uuid', description: 'Scheduled service ID of the stop' },
      customer_name: { type: 'string', description: 'A customer the technician just added, who has no stop yet' },
      customer_id: { type: 'string', format: 'uuid', description: 'The one they chose, when this tool answered with choices' },
      service: { type: 'string', description: 'What to book, as the service list names it' },
      date: { type: 'string', description: 'YYYY-MM-DD' },
      start: { type: 'string', pattern: '^([01]\\d|2[0-3]):00$', description: 'Start hour, 24-hour, like 14:00. Visits start on the hour' },
      repeat: { type: 'string', enum: Object.keys(REPEATS) },
      own_price: { type: 'number', minimum: 0, description: 'The price per visit the technician named' },
      note: { type: 'string', maxLength: 2000, description: "A note for the visit, in the technician's own words" },
    },
    required: ['service', 'date', 'start'],
  },
};

/** The one service they mean, or a refusal that names the ones it could be. */
async function serviceNamed(said, signIn) {
  const { answer, ...failed } = await callApp('GET', '/api/admin/schedule/services-dropdown', signIn);
  if (!answer) return { failed };
  const sold = (answer.groups || []).flatMap((group) => group.items).filter((item) => item.id && !item.retiredForSale);
  const exact = sold.find((item) => item.name.toLowerCase() === said.trim().toLowerCase());
  if (exact) return { service: exact };
  // The office bar's own matcher: it allows for how people say a service and never picks between two, or a one-time for a plan.
  const { row, candidates } = resolveCloseCatalogService(await db('services').whereIn('id', sold.map(({ id }) => id)).select('id', 'name', 'short_name', 'frequency'), said);
  if (row) return { service: sold.find(({ id }) => id === row.id) };
  if (!candidates) return { failed: refusal(`No one service fits "${said}". Ask which service they mean, and if it is one time or a plan.`, 'no_such_service') };
  return { failed: { ...refusal('More than one service fits. Ask which one.', 'which_service'), choices: candidates.map(({ name }) => name) } };
}

const clock = (start, minutes) => {
  const end = Math.min(23 * 60 + 59, Number(start.slice(0, 2)) * 60 + minutes);
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
};

/** What the Book screen warns about for that time. It never blocks a booking; a check that failed says so. */
async function timeWarnings({ date, start }, { service, customerId, propertyId, techId }, signIn) {
  const durationMinutes = Number(service.duration) > 0 ? Number(service.duration) : 60;
  const target = { date, window: { start, end: clock(start, durationMinutes) }, excludeServiceIds: [], technicianId: techId, customerId, propertyId: propertyId || undefined, durationMinutes };
  const { answer } = await callApp('POST', '/api/admin/dispatch/slot-check', signIn, { targets: [target] });
  const found = answer?.results?.[0];
  if (!found) return ['Your other stops at that time could not be checked'];
  return [
    found.conflicts?.length && 'Another visit is at this time',
    found.badPairWarning?.title,
    found.shiftWarning,
  ].filter(Boolean);
}

const HOME = ['address_line1', 'address_line2', 'city', 'zip'];
const customerOf = ({ stopId, customerId }) => (stopId
  ? db('scheduled_services').join('customers', 'customers.id', 'scheduled_services.customer_id').where('scheduled_services.id', stopId)
  : db('customers').where('customers.id', customerId)).first('customers.id', 'customers.first_name', 'customers.last_name', ...HOME.map((column) => `customers.${column}`));

/** Whose visit it is: their stop, or a customer they added (technician-visit-scope.js), who may have no stop to name. */
async function whoFor(input, techId) {
  if (input.service_id) return { stopId: input.service_id, path: `/api/admin/schedule/${input.service_id}/next-visit` };
  let customerId = input.customer_id;
  if (!customerId && input.customer_name) {
    const mine = (query) => addedByTechnicianFilter({ technicianId: techId }, query);
    try {
      customerId = (await require('./tech-tools').customerByName(input.customer_name.trim(), mine))?.id;
    } catch (err) {
      if (err.answer) return { failed: err.answer };
      throw err;
    }
    if (!customerId) return { failed: refusal('No customer they added in the last 7 days has that name. Ask which stop it is for.', 'which_customer') };
  }
  if (!customerId) return { failed: refusal('Ask which stop or new customer this is for.', 'which_customer') };
  return { customerId, path: `/api/admin/schedule/new-customer/${customerId}/next-visit` };
}

async function preview(input, techId, signIn) {
  const who = await whoFor(input, techId);
  if (who.failed) return who.failed;
  const { service, failed } = await serviceNamed(input.service, signIn);
  if (failed) return failed;
  const query = new URLSearchParams({ serviceId: service.id, ...(input.repeat ? { repeat: input.repeat } : {}) });
  // The app answers only for their own stop or a customer they added, so the name is read after it said yes.
  const { answer: quote, ...refused } = await callApp('GET', `${who.path}?${query}`, signIn);
  if (!quote) return refused;
  if (input.own_price !== undefined && !quote.plans) return refusal('Ask the office to change a price.', 'not_allowed');
  const customer = await customerOf(who);
  const propertyId = quote.place?.propertyId || null;
  const home = propertyId ? await db('customer_properties').where({ id: propertyId }).first(...HOME) : customer;
  const usual = quote.price ?? null;
  return {
    preview: true, tool: 'book_visit', notifies_customer: true,
    name: [customer.first_name, customer.last_name].filter(Boolean).join(' '), address: HOME.map((column) => home[column]).filter(Boolean).join(', '), service: service.name,
    date: input.date, start: input.start, repeat: REPEATS[input.repeat],
    covered: Boolean(quote.covered), usual_price: usual, price: quote.covered ? null : (input.own_price ?? usual), visit_note: input.note,
    warnings: await timeWarnings(input, { service, customerId: customer.id, propertyId, techId }, signIn),
    // The booking the card approves: the app books it only while this is still its price and its home.
    _version: { path: who.path, serviceId: service.id, price: usual, propertyId },
    note: 'PREVIEW ONLY: nothing was booked.',
  };
}

async function run(input, { techId }, signIn) {
  if (input.confirmed !== true) return preview(input, techId, signIn);
  const approved = input._verified_booking;
  if (!approved?.serviceId) return refusal('This card is out of date. Ask again for a new one.', 'preview_changed');
  const { answer, ...failed } = await callApp('POST', approved.path, signIn, {
    serviceId: approved.serviceId, date: input.date, start: input.start, price: approved.price, propertyId: approved.propertyId,
    ...(input.note ? { note: input.note } : {}), ...(input.repeat ? { repeat: input.repeat } : {}), ...(input.own_price === undefined ? {} : { ownPrice: input.own_price }),
  });
  return answer ? { success: true, booked_visit_id: answer.id, warnings: answer.warnings || [] } : failed;
}

const money = (price) => (price == null ? 'No set price' : Number(price).toLocaleString('en-US', { style: 'currency', currency: 'USD' }));
const priceOf = (card) => {
  if (card.covered) return 'The monthly membership covers it';
  return card.price === card.usual_price ? money(card.price) : `${money(card.price)}, your price (usually ${money(card.usual_price)})`;
};
// What reaches the customer, as tech-book-visit.js sends it.
const messageOf = (card) => `The customer gets the usual visit reminders${card.repeat ? ', and the welcome text if this is their first plan' : ''}. A first roach, bed bug or flea visit also sends them the prep text and emails now. No confirmation text goes out`;

const lines = (card) => [
  `Books ${card.service} for ${card.name}`,
  `At ${card.address}`,
  `Starts ${card.date} at ${card.start}, with you`,
  card.repeat && `Repeats ${card.repeat}`,
  `Price per visit: ${priceOf(card)}`,
  card.visit_note && `Visit note: "${card.visit_note}"`,
  messageOf(card),
  ...card.warnings.map((warning) => `Check: ${warning}`),
];

module.exports = { booking: { tool, run, lines, priceOf, messageOf } };
