'use strict';

/**
 * Intelligence Bar: the price a service starts at on new AI drafts, above the calculated price (learned-prices.js, owner
 * 2026-12-30). The weekly job files this card when his edits repeat; he can also ask for it, or end one. Owner login only,
 * always a card. It changes no estimate that exists.
 */
const Learned = require('../learned-prices');

const LEARNED_PRICE_TOOLS = [{
  name: 'set_learned_price',
  description: `Change how much higher than the calculated price a repeating service starts on NEW estimates the AI drafts from calls and texts, or end that with 0. Those drafts then wait for a person. It changes no estimate that exists, no website quote and no customer's bill. Returns a PREVIEW first.
Use for: "start lawn $6 higher on AI drafts", "stop raising pest on the AI estimates".`,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      service: { type: 'string', enum: Learned.LINES },
      raise_per_visit: { type: 'number', minimum: 0, maximum: Learned.MAX_RAISE, description: 'Dollars above the calculated price, each visit. 0 ends it' },
    },
    required: ['service', 'raise_per_visit'],
  },
}];

const start = (raise) => (raise > 0 ? `${Learned.dollars(raise)} above the calculated price each visit` : 'The calculated price');

async function executeLearnedPriceTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'set_learned_price') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return { error: 'Only the owner login can change this price.', code: 'permission_denied' };
  if (!Learned.live()) return { error: 'Learned prices are switched off.', code: 'gate_off' };
  const { service, raise_per_visit: to } = input;
  const from = Learned.raiseNow(await Learned.readState(), service);
  const about = { tool: toolName, service, service_name: Learned.nameOf(service), raise_now: from, raise_new: to, now: start(from), new: start(to) };
  if (input.confirmed === true) {
    const shown = input._verified_learned_price_version;
    const saved = shown?.from === from && await Learned.saveRaise(service, { from, to });
    return saved ? { success: true, ...about } : { error: 'This price changed since the card was shown. Nothing was saved.', code: 'preview_changed', failed: true, preview_changed: true };
  }
  if (from === to) return { already_set: true, ...about };
  return { preview: true, ...about, edits: Learned.editsInWords(await Learned.raisesSent(service)), _version: { from }, note: 'PREVIEW ONLY: nothing was saved.' };
}

/** What the card says will happen (authorization-contract.js OWN_CARD_LINES). */
const cardLines = (preview) => (preview?.tool === 'set_learned_price' ? [
  { kind: 'operational', text: `New AI drafts, ${preview.service_name}: ${preview.new}` },
  { kind: 'operational', text: `Now: ${preview.now}` },
  { kind: 'operational', text: `Your edits: ${preview.edits}` },
  { kind: 'operational', text: 'Drafts with a learned price wait for you. Estimates already made stay the same' },
] : []);

module.exports = { LEARNED_PRICE_TOOLS, executeLearnedPriceTool, cardLines };
