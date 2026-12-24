/**
 * Intelligence Bar — call a customer or a lead
 * server/services/intelligence-bar/place-call-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to office work, office logins). place_call runs the handler behind every Call button
 * (POST /admin/communications/call, in process through placeCallFromAlert), with the body a customer's or a lead's page
 * sends. Waves rings a staff phone first; the customer hears nothing until someone answers it and presses 1.
 *
 * Always a confirm card, admin only, never owner-direct, platform path only, dark behind GATE_IB_PLACE_CALL. Narrower than
 * the pages: only a number saved on the customer or the lead, never one that was typed or heard.
 *
 *   unconfirmed -> a PREVIEW: nobody is called. `_version` pins the person, the number, the phone that rings and any live call.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then runs the handler once.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');

const PLACE_CALL_TOOLS = [
  {
    name: 'place_call',
    description: `Call ONE customer or lead: the Call button on their page. Waves rings the operator's own phone first, and the customer is dialed only after they answer and press 1. The first call returns a PREVIEW and rings nobody; the operator approves on the confirmation card.
Find the person first and pass customer_id or lead_id, never both. If more than one person matches, ask which. Never pick one.
It dials their main number. To reach another contact on the customer's file, pass that saved number as phone. A number that isn't saved on their record is refused.
Not for returning a voicemail or a promised callback: those are called back from the Calls page, which closes them.
Use for: "call Dana", "get Mr. Smith on the phone", "call that new lead".`,
    input_schema: {
      type: 'object',
      properties: {
        customer_id: { type: 'string', format: 'uuid' },
        lead_id: { type: 'string', format: 'uuid' },
        phone: { type: 'string', description: "Only to reach another number saved on this customer's file" },
      },
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const nameOf = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
const last4 = (phone) => String(phone).slice(-4);
const callable = (value) => require('../alert-call-button').callableNumber(value);

// Whose number each saved column holds (utils/known-caller-phone.js KNOWN_CALLER_PHONE_COLS, the columns the handler links by).
const CONTACT_NAMES = { service_contact_phone: 'service_contact_name', service_contact2_phone: 'service_contact2_name', service_contact3_phone: 'service_contact3_name' };

function savedNumbers(customer) {
  const { KNOWN_CALLER_PHONE_COLS } = require('../../utils/known-caller-phone');
  const rows = KNOWN_CALLER_PHONE_COLS.map((column) => ({ to: callable(customer[column]), contact: customer[CONTACT_NAMES[column]] || null }));
  return rows.filter((row, i) => row.to && rows.findIndex((other) => other.to === row.to) === i);
}

async function customerTarget(input) {
  const customer = await db('customers').where({ id: input.customer_id }).whereNull('deleted_at').first();
  if (!customer) return refusal('That customer was not found.', 'not_found');
  const name = nameOf(customer) || 'this customer';
  const numbers = savedNumbers(customer);
  const wanted = callable(input.phone || customer.phone);
  const picked = numbers.find((row) => row.to === wanted);
  if (picked) return { kind: 'customer', id: customer.id, customer_id: customer.id, name, ...picked };
  const others = numbers.map((row) => ({ contact: row.contact || name, phone: row.to }));
  return input.phone
    ? refusal(`That number isn't saved on ${name}'s record, so it can't be called from here.`, 'number_not_on_file', { saved_numbers: others })
    : refusal(`${name} has no main number that can be called.`, 'no_number', { saved_numbers: others });
}

async function leadTarget(input) {
  if (input.phone) return refusal('A lead is called at the number on the lead. Correct the lead first if it is wrong.', 'invalid_input');
  const lead = await db('leads').where({ id: input.lead_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name', 'phone', 'customer_id');
  if (!lead) return refusal('That lead was not found.', 'not_found');
  const name = nameOf(lead) || 'this lead';
  const to = callable(lead.phone);
  return to ? { kind: 'lead', id: lead.id, customer_id: lead.customer_id || null, name, to, contact: null } : refusal(`${name} has no number that can be called.`, 'no_number');
}

async function findTarget(input) {
  const ids = ['customer_id', 'lead_id'].filter((key) => input[key]);
  if (ids.length !== 1 || !UUID_RE.test(String(input[ids[0]]))) return refusal('Find the customer or the lead first, then pass one id.', 'invalid_input');
  return ids[0] === 'lead_id' ? leadTarget(input) : customerTarget(input);
}

// A staff call to them that may still be ringing or connected, from any Call button.
async function liveCall(target) {
  const { activeBridgeCall } = require('../call-bridge');
  const about = { customerId: target.customer_id, toPhone: target.to };
  const found = await Promise.all(['admin-click', 'admin-callback'].map((source) => activeBridgeCall({ source, ...about })));
  return found.find(Boolean)?.id || null;
}

async function buildPlan(input, actionContext) {
  const { isEnabled } = require('../../config/feature-gates');
  if (!isEnabled('twilioVoice')) return refusal('Calling is switched off.', 'calling_off');
  const target = await findTarget(input);
  if (target.error) return target;
  const [staff, live] = await Promise.all([
    require('../../routes/admin-communications').staffBridgePhone(actionContext.technicianId || null),
    liveCall(target),
  ]);
  if (staff.bridgePhone === target.to) return refusal('That is the phone Waves would ring first, so it can’t be called.', 'own_phone');
  return {
    preview: true,
    tool: 'place_call',
    name: target.name,
    contact: target.contact,
    is_lead: target.kind === 'lead',
    phone: target.to,
    rings_first_last4: last4(staff.bridgePhone),
    rings_own_cell: staff.own,
    may_text_after_voicemail: isEnabled('outboundVoicemailSms'),
    call_in_progress: Boolean(live),
    _version: { kind: target.kind, id: target.id, customer: target.customer_id, name: target.name, contact: target.contact, to: target.to, rings: staff.bridgePhone, live },
    note: 'PREVIEW ONLY: nobody was called.',
  };
}

const pretty = (phone) => String(phone).replace(/^\+1(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3');
const whoOf = (p) => (p.contact ? `${p.contact}, a contact for ${p.name},` : p.name);

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = [
    ['comms', `Calls ${whoOf(preview)} at ${pretty(preview.phone)}`],
    ['operational', preview.rings_own_cell
      ? `Rings your phone ending ${preview.rings_first_last4} first. They are dialed only after you press 1`
      : `Your login has no cell number, so it rings the office phone ending ${preview.rings_first_last4} first. They are dialed only after someone there presses 1`],
    ['comms', preview.may_text_after_voicemail && 'If their voicemail answers, Waves may hang up and text them that we called'],
    ['operational', preview.call_in_progress && 'A call to them may still be ringing or connected. This starts another one'],
  ];
  return lines.filter(([, text]) => text).map(([kind, text]) => ({ kind, text }));
}

const UNKNOWN = { outcome_unknown: true, code: 'execution_interrupted', error: 'The call may or may not have started. Check your phone before trying again.' };

function answerOf(plan, { status, json } = {}) {
  if (status === 200 && json?.success === true) {
    const phone = plan.rings_own_cell ? 'your phone' : `the office phone ending ${plan.rings_first_last4}`;
    return { success: true, name: plan.name, note: `Ringing ${phone} now. Answer it and press 1 to reach ${plan.contact || plan.name}.` };
  }
  return { failed: true, code: 'not_called', error: `The call did not start: ${json?.error || 'the phone system refused it'}` };
}

async function commit(input, actionContext) {
  const pinned = input._verified_place_call_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input, actionContext);
  if (plan.error) return refusal(`Nobody was called: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('Something changed after the card was shown, so nobody was called. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  const { to, customer } = plan._version;
  try {
    const answer = await require('../../routes/admin-communications').placeCallFromAlert({
      body: { to, ...(customer ? { customerIdHint: customer } : {}) }, technicianId: actionContext.technicianId || null,
    });
    return answerOf(plan, answer);
  } catch (err) {
    logger.error(`[intelligence-bar:place-call] handler failed (${err.code || err.name || 'error'})`);
    // call-bridge.js marks a sure rejection false; anything else may be ringing.
    return err.bridgeAmbiguous === false ? answerOf(plan) : UNKNOWN;
  }
}

async function executePlaceCallTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'place_call') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refusal('Calling from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibPlaceCallLive()) return refusal('Calling from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input, actionContext);
  } catch (err) {
    logger.error(`[intelligence-bar:place-call] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'call_failed', error: 'The number could not be checked, so nobody was called.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { PLACE_CALL_TOOLS, executePlaceCallTool, cardLines };
