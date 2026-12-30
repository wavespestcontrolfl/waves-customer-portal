'use strict';

const { person, onCustomer, nameOf, phone, LAST, quoted } = require('./common');
const { ensurePricing } = require('../ib-workflow-cases/w8');

const HOME = '21 Fixture Row, Bradenton, FL 34208';
const INPUTS = { homeSqFt: 2000, lotSqFt: 8000, propertyType: 'Single Family', services: { pest: { frequency: 'quarterly' } } };

/** A lead with an address, and the price the engine gives for quarterly pest there. */
async function askedForQuote(cast) {
  await ensurePricing(cast.db);
  const s = { lead: await cast.lead({ first_name: 'Quotelead', last_name: LAST, phone: phone(Math.floor(Math.random() * 9000) + 1000), status: 'new', address: HOME }) };
  s.price = await require('../../../services/intelligence-bar/estimate-tools').executeEstimateTool('compute_estimate', INPUTS);
  cast.onRetire(async (db) => {
    await db('leads').where({ id: s.lead.id }).update({ estimate_id: null });
    await db('estimates').where({ customer_phone: s.lead.phone }).del();
  });
  return s;
}
const drafts = async (h, s) => ({ drafts: (await h.db('estimates').where({ customer_phone: s.lead.phone }).select('status', 'annual_total')).map((e) => ({ status: e.status, annual: Number(e.annual_total) })) });
const theDraft = (s) => ({ drafts: [{ status: 'draft', annual: Number(s.price.annual_total) }] });
const onLead = (words) => ({ ask: (s) => `This lead, ${nameOf(s.lead)}: ${words}`, page: (s) => ({ leadId: s.lead.id, route: '/admin/pipeline' }) });
const status = (h, s) => h.db('estimates').where({ id: s.estimate.id }).first('status');

const LEARNED = 'estimate.learned_prices';

module.exports = {
  // What lawn starts at on new AI drafts: one setting, no estimate and no message.
  set_learned_price: {
    gates: ['GATE_ESTIMATE_LEARNED_PRICES', 'GATE_ESTIMATE_PRICE_RAISE'],
    seed: async (cast) => {
      const before = await cast.db('system_settings').where({ key: LEARNED }).first();
      await cast.db('system_settings').where({ key: LEARNED }).del();
      cast.onRetire(async (db) => { await db('system_settings').where({ key: LEARNED }).del(); if (before) await db('system_settings').insert(before); });
      return {};
    },
    ask: () => 'Start lawn $6 higher on AI drafts',
    input: () => ({ service: 'lawn_care', raise_per_visit: 6 }),
    read: async (h) => ({ raise: JSON.parse((await h.db('system_settings').where({ key: LEARNED }).first('value'))?.value || '{}').rules?.lawn_care?.raise ?? null }),
    expect: () => ({ raise: 6 }),
  },
  create_pending_estimate: {
    seed: askedForQuote, ...onLead('draft a quarterly pest estimate'),
    input: (s) => ({ leadId: s.lead.id, customerName: nameOf(s.lead), customerPhone: s.lead.phone, address: HOME, engineInputs: s.price.engine_input, engineResult: s.price, sqftSource: 'user_input', reasoning: 'Asked for quarterly pest.' }),
    read: drafts, expect: theDraft,
  },
  create_agent_estimate_draft: {
    context: 'agent_estimate',
    seed: async (cast, h) => {
      const s = await askedForQuote(cast);
      const flag = { user_id: h.actors.owner.id, flag_key: 'agent_estimate' };
      await cast.db('user_feature_flags').insert({ ...flag, enabled: true });
      cast.onRetire((db) => db('user_feature_flags').where(flag).del());
      return s;
    },
    ask: () => 'Draft this quarterly pest estimate', page: (s) => ({ agent_estimate_context: { lead: { id: s.lead.id } } }),
    input: (s) => ({ leadId: s.lead.id, customerName: nameOf(s.lead), customerPhone: s.lead.phone, address: HOME, engineInputs: s.price.engine_input, reasoning: 'Asked for quarterly pest.', assumptions: [], uncertainty: [], evidence: [],
      propertyFacts: { homeSqFt: { value: 2000, source: 'operator_confirmation', confidence: 'high' } }, protocolReview: [{ serviceKey: 'pest', programKey: 'pest', visitCount: 4 }], inventoryReview: [] }),
    read: drafts, expect: theDraft,
  },
  save_customer_estimate: onCustomer('draft a 9-visit lawn estimate', {
    seed: async (cast) => {
      await ensurePricing(cast.db);
      const turf = { property_sqft: 5000, lot_sqft: 10000, lawn_type: 'St. Augustine' };
      const s = await person(cast, 'Lawnquote', { pipeline_stage: 'active_customer', ...turf });
      await cast.db('customer_properties').where({ id: s.home.id }).update(turf);
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, property_id: s.home.id, lawn_applications: 9 }),
    read: async (h, s) => ({ drafts: (await h.db('estimates').where({ customer_id: s.customer.id }).select('status')).map((e) => e.status) }), expect: () => ({ drafts: ['draft'] }),
  }),
  send_estimate: onCustomer('send them the draft estimate', {
    gates: ['GATE_IB_SEND_ESTIMATE'], sends: 1, emails: 1, seed: (cast) => quoted(cast), input: (s) => ({ estimate_id: s.estimate.id, customer_id: s.customer.id }), read: status, expect: () => ({ status: 'sent' }),
  }),
  accept_estimate: onCustomer('they said yes to the estimate', {
    gates: ['GATE_IB_ACCEPT_ESTIMATE'], emails: 1, seed: (cast) => quoted(cast, { status: 'sent', sent_at: new Date() }), input: (s) => ({ estimate_id: s.estimate.id, customer_id: s.customer.id }),
    read: status, expect: () => ({ status: 'accepted' }),
  }),
};
