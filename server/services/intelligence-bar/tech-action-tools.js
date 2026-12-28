/**
 * Intelligence Bar: what a technician may do from the bar (owner 2026-12-28: "everything the app already allows them, with a
 * confirm tap on every change"). server/services/intelligence-bar/tech-action-tools.js
 *
 * Only a technician login is offered these or can run them: the office has its own tools. Each is a card first
 * (write-gates.js), and its confirmed run is the save behind the screen it matches:
 *   message_office   the Office button (services/staff-chat.js askOwner)
 */
const db = require('../../models/db');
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
}];
const AVAILABLE = { message_office: officeChatLive };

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

const HANDLERS = { message_office: messageOffice };

async function executeTechActionTool(toolName, input = {}, techContext = {}, actionContext = {}) {
  if (!Object.hasOwn(HANDLERS, toolName)) return { error: `Unknown tool: ${toolName}` };
  if (techContext?.techRole !== 'technician' || !techContext.techId) return refusal('Only a technician can do this here.', 'permission_denied');
  if (!AVAILABLE[toolName]()) return refusal('This is switched off right now. Nothing was done.', 'switched_off');
  return HANDLERS[toolName](input, techContext, actionContext);
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
const cardLines = (preview) => (preview?.tool === 'message_office' ? [
  { kind: 'operational', text: `Sends the office: "${preview.message}"` },
  ...(preview.about ? [{ kind: 'operational', text: `About the stop at ${preview.about}` }] : []),
  { kind: 'operational', text: 'Only the office gets it. No customer is contacted' },
] : []);

module.exports = { TECH_ACTION_TOOLS, techActionsFor, executeTechActionTool, cardLines };
