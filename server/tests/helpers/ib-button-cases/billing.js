'use strict';

const { person, onCustomer, plusDaysET } = require('./common');
const { uuid, removeBillingRows } = require('../ib-workflow-fixtures');

const ymd = (value) => require('../../../utils/datetime-et').dateOnlyString(value);
const LINES = [{ description: 'Pest Control', quantity: 1, unit_price: 117, amount: 117 }];

/** A customer with one $117 invoice, sent and unpaid unless told otherwise. */
async function billed(cast, over = {}) {
  const s = await person(cast, 'Billing', { pipeline_stage: 'active_customer' });
  const id = uuid();
  s.invoice = {
    id, customer_id: s.customer.id, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'sent', sent_at: new Date(),
    subtotal: 117, total: 117, due_date: plusDaysET(10), service_type: 'Pest Control', title: 'Pest Control', line_items: JSON.stringify(LINES), ...over,
  };
  await cast.db('invoices').insert(s.invoice);
  cast.onRetire(async (db, failed) => {
    for (const table of ['payment_plans', 'invoice_followup_sequences', 'receipt_delivery_jobs']) await db(table).where({ invoice_id: id }).del();
    await removeBillingRows(db, [s.customer.id], failed);
  });
  return s;
}
const withReminders = async (cast, over = {}) => {
  const s = await billed(cast);
  await cast.db('invoice_followup_sequences').insert({ invoice_id: s.invoice.id, customer_id: s.customer.id, status: 'active', step_index: 0, next_touch_at: new Date(Date.now() + 5 * 86400000), ...over });
  return s;
};
/** The customer's saved Visa, as Stripe and the portal both know it. */
async function withCard(cast, h) {
  const s = await billed(cast);
  s.stripeCustomer = `cus_test${s.customer.id.slice(0, 8)}`;
  await cast.db('customers').where({ id: s.customer.id }).update({ stripe_customer_id: s.stripeCustomer });
  s.method = { id: uuid(), customer_id: s.customer.id, processor: 'stripe', method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: 12, exp_year: 2031, card_funding: 'debit',
    stripe_payment_method_id: `pm_test${s.customer.id.slice(0, 8)}`, stripe_customer_id: s.stripeCustomer, is_default: true };
  await cast.db('payment_methods').insert(s.method);
  cast.onRetire((db) => db('payment_methods').where({ customer_id: s.customer.id }).del());
  return s;
}
const theInvoice = (...columns) => async (h, s) => {
  const row = await h.db('invoices').where({ id: s.invoice.id }).first(...columns);
  return Object.fromEntries(columns.map((c) => [c, /_at$/.test(c) ? !!row[c] : c === 'due_date' ? ymd(row[c]) : row[c]]));
};
const reminders = async (h, s) => ({ status: (await h.db('invoice_followup_sequences').where({ invoice_id: s.invoice.id }).first('status')).status });
const thePlan = async (h, s) => ({ status: ((await h.db('payment_plans').where({ invoice_id: s.invoice.id }).orderBy('created_at', 'desc').first('status')) || {}).status });
const onInvoice = (words, rest) => onCustomer(`invoice: ${words}`, { seed: (cast) => billed(cast), input: (s) => ({ invoice_id: s.invoice.id }), ...rest });

const LONG_AGO = new Date(Date.now() - 5 * 86400000);
const EDITS = ['GATE_IB_INVOICE_EDITS'];
const REMINDERS = ['GATE_IB_INVOICE_REMINDERS'];

