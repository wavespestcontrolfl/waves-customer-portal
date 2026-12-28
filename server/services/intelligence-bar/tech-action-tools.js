/**
 * Intelligence Bar: what a technician may do from the bar (owner 2026-12-28: "everything the app already allows them, with a
 * confirm tap on every change"). server/services/intelligence-bar/tech-action-tools.js
 *
 * Only a technician login is offered these or can run them: the office has its own tools. Each is a card first
 * (write-gates.js), and its confirmed run is the save behind the screen it matches:
 *   message_office   the Office button (services/staff-chat.js askOwner)
 *   add_customer     New customer on their Customers page (POST /admin/customers, services/tech-add-customer.js)
 */
const db = require('../../models/db');
const config = require('../../config');
const logger = require('../logger');
const { detailsIn } = require('../tech-add-customer');
const { nanpPhoneProblem } = require('../../utils/phone');
const { officeChatLive } = require('../../config/feature-gates');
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
}];
const AVAILABLE = { message_office: officeChatLive, add_customer: () => true };

/** The actions a technician login is offered now; the office is offered none. */
const techActionsFor = ({ isAdmin }) => (isAdmin === false ? TECH_ACTION_TOOLS.filter((tool) => AVAILABLE[tool.name]()) : []);

const refusal = (error, code) => ({ error, code });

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

/**
 * The app's own save, called with the technician's own sign-in, so every check on their screen runs here too. The sign-in comes
 * from the request that tapped the card; it is never read from the model, logged or kept.
 */
async function saveInApp(path, body, { staffAuthorization }) {
  if (!/^Bearer \S+$/.test(staffAuthorization || '')) return refusal('Your sign-in is missing. Sign in again and ask once more.', 'login_changed');
  const unknown = { outcome_unknown: true, code: 'execution_interrupted', error: 'It is not clear if this saved. Check before you try again.' };
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${config.port}/api${path}`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { Authorization: staffAuthorization, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    logger.warn(`[tech-actions] POST ${path} did not answer: ${err?.name}`);
    return unknown;
  }
  const saved = await response.json().catch(() => null);
  if (response.ok && saved) return { saved };
  // Only a plain refusal proves that nothing was saved.
  if (response.status < 400 || response.status >= 500) return unknown;
  return refusal(typeof saved?.error === 'string' ? saved.error.slice(0, 300) : 'The app refused this. Nothing was saved.', 'not_saved');
}

const CUSTOMER_FIELDS = { first_name: 'firstName', last_name: 'lastName', phone: 'phone', email: 'email', address: 'addressLine1', unit: 'addressLine2', city: 'city', zip: 'zip', note: 'notes' };

async function addCustomer(input, _who, actionContext) {
  const { sent, problem } = detailsIn(Object.fromEntries(Object.entries(CUSTOMER_FIELDS).map(([from, to]) => [to, input[from]])));
  const wrong = problem || nanpPhoneProblem(sent.phone);
  if (wrong) return refusal(wrong, 'details_needed');
  if (input.confirmed !== true) return { preview: true, tool: 'add_customer', customer: sent, note: 'PREVIEW ONLY: nobody was added.' };
  const { saved, ...failed } = await saveInApp('/admin/customers', sent, actionContext);
  return saved ? { success: true, customer_id: saved.id, name: nameOf(sent) } : failed;
}
const nameOf = (customer) => [customer.firstName, customer.lastName].filter(Boolean).join(' ');
const addressOf = (customer) => [customer.addressLine1, customer.addressLine2, `${customer.city} ${customer.zip}`].filter(Boolean).join(', ');

const HANDLERS = { message_office: messageOffice, add_customer: addCustomer };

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
};
const cardLines = (preview) => (LINES[preview?.tool]?.(preview) || []).filter(Boolean).map((text) => ({ kind: 'operational', text }));

module.exports = { TECH_ACTION_TOOLS, techActionsFor, executeTechActionTool, cardLines, nameOf, addressOf };
