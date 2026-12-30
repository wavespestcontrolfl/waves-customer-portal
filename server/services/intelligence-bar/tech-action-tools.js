/**
 * Intelligence Bar: what a technician may do from the bar (owner 2026-12-28: "everything the app already allows them, with a
 * confirm tap on every change"). server/services/intelligence-bar/tech-action-tools.js
 *
 * Only a technician login is offered these or can run them: the office has its own tools. Each is a card first
 * (write-gates.js), and its confirmed run is the save behind the screen it matches:
 *   message_office   the Office button (services/staff-chat.js askOwner)
 *   add_customer     New customer on their Customers page (POST /admin/customers, services/tech-add-customer.js)
 *   book_visit       Book on a stop, or on a customer they just added (tech-book-action.js)
 *   change_my_cart, order_my_cart   their own cart on Schedule (tech-cart-action.js)
 *   cancel_my_visit, change_visit_price, take_visit_payment   the same buttons on a visit (tech-visit-actions.js)
 */
const db = require('../../models/db');
const { detailsIn } = require('../tech-add-customer');
const { nanpPhoneProblem } = require('../../utils/phone');
const { refusal, callApp } = require('./tech-app-call');
const { booking } = require('./tech-book-action');
const { cartActions } = require('./tech-cart-action');
const { visitActions } = require('./tech-visit-actions');
const { officeChatLive, techBookVisitLive, techCartOrdersLive, techCancelVisitsLive, techPriceChangesLive, techBillingLive, techCardOnFileLive } = require('../../config/feature-gates');
const { technicianCurrentVisitFilter } = require('../technician-visit-scope');

const MESSAGE_MAX = 2000;

const TECH_ACTION_TOOLS = [{
  name: 'message_office',
  description: `Send the office a message from the technician, as the Office button does: a question, a problem (a broken tool, a low product, a customer issue) or news about a stop. Write it in the technician's own words and add nothing they did not say. It returns a PREVIEW first and sends nothing.
When it is about a stop, pass that visit's service_id, so the office sees whose stop it is. It cannot carry a photo: for one, the technician taps Office.
It never reaches a customer.
Use for: "tell the office the sprayer is leaking", "ask Adam if I can skip the back yard", "let them know I'm running late".`,
  input_schema: {
    type: 'object',
    properties: {
      message: { type: 'string', minLength: 1, maxLength: MESSAGE_MAX, description: "The technician's own words" },
      service_id: { type: 'string', format: 'uuid', description: 'Scheduled service ID of the stop it is about' },
    },
    required: ['message'],
  },
}, {
  name: 'add_customer',
  description: `Add a new customer, as New customer on the technician's Customers page does. It returns a PREVIEW first and saves nothing.
Ask for what is missing: first name, phone number, street address, city and ZIP code are needed. Never guess one. It sets no plan or price and sends the customer nothing. A phone number that is already on a customer's record is refused: the office decides.
Use for: "add a new customer, Nia Sample, 941 555 0142, 12 Test Way, Bradenton 34205".`,
  input_schema: {
    type: 'object',
    properties: {
      first_name: { type: 'string' }, last_name: { type: 'string' },
      phone: { type: 'string' }, email: { type: 'string' },
      address: { type: 'string', description: 'Street address, without the city' },
      unit: { type: 'string', description: 'Unit or apartment, when there is one' },
      city: { type: 'string' }, zip: { type: 'string' },
      note: { type: 'string', description: "A note about them, in the technician's own words" },
    },
    required: ['first_name', 'phone', 'address', 'city', 'zip'],
  },
}, booking.tool, ...cartActions.tools, ...visitActions.tools];
const AVAILABLE = {
  message_office: officeChatLive, add_customer: () => true, book_visit: techBookVisitLive, change_my_cart: techCartOrdersLive, order_my_cart: techCartOrdersLive,
  cancel_my_visit: techCancelVisitsLive, change_visit_price: techPriceChangesLive, take_visit_payment: () => techBillingLive() || techCardOnFileLive(),
};

/** The actions a technician login is offered now; the office is offered none. */
const techActionsFor = ({ isAdmin }) => (isAdmin === false ? TECH_ACTION_TOOLS.filter((tool) => AVAILABLE[tool.name]()) : []);

