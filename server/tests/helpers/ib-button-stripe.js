'use strict';

/**
 * A stand-in for the Stripe client: answers the few calls the bar's money buttons make and records every one. Any other
 * call throws, so a button that starts using a new Stripe call shows up here instead of reaching the real one.
 */
const calls = [];
const card = (id) => ({ id, type: 'card', customer: null, card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2031, funding: 'debit', country: 'US' } });
const intent = (params, id = 'pi_test_new') => ({ id, status: 'succeeded', amount: params.amount, amount_received: params.amount, currency: 'usd', metadata: params.metadata || {}, latest_charge: (params.expand || []).includes('latest_charge') ? { id: 'ch_test_new', receipt_url: null, payment_method_details: card('x') } : 'ch_test_new' });
const payout = (over) => ({ id: 'po_test_new', object: 'payout', amount: 25000, currency: 'usd', method: 'standard', automatic: false, status: 'pending', created: 1764547200, arrival_date: 1764720000, metadata: {}, ...over });
// A charge or a refund that Stripe could run twice, or a charge left unconfirmed, is refused here.
const once = (answer) => (params, options) => {
  if (!options?.idempotencyKey) throw new Error('This Stripe write has no idempotency key');
  return answer(params);
};
const ANSWERS = {
  'balance.retrieve': () => ({ available: [{ amount: 90000, currency: 'usd' }], pending: [], instant_available: [{ amount: 90000, currency: 'usd' }] }),
  'payouts.retrieve': (id) => payout({ id, ...calls.find((c) => c.name === 'payouts.create')?.params, status: calls.some((c) => c.name === 'payouts.cancel') ? 'canceled' : 'pending' }),
  'payouts.list': () => ({ data: [ANSWERS['payouts.retrieve']('po_test_new')], has_more: false }),
  'payouts.create': once((params) => payout({ amount: params.amount, method: params.method })),
  'payouts.cancel': (id) => payout({ id, status: 'canceled' }),
  'customers.retrieve': (id) => ({ id, metadata: {}, invoice_settings: {} }),
  'paymentMethods.retrieve': (id) => card(id),
  'paymentMethods.detach': (id) => card(id),
  'paymentIntents.create': once((params) => { if (params.confirm !== true) throw new Error('This charge is not confirmed'); return intent(params); }),
  'paymentIntents.retrieve': (id) => ({ ...intent({ amount: 11700 }, id), status: 'succeeded' }),
  'charges.retrieve': (id) => ({ id, amount: 11700, amount_refunded: 0, refunded: false, status: 'succeeded' }),
  'refunds.list': () => ({ data: [] }),
  'refunds.create': once((params) => ({ id: 're_test_new', status: 'succeeded', amount: params.amount ?? 11700, metadata: params.metadata || {} })),
};
const client = new Proxy({}, {
  get: (_t, resource) => new Proxy({}, {
    get: (_r, verb) => async (...args) => {
      const name = `${String(resource)}.${String(verb)}`;
      calls.push({ name, id: typeof args[0] === 'string' ? args[0] : undefined, params: args.find((a) => a && typeof a === 'object') || {} });
      if (!ANSWERS[name]) throw new Error(`No stand-in for Stripe ${name}`);
      return ANSWERS[name](...args);
    },
  }),
});
/** The writes asked of Stripe: `resource.verb`, the amount in cents, then who or what it was aimed at. */
const writes = () => calls.filter((c) => !/\.(retrieve|list)$/.test(c.name)).map(({ name, id, params: p }) => (
  [name, p.amount, id, p.customer, p.payment_method, p.payment_intent, p.charge, name === 'payouts.create' && p.method].filter(Boolean).join(' ')));

module.exports = { client, calls, writes };
