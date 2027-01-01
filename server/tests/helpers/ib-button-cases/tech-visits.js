'use strict';

const { person, plusDaysET } = require('./common');
const { uuid, removeBillingRows } = require('../ib-workflow-fixtures');

// A technician's own visit, as the Schedule buttons change it (owner 2026-12-30). Each save rings the admins once.
const visitOf = (over = {}, first = 'Techvisit') => async (cast, h) => {
  const s = await person(cast, first, { pipeline_stage: 'active_customer' });
  s.visit = uuid();
  await cast.db('scheduled_services').insert({ id: s.visit, customer_id: s.customer.id, technician_id: h.actors.tech.id, scheduled_date: plusDaysET(5), window_start: '10:00', window_end: '11:00',
    service_type: 'General Pest Control', status: 'confirmed', estimated_price: 149, ...over });
  cast.onRetire(async (db, failed) => {
    await db('notifications').whereRaw("metadata::jsonb->>'customerId' = ?", [s.customer.id]).del();
    await removeBillingRows(db, [s.customer.id], failed);
  });
  return s;
};
const bells = async (h, s) => Number((await h.db('notifications').whereRaw("metadata::jsonb->>'customerId' = ?", [s.customer.id]).count('* as n').first()).n);
const theVisit = async (h, s) => {
  const { status, estimated_price: price } = await h.db('scheduled_services').where({ id: s.visit }).first('status', 'estimated_price');
  return { status, price: Number(price), bells: await bells(h, s) };
};

/** Finished today by this technician, with its $149 bill open. */
const finished = async (cast, h) => {
  const s = await visitOf({ scheduled_date: plusDaysET(0), status: 'completed', completed_at: new Date() }, 'Techpays')(cast, h);
  const id = uuid();
  s.invoice = id;
  await cast.db('service_records').insert({ id: uuid(), customer_id: s.customer.id, technician_id: h.actors.tech.id, scheduled_service_id: s.visit, service_date: plusDaysET(0), service_type: 'General Pest Control', status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'completed' }) });
  await cast.db('invoices').insert({ id, customer_id: s.customer.id, scheduled_service_id: s.visit, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'sent', sent_at: new Date(),
    subtotal: 149, total: 149, due_date: plusDaysET(10), service_type: 'General Pest Control', title: 'General Pest Control', line_items: JSON.stringify([{ client_id: `scheduled_${s.visit}_primary`, description: 'General Pest Control', quantity: 1, unit_price: 149, amount: 149 }]) });
  cast.onRetire(async (db) => {
    await db('receipt_delivery_jobs').where({ invoice_id: id }).del();
    await db('technicians').where({ id: h.actors.tech.id }).update({ can_manage_billing: false });
  });
  await cast.db('technicians').where({ id: h.actors.tech.id }).update({ can_manage_billing: true });
  return s;
};
/** The same, with a Visa the customer saved for visit charges. */
const finishedWithCard = async (cast, h) => {
  const s = await finished(cast, h);
  s.stripeCustomer = `cus_test${s.customer.id.slice(0, 8)}`;
  s.card = `pm_test${s.customer.id.slice(0, 8)}`;
  const id = uuid();
  await cast.db('customers').where({ id: s.customer.id }).update({ stripe_customer_id: s.stripeCustomer });
  await cast.db('payment_methods').insert({ id, customer_id: s.customer.id, processor: 'stripe', method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: 12, exp_year: 2031, card_funding: 'debit',
    stripe_payment_method_id: s.card, stripe_customer_id: s.stripeCustomer, is_default: true });
  await cast.db('payment_method_consents').insert({ customer_id: s.customer.id, payment_method_id: id, stripe_payment_method_id: s.card, source: 'portal', consent_text_version: 'v99', consent_text_snapshot: 'fixture' });
  cast.onRetire((db) => db('payment_methods').where({ customer_id: s.customer.id }).del());
  return s;
};
const theBill = async (h, s) => {
  const { status, payment_method: method } = await h.db('invoices').where({ id: s.invoice }).first('status', 'payment_method');
  return { status, method, bells: await bells(h, s) };
};

/** Two jobs of this technician at one home, an hour apart: one linked visit. */
const twoJobs = async (cast, h) => {
  const s = await visitOf()(cast, h);
  await cast.db('scheduled_services').where({ id: s.visit }).update({ property_id: s.home.id });
  s.lawn = await cast.visit(s.customer.id, { service_type: 'Lawn Care', scheduled_date: plusDaysET(5), window_start: '11:00', window_end: '12:00', property_id: s.home.id, technician_id: h.actors.tech.id });
  return s;
};
const bothJobs = async (h, s) => [await theVisit(h, s), (await h.db('scheduled_services').where({ id: s.lawn.id }).first('status')).status];

module.exports = {
  cancel_my_visit: {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_CANCEL_VISITS'], seed: visitOf(),
    ask: (s) => `Cancel ${s.customer.first_name}'s visit and do not text them`, input: (s) => ({ service_id: s.visit, action: 'cancel', text_customer: false }),
    read: theVisit, expect: () => ({ status: 'cancelled', bells: 1 }),
  },
  'cancel_my_visit (both of two linked visits)': {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_CANCEL_VISITS', 'GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE'], seed: twoJobs,
    ask: (s) => `Cancel both of ${s.customer.first_name}'s visits and do not text them`, input: (s) => ({ service_id: s.visit, action: 'cancel', linked_visits: 'all', text_customer: false }),
    card: [/Cancels Lawn Care/, /Cancel both for/], read: bothJobs, expect: () => [{ status: 'cancelled', bells: 1 }, 'cancelled'],
  },
  'cancel_my_visit (skip one of a plan)': {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_CANCEL_VISITS'], seed: visitOf({ is_recurring: true, recurring_pattern: 'quarterly' }),
    ask: (s) => `Skip ${s.customer.first_name}'s visit`, input: (s) => ({ service_id: s.visit, action: 'skip' }),
    read: theVisit, expect: () => ({ status: 'skipped', bells: 1 }),
  },
  change_visit_price: {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_PRICE_CHANGES'], seed: visitOf(),
    ask: (s) => `Make ${s.customer.first_name}'s visit 120, small yard`, input: (s) => ({ service_id: s.visit, price: 120, reason: 'Small yard' }),
    read: theVisit, expect: () => ({ status: 'confirmed', price: 120, bells: 1 }),
  },
  take_visit_payment: {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_BILLING'], seed: finished,
    ask: (s) => `${s.customer.first_name} paid with check 1042`, input: (s) => ({ service_id: s.visit, how: 'check', check_number: '1042' }),
    read: theBill, expect: () => ({ status: 'paid', method: 'check', bells: 1 }),
  },
  'take_visit_payment (saved card)': {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_CARD_ON_FILE'], sends: 1, emails: 1, seed: finishedWithCard, stripe: (s) => [`paymentIntents.create 14900 ${s.stripeCustomer} ${s.card}`],
    ask: (s) => `Charge ${s.customer.first_name}'s card on file`, input: (s) => ({ service_id: s.visit, how: 'saved_card' }),
    read: theBill, expect: () => ({ status: 'paid', bells: 1 }),
  },
};