async function ownStop(techId, serviceId) {
  return technicianCurrentVisitFilter({ techRole: 'technician', technicianId: techId }, db('scheduled_services'))
    .leftJoin('customers', 'customers.id', 'scheduled_services.customer_id')
    .where('scheduled_services.id', serviceId)
    .first('scheduled_services.id', 'customers.first_name', 'customers.last_name');
}

async function messageOffice(input, { techId }, { operationId }) {
  const message = String(input.message || '').trim();
  if (!message) return refusal('There are no words to send.', 'no_words');
  const stop = input.service_id ? await ownStop(techId, input.service_id) : null;
  if (input.service_id && !stop) return refusal('That visit is not one of yours. Leave it out, or pick the right stop.', 'not_your_visit');
  const about = stop ? `${stop.first_name || ''} ${stop.last_name || ''}`.trim() : null;
  if (input.confirmed !== true) return { preview: true, tool: 'message_office', message, about, note: 'PREVIEW ONLY: nothing was sent.' };
  const login = await db('technicians').where({ id: techId, active: true }).first('id', 'name', 'auth_token_version');
  if (!login) return refusal('Your sign-in changed. Sign in again and resend this message.', 'login_changed');
  // The card's own id: a second run of the same card can only find the first message.
  const sent = await require('../staff-chat').askOwner({ login, clientId: operationId, body: message, stopKey: stop ? `row:${stop.id}` : null });
  return { success: true, message_id: sent.id, sent: message, about };
}

const CUSTOMER_FIELDS = { first_name: 'firstName', last_name: 'lastName', phone: 'phone', email: 'email', address: 'addressLine1', unit: 'addressLine2', city: 'city', zip: 'zip', note: 'notes' };

async function addCustomer(input, _who, actionContext) {
  const { sent, problem } = detailsIn(Object.fromEntries(Object.entries(CUSTOMER_FIELDS).map(([from, to]) => [to, input[from]])));
  const wrong = problem || nanpPhoneProblem(sent.phone);
  if (wrong) return refusal(wrong, 'details_needed');
  if (input.confirmed !== true) return { preview: true, tool: 'add_customer', customer: sent, note: 'PREVIEW ONLY: nobody was added.' };
  const { answer: saved, ...failed } = await callApp('POST', '/api/admin/customers', actionContext, sent);
  return saved ? { success: true, customer_id: saved.id, name: nameOf(sent) } : failed;
}
const nameOf = (customer) => [customer.firstName, customer.lastName].filter(Boolean).join(' ');
const addressOf = (customer) => [customer.addressLine1, customer.addressLine2, `${customer.city} ${customer.zip}`].filter(Boolean).join(', ');

const HANDLERS = { message_office: messageOffice, add_customer: addCustomer, book_visit: booking.run, ...cartActions.handlers, ...visitActions.handlers };

async function executeTechActionTool(toolName, input = {}, techContext = {}, actionContext = {}) {
  if (!Object.hasOwn(HANDLERS, toolName)) return { error: `Unknown tool: ${toolName}` };
  if (techContext?.techRole !== 'technician' || !techContext.techId) return refusal('Only a technician can do this here.', 'permission_denied');
  if (!AVAILABLE[toolName]()) return refusal('This is switched off right now. Nothing was done.', 'switched_off');
  return HANDLERS[toolName](input, techContext, actionContext);
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
const LINES = {
  message_office: (preview) => [
    `Sends the office: "${preview.message}"`,
    preview.about && `About the stop at ${preview.about}`,
    'Only the office gets it. No customer is contacted',
  ],
  add_customer: ({ customer }) => [
    `Adds ${nameOf(customer)} as a new customer`,
    `Phone ${customer.phone}`,
    customer.email && `Email ${customer.email}`,
    `Address ${addressOf(customer)}`,
    customer.notes && `Note: "${customer.notes}"`,
    'The office is told. The customer is not contacted',
  ],
  book_visit: booking.lines,
  ...cartActions.lines,
  ...visitActions.lines,
};
const cardLines = (preview) => (LINES[preview?.tool]?.(preview) || []).filter(Boolean).map((text) => ({ kind: 'operational', text }));

module.exports = { TECH_ACTION_TOOLS, techActionsFor, executeTechActionTool, cardLines, nameOf, addressOf };
