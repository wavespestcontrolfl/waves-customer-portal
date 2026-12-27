'use strict';

/**
 * Intelligence Bar: remember what the owner decided about one customer (customer-decisions.js, owner 2026-12-26). Owner login
 * only, always a card, so nobody else's words, a customer's text or a model's guess becomes "the owner said". It saves words:
 * no charge, reminder, text or visit changes, and the card says that.
 */
const db = require('../../models/db');
const Decisions = require('../customer-decisions');
const { ACTIONS, TARGETS, MAX_WORDS } = Decisions;

const CUSTOMER_DECISION_TOOLS = [{
  name: 'remember_customer_decision',
  description: `Remember what the owner decided about one customer, or about some of their bills, visits or homes, so every agent and later answer knows it. It only saves the decision: it stops no charge, reminder, text or visit by itself, so offer that change too when they want it.
Name every bill, visit or home it is about in targets (ids from get_customer_history standing). Leave targets out only when it is about the whole customer. To take a decision back, send end_decision_id alone with customer_id.
Use for: "remember, hold these five bills", "remember to keep her Sunday visit", "don't ask me about this customer's price again", "forget that decision".`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      customer_id: { type: 'string', format: 'uuid' },
      action: { type: 'string', enum: Object.keys(ACTIONS), description: Object.entries(ACTIONS).map(([key, means]) => `${key}: ${means}`).join('; ') },
      words: { type: 'string', minLength: 1, maxLength: MAX_WORDS, description: "The operator's own words" },
      targets: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['type', 'id'],
        properties: { type: { type: 'string', enum: Object.keys(TARGETS) }, id: { type: 'string', format: 'uuid' } } } },
      ends_on: { type: 'string', format: 'date', description: 'Last day it holds, YYYY-MM-DD. Only when they give one' },
      end_decision_id: { type: 'string', format: 'uuid', description: 'The decision to take back' },
    },
    required: ['customer_id'],
  },
}];

const CHANGED = { error: 'Something this card named has changed since it was shown. Nothing was saved. Try again.', code: 'preview_changed', failed: true, preview_changed: true };
// Saved words are read back under `prior_words` and `replaced_words`: owner-direct.js knows such keys as text somebody typed earlier.
const nameOf = (customer) => [customer.first_name, customer.last_name].filter(Boolean).join(' ');

async function takeBack(input) {
  const customer = await db('customers').where({ id: input.customer_id }).whereNull('deleted_at').first('id', 'first_name', 'last_name');
  const decision = customer && (await Decisions.listDecisions(db, customer.id)).find((row) => row.id === input.end_decision_id);
  if (!decision) return { error: 'That decision was not found, or it has already ended.', code: 'not_found' };
  const about = { tool: 'remember_customer_decision', customer_id: customer.id, customer_name: nameOf(customer), prior_words: decision.words, means: decision.means, decided_on: decision.decided_on, ends_on: decision.ends_on, about: decision.about };
  if (input.confirmed !== true) return { preview: true, ...about, _version: { ends: decision.id }, note: 'PREVIEW ONLY: nothing was saved.' };
  const ended = await Decisions.endDecision(db, customer.id, decision.id);
  return ended ? { success: true, ...about } : { error: 'That decision has already ended.', code: 'not_found', failed: true };
}

async function executeCustomerDecisionTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'remember_customer_decision') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return { error: 'Only the owner login can save a decision.', code: 'permission_denied' };
  if (input.end_decision_id) return takeBack(input);
  const plan = await Decisions.planDecision(db, input);
  if (plan.error) return plan;
  const about = { tool: toolName, customer_id: plan.customer.id, customer_name: nameOf(plan.customer), means: ACTIONS[plan.action], words: plan.words,
    about: plan.targets.length ? plan.targets.map((t) => t.label) : ['the whole customer'], ends_on: plan.endsOn, replaced_words: plan.replaces.map((old) => old.words) };
  // What the card showed: Confirm saves only while it still names the same records, in the same words, and ends the same decisions.
  const version = { replaces: plan.replaces.map((old) => old.id), about: plan.targets.map((t) => `${t.type}:${t.id}:${t.label}`) };
  const pin = (value) => JSON.stringify([value?.replaces, value?.about]);
  if (input.confirmed !== true) return { preview: true, ...about, _version: version, note: 'PREVIEW ONLY: nothing was saved.' };
  const pinned = pin(input._verified_customer_decision_version) === pin(version);
  const saved = pinned && await Decisions.saveDecision(db, plan, { recordedBy: actionContext.technicianId || null });
  if (!saved) return CHANGED;
  return { success: true, decision_id: saved.id, replaced: saved.replaced, ...about };
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
function cardLines(preview) {
  if (preview?.tool !== 'remember_customer_decision') return [];
  const about = preview.about.join('; ');
  const said = preview.prior_words ? `Forgets for ${preview.customer_name}: ${preview.means}. "${preview.prior_words}", said ${preview.decided_on}` : `Remembers for ${preview.customer_name}: ${preview.means}. "${preview.words}"`;
  return [
    { kind: 'customer', text: said },
    { kind: 'operational', text: `About: ${about}` },
    ...(preview.replaced_words || []).map((words) => ({ kind: 'operational', text: `Replaces: "${words}"` })),
    ...(preview.ends_on ? [{ kind: 'operational', text: `Holds through ${preview.ends_on}` }] : []),
    { kind: 'operational', text: 'Only saves the words. No charge, reminder, text or visit changes' },
  ];
}

module.exports = { CUSTOMER_DECISION_TOOLS, executeCustomerDecisionTool, cardLines };