module.exports = {
  create_invoice: onCustomer('make a draft bill for a $95 mosquito treatment', {
    seed: async (cast) => { const s = await person(cast, 'Billing'); cast.onRetire((db, failed) => removeBillingRows(db, [s.customer.id], failed)); return s; },
    input: (s) => ({ customer_id: s.customer.id, title: 'Mosquito treatment', line_items: [{ description: 'Mosquito treatment', quantity: 1, unit_price: 95 }] }),
    read: async (h, s) => (await h.db('invoices').where({ customer_id: s.customer.id }).select('status', 'total')).map((r) => ({ status: r.status, total: Number(r.total) })),
    expect: () => [{ status: 'draft', total: 95 }],
  }),
  // A property manager who pays on receipt; a job was already billed by hand on the manager's own record, tied to no visit.
  'create_invoice (someone else pays)': onCustomer('draft a $95 bill to whoever pays for them', {
    seed: async (cast) => {
      const s = await person(cast, 'Tenant', { address_line1: '4120 Example Heron Drive', zip: '34205' });
      const email = `ap-${uuid().slice(0, 8)}@example.invalid`;
      s.manager = await person(cast, 'Manager', { email });
      [s.payer] = await cast.db('payers').insert({ display_name: 'Example Property Group', ap_email: email, payment_terms: 'due_on_receipt' }).returning('*');
      await cast.db('customers').where({ id: s.customer.id }).update({ payer_id: s.payer.id });
      const id = uuid();
      await cast.db('invoices').insert({ id, customer_id: s.manager.customer.id, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'sent', subtotal: 95, total: 95, title: 'Mosquito treatment', notes: 'Work at 4120 Example Heron Dr' });
      s.byHand = id;
      cast.onRetire(async (db, failed) => {
        await removeBillingRows(db, [s.customer.id, s.manager.customer.id], failed);
        await db('customers').where({ id: s.customer.id }).update({ payer_id: null });
        await db('payers').where({ id: s.payer.id }).del();
      });
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, title: 'Mosquito treatment', line_items: [{ description: 'Mosquito treatment', quantity: 1, unit_price: 95 }] }),
    card: [/billed to Example Property Group: \$95\.00/, /billed twice: TST-\w+ \(\$95\.00, unpaid, made [\d-]+\) is on a customer record that matches the payer and seems to name this address/],
    // The manager opens that older bill while the card waits: not a change to what the card said.
    meanwhile: (h, s) => h.db('invoices').where({ id: s.byHand }).update({ status: 'viewed', viewed_at: new Date() }),
    read: async (h, s) => (await h.db('invoices').where({ customer_id: s.customer.id })).map((r) => ({ status: r.status, total: Number(r.total), to: r.payer_id === s.payer.id, statement: r.payer_statement_id, due: ymd(r.due_date) })),
    expect: () => [{ status: 'draft', total: 95, to: true, statement: null, due: plusDaysET(0) }],
  }),
  edit_invoice: onInvoice('change the title to Quarterly pest visit', {
    gates: EDITS, input: (s) => ({ invoice_id: s.invoice.id, title: 'Quarterly pest visit' }),
    read: theInvoice('title'), expect: () => ({ title: 'Quarterly pest visit' }),
  }),
  change_invoice_amounts: onInvoice('make the pest line $130', {
    gates: ['GATE_IB_INVOICE_AMOUNTS'], input: (s) => ({ invoice_id: s.invoice.id, change_lines: [{ line: 1, amount: 130 }] }),
    read: async (h, s) => { const r = await h.db('invoices').where({ id: s.invoice.id }).first('total', 'status'); return { total: Number(r.total), status: r.status }; },
    expect: () => ({ total: 130, status: 'sent' }),
  }),
  archive_invoice: onInvoice('archive the voided one', {
    gates: EDITS, seed: (cast) => billed(cast, { status: 'void' }), read: theInvoice('archived_at'), expect: () => ({ archived_at: true }),
  }),
  unarchive_invoice: onInvoice('bring it back from the archive', {
    gates: EDITS, seed: (cast) => billed(cast, { status: 'void', archived_at: new Date() }), read: theInvoice('archived_at'), expect: () => ({ archived_at: false }),
  }),
  unvoid_invoice: onInvoice('undo the void', {
    gates: EDITS, seed: (cast) => billed(cast, { status: 'void' }), read: theInvoice('status'), expect: () => ({ status: 'draft' }),
  }),
  void_invoice: onInvoice('void it', {
    gates: ['GATE_IB_VOID_INVOICE'], read: theInvoice('status'), expect: () => ({ status: 'void' }),
  }),
  record_payment: onInvoice('they paid $117 cash', {
    gates: ['GATE_IB_RECORD_PAYMENT'], input: (s) => ({ invoice_id: s.invoice.id, amount: 117, method: 'cash' }),
    read: theInvoice('status', 'payment_method'), expect: () => ({ status: 'paid', payment_method: 'cash' }),
  }),
  send_invoice: onInvoice('text it to them', {
    gates: ['GATE_IB_INVOICE_ACTIONS'], sends: 1, seed: (cast) => billed(cast, { status: 'draft', sent_at: null }), read: theInvoice('status', 'sms_sent_at'), expect: () => ({ status: 'sent', sms_sent_at: true }),
  }),
  correct_invoice_address: onInvoice('the address should be 27 Sample Court', {
    input: (s) => ({ invoice_id: s.invoice.id, address_line1: '27 Sample Court', city: 'Sarasota', state: 'FL', zip: '34236' }),
    read: async (h, s) => ({ street: ((await h.db('invoices').where({ id: s.invoice.id }).first('customer_address_snapshot')).customer_address_snapshot || {}).address_line1 || null }),
    expect: () => ({ street: '27 Sample Court' }),
  }),
  pause_invoice_reminders: onInvoice('pause the reminders', { gates: REMINDERS, seed: (cast) => withReminders(cast), read: reminders, expect: () => ({ status: 'paused' }) }),
  resume_invoice_reminders: onInvoice('start the reminders again', { gates: REMINDERS, seed: (cast) => withReminders(cast, { status: 'paused', paused_reason: 'manual' }), read: reminders, expect: () => ({ status: 'active' }) }),
  stop_invoice_reminders: onInvoice('stop the reminders', { gates: REMINDERS, seed: (cast) => withReminders(cast), read: reminders, expect: () => ({ status: 'stopped' }) }),
  schedule_invoice_send: onInvoice('send it tomorrow at 10 AM', {
    gates: REMINDERS, seed: (cast) => billed(cast, { status: 'draft', sent_at: null }), input: (s) => ({ invoice_id: s.invoice.id, send_at_et: `${plusDaysET(1)}T10:00` }),
    read: theInvoice('status', 'scheduled_send_at'), expect: () => ({ status: 'scheduled', scheduled_send_at: true }),
  }),
  create_payment_plan: onInvoice('set up $39 a month', {
    gates: ['GATE_IB_PAYMENT_PLAN'], emails: 1, input: (s) => ({ invoice_id: s.invoice.id, payment_amount: 39, payment_frequency: 'monthly', next_payment_date: plusDaysET(7) }),
    read: thePlan, expect: () => ({ status: 'active' }),
  }),
  cancel_payment_plan: onInvoice('cancel the payment plan', {
    gates: ['GATE_IB_PAYMENT_PLAN'],
    seed: async (cast) => {
      const s = await billed(cast);
      await cast.db('payment_plans').insert({ invoice_id: s.invoice.id, customer_id: s.customer.id, status: 'active', total_balance: 117, payment_amount: 39, payment_frequency: 'monthly', plan_start_date: plusDaysET(0), next_payment_date: plusDaysET(7) });
      return s;
    },
    read: thePlan, expect: () => ({ status: 'cancelled' }),
  }),
  apply_account_credit: onInvoice('use their credit on it', {
    gates: ['GATE_IB_APPLY_CREDIT'],
    seed: async (cast) => { const s = await billed(cast); await cast.db('customers').where({ id: s.customer.id }).update({ account_credits: 200 }); return s; },
    read: async (h, s) => ({ ...(await theInvoice('status')(h, s)), credit: Number((await h.db('customers').where({ id: s.customer.id }).first('account_credits')).account_credits) }), expect: () => ({ status: 'prepaid', credit: 83 }),
  }),
  charge_saved_card: onInvoice('charge the card on file', {
    gates: ['GATE_IB_CHARGE_SAVED_CARD'], sends: 1, emails: 1, stripe: (s) => [`paymentIntents.create 11700 ${s.stripeCustomer} ${s.method.stripe_payment_method_id}`], seed: withCard, read: theInvoice('status'), expect: () => ({ status: 'paid' }),
  }),
  remove_saved_payment_method: onCustomer('remove the Visa ending 4242', {
    stripe: (s) => [`paymentMethods.detach ${s.method.stripe_payment_method_id}`], seed: withCard, input: (s) => ({ customer_id: s.customer.id, payment_method_id: s.method.id }),
    read: async (h, s) => ({ saved: (await h.db('payment_methods').where({ customer_id: s.customer.id })).length }), expect: () => ({ saved: 0 }),
  }),
  refund_payment: onCustomer('refund the $117 card payment', {
    gates: ['GATE_IB_REFUND_PAYMENT'], emails: 1, stripe: (s) => [`refunds.create 11700 ${s.payment.stripe_payment_intent_id}`],
    seed: async (cast, h) => {
      const s = await withCard(cast, h);
      s.payment = { id: uuid(), customer_id: s.customer.id, payment_date: plusDaysET(-3), amount: 117, status: 'paid', processor: 'stripe', payment_method_type: 'card', stripe_payment_intent_id: `pi_test${s.customer.id.slice(0, 8)}`, stripe_charge_id: `ch_test${s.customer.id.slice(0, 8)}` };
      await cast.db('payments').insert(s.payment);
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id, payment_id: s.payment.id, full_refund: true }),
    read: async (h, s) => { const p = await h.db('payments').where({ id: s.payment.id }).first('status', 'refund_amount'); return { status: p.status, refunded: Number(p.refund_amount || 0) }; },
    expect: () => ({ status: 'refunded', refunded: 117 }),
  }),
  resend_receipt: onInvoice('send the receipt again by email', {
    emails: 1, seed: (cast) => billed(cast, { status: 'paid', paid_at: new Date(), amount_paid: 117, receipt_sent_at: LONG_AGO }), input: (s) => ({ invoice_id: s.invoice.id, via: 'email' }),
    read: async (h, s) => ({ sentAgain: (await h.db('invoices').where({ id: s.invoice.id }).first('receipt_sent_at')).receipt_sent_at > LONG_AGO }), expect: () => ({ sentAgain: true }),
  }),
  send_invoice_reminder_now: onInvoice('send the reminder now', {
    gates: REMINDERS, sends: 1, emails: 1,
    seed: (cast) => withReminders(cast),
    read: (h, s) => h.db('invoice_followup_sequences').where({ invoice_id: s.invoice.id }).first('step_index'), expect: () => ({ step_index: 1 }),
  }),
};
