'use strict';

/**
 * A stand-in for the Stripe client: answers the few calls the bar's money buttons make and records every one. Any other
 * call throws, so a button that starts using a new Stripe call shows up here instead of reaching the real one.
 */
const calls = [];
const card = (id) => ({ id, type: 'card', customer: null, card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2031, funding: 'debit', country: 'US' } });
const intent = (params, id = 'pi_test_new') => ({ id, status: 'succeeded', amount: params.amount, amount_received: params.amount, currency: 'usd', metadata: params.metadata || {}, latest_charge: (params.expand || []).includes('latest_charge') ? { id: 'ch_test_new', receipt_url: null, payment_method_details: card('x') } : 'ch_test_new' });
const ANSWERS = {
  'customers.retrieve': (id) => ({ id, metadata: {}, invoice_settings: {} }),
  'paymentMethods.retrieve': (id) => card(id),
  'paymentMethods.detach': (id) => card(id),
  'paymentIntents.create': (params) => intent(params),
  'paymentIntents.retrieve': (id) => ({ ...intent({ amount: 11700 }, id), status: 'succeeded' }),
  'charges.retrieve': (id) => ({ id, amount: 11700, amount_refunded: 0, refunded: false, status: 'succeeded' }),
  'refunds.list': () => ({ data: [] }),
  'refunds.create': (params) => ({ id: 're_test_new', status: 'succeeded', amount: params.amount ?? 11700, metadata: params.metadata || {} }),
};
const client = new Proxy({}, {
  get: (_t, resource) => new Proxy({}, {
    get: (_r, verb) => async (...args) => {
      const name = `${String(resource)}.${String(verb)}`;
      calls.push({ name, params: args.find((a) => a && typeof a === 'object') || {} });
      if (!ANSWERS[name]) throw new Error(`No stand-in for Stripe ${name}`);
      return ANSWERS[name](...args);
    },
  }),
});
/** The writes asked of Stripe, as `resource.verb amount-in-cents` (no amount: the verb alone). */
const writes = () => calls.filter((c) => !/\.(retrieve|list)$/.test(c.name)).map((c) => (c.params.amount === undefined ? c.name : `${c.name} ${c.params.amount}`));

module.exports = { client, calls, writes };
