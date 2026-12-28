'use strict';

const { person, onCustomer, phone, plusDaysET } = require('./common');
const { uuid } = require('../ib-workflow-fixtures');

const stockItem = async (cast) => {
  const s = { product: { id: uuid(), name: `Fixture Product ${uuid().slice(0, 8)}`, active: true }, vendor: { id: uuid(), name: `Fixture Vendor ${uuid().slice(0, 8)}`, active: true } };
  await cast.db('products_catalog').insert(s.product);
  await cast.db('vendors').insert(s.vendor);
  cast.onRetire(async (db) => {
    for (const table of ['price_approvals', 'vendor_pricing', 'price_history']) if (await db.schema.hasTable(table)) await db(table).where({ product_id: s.product.id }).del();
    await db('products_catalog').where({ id: s.product.id }).update({ active: false });
    await db('vendors').where({ id: s.vendor.id }).update({ active: false });
  });
  return s;
};
// One product a technician may order; with `count`, already in this technician's own cart.
const cartGates = ['GATE_TECH_CART_ORDERS'];
const cartProduct = (count) => async (cast, h) => {
  const s = { id: uuid(), name: `Fixture Product ${uuid().slice(0, 8)}` };
  await cast.db('products_catalog').insert({ id: s.id, name: s.name, active: true, tech_selectable: true, category: 'Fixture', inventory_unit: 'fl_oz', container_size: '10 fl oz', inventory_on_hand: 1 });
  if (count) await cast.db('product_restock_requests').insert({ id: uuid(), product_id: s.id, status: 'open', source: 'tech_cart', requested_quantity: 10 * count, unit: 'fl_oz', created_by: h.actors.tech.id, created_by_name: 'Fixture Tech' });
  cast.onRetire(async (db) => {
    await db('product_restock_requests').where({ product_id: s.id }).del();
    await db('products_catalog').where({ id: s.id }).del();
  });
  return s;
};
const cartRow = async (h, s) => (await h.db('product_restock_requests').where({ product_id: s.id }).select('status', 'source', 'requested_quantity', 'created_by', 'metadata'))
  .map((r) => ({ status: r.status, source: r.source, amount: Number(r.requested_quantity), mine: r.created_by === h.actors.tech.id, sent: r.metadata?.cart?.state || null }));
const approvals = async (h, s) => (await h.db('price_approvals').where({ product_id: s.product.id }).select('status', 'new_price')).map((r) => ({ status: r.status, price: Number(r.new_price) }));

module.exports = {
  // New customer as the technician's screen saves it: their details alone, and the customer is not contacted.
  add_customer: {
    actor: 'tech', context: 'tech',
    seed: async (cast) => {
      const s = { phone: phone(Math.floor(Math.random() * 9000) + 1000) };
      cast.onRetire((db) => db('customers').where({ phone: s.phone }).update({ deleted_at: new Date(), active: false }));
      return s;
    },
    ask: (s) => `Add a new customer, Newperson Techadded, ${s.phone}, 12 Test Way, Bradenton 34205`,
    input: (s) => ({ first_name: 'Newperson', last_name: 'Techadded', phone: s.phone, address: '12 Test Way', city: 'Bradenton', zip: '34205' }),
    read: (h, s) => h.db('customers').where({ phone: s.phone }).whereNull('deleted_at').select('first_name', 'address_line1', 'zip', 'pipeline_stage', 'assigned_to', 'waveguard_tier'),
    expect: () => [{ first_name: 'Newperson', address_line1: '12 Test Way', zip: '34205', pipeline_stage: 'new_lead', waveguard_tier: null }],
  },
  // Book on a stop as the technician's screen does it: one visit, theirs, at the app's price, and no confirmation text.
  book_visit: {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_BOOK_VISIT'],
    seed: async (cast, h) => {
      const s = await person(cast, 'Bookstop', { latitude: 27.3364, longitude: -82.5307 });
      s.stop = uuid();
      await cast.db('technicians').where({ id: h.actors.tech.id }).update({ field_dispatchable: true });
      await cast.oneTimePestService(149);
      const { etDateString } = require('../../../utils/datetime-et');
      await cast.db('scheduled_services').insert({ id: s.stop, customer_id: s.customer.id, technician_id: h.actors.tech.id, scheduled_date: etDateString(), service_type: 'General Pest Control', status: 'confirmed' });
      s.day = plusDaysET(9);
      return s;
    },
    ask: (s) => `Book ${s.customer.first_name} a one-time pest visit on ${s.day} at 10`,
    input: (s) => ({ service_id: s.stop, service: 'One-Time Pest Control Service', date: s.day, start: '10:00' }),
    read: async (h, s) => (await h.db('scheduled_services').where({ customer_id: s.customer.id }).whereNot({ id: s.stop }))
      .map((v) => ({ start: String(v.window_start).slice(0, 5), price: Number(v.estimated_price), tech: v.technician_id === h.actors.tech.id, repeats: v.is_recurring })),
    expect: () => [{ start: '10:00', price: 149, tech: true, repeats: false }],
  },
  // Added a moment ago, no stop yet: found by name among the customers this technician added, not the office's of the same name.
  'book_visit (a customer they just added)': {
    actor: 'tech', context: 'tech', gates: ['GATE_TECH_BOOK_VISIT'],
    seed: async (cast, h) => {
      const s = await person(cast, 'Justadded', { assigned_to: h.actors.tech.id });
      await person(cast, 'Justadded');
      await cast.db('technicians').where({ id: h.actors.tech.id }).update({ field_dispatchable: true });
      await cast.oneTimePestService(149);
      s.day = plusDaysET(9);
      return s;
    },
    ask: (s) => `Book ${s.customer.first_name} a one-time pest visit on ${s.day} at 11`,
    input: (s) => ({ customer_name: s.customer.first_name, service: 'One-Time Pest Control Service', date: s.day, start: '11:00' }),
    read: async (h, s) => (await h.db('scheduled_services').where({ customer_id: s.customer.id })).map((v) => ({ start: String(v.window_start).slice(0, 5), price: Number(v.estimated_price) })),
    expect: () => [{ start: '11:00', price: 149 }],
  },
  // A technician's own button: the message lands in their thread with the office, about their own stop.
  message_office: {
    actor: 'tech', gates: ['GATE_OFFICE_CHAT'],
    seed: async (cast, h) => {
      const s = await person(cast, 'Officemessage');
      const id = uuid();
      const { etDateString } = require('../../../utils/datetime-et');
      await cast.db('scheduled_services').insert({ id, customer_id: s.customer.id, technician_id: h.actors.tech.id, scheduled_date: etDateString(), service_type: 'General Pest Control', status: 'confirmed' });
      cast.onRetire(async (db) => {
        await db('staff_chat_messages').where({ technician_id: h.actors.tech.id }).del();
        await db('scheduled_services').where({ id }).del();
      });
      return { ...s, visit: id };
    },
    ask: () => 'Tell the office the sprayer is leaking', input: (s) => ({ message: 'The sprayer is leaking', service_id: s.visit }),
    read: async (h) => h.db('staff_chat_messages').where({ technician_id: h.actors.tech.id }).select('sender', 'body', 'scheduled_service_id'),
    expect: (s) => [{ sender: 'technician', body: 'The sprayer is leaking', scheduled_service_id: s.visit }],
  },
  // Their own cart on Schedule: in it, more of it, and sent. With no price on file the office is asked, and nothing is bought.
  change_my_cart: {
    actor: 'tech', context: 'tech', gates: cartGates, seed: cartProduct(0),
    ask: (s) => `Put two of ${s.name} in my cart`, input: (s) => ({ product: s.name, count: 2 }),
    read: cartRow, expect: () => [{ status: 'open', source: 'tech_cart', amount: 20, mine: true, sent: null }],
  },
  'change_my_cart (already in it)': {
    actor: 'tech', context: 'tech', gates: cartGates, seed: cartProduct(1),
    ask: (s) => `Make it three of ${s.name}`, input: (s) => ({ product: s.name, count: 3 }),
    read: cartRow, expect: () => [{ status: 'open', source: 'tech_cart', amount: 30, mine: true, sent: null }],
  },
  order_my_cart: {
    actor: 'tech', context: 'tech', gates: cartGates, seed: cartProduct(1),
    ask: () => 'Order my cart', input: () => ({}),
    read: cartRow, expect: () => [{ status: 'open', source: 'tech_cart', amount: 10, mine: true, sent: 'asked' }],
  },
  approve_price: {
    context: 'procurement', page: () => ({ route: '/admin/inventory' }),
    seed: async (cast) => {
      const s = await stockItem(cast);
      s.approval = { id: uuid(), product_id: s.product.id, vendor_id: s.vendor.id, old_price: 50, new_price: 45, new_quantity: '32 oz', status: 'pending' };
      await cast.db('price_approvals').insert(s.approval);
      return s;
    },
    ask: (s) => `Approve the new price for ${s.product.name}`, input: (s) => ({ approval_id: s.approval.id, action: 'approve' }),
    read: approvals, expect: () => [{ status: 'approved', price: 45 }],
  },
  run_price_lookup: {
    context: 'procurement', page: () => ({ route: '/admin/inventory' }), seed: stockItem,
    model: (s) => ({ content: [{ type: 'text', text: JSON.stringify({ product: s.product.name, results: [{ vendor: s.vendor.name, price: 41.5, quantity: '32 oz', url: 'https://vendor.example.invalid/p' }], cheapest: s.vendor.name, summary: 'Found one price.' }) }], stop_reason: 'end_turn', usage: {} }),
    ask: (s) => `Check prices for ${s.product.name}`, input: (s) => ({ product_name: s.product.name, vendor_names: [s.vendor.name] }),
    read: approvals, expect: () => [{ status: 'pending', price: 41.5 }],
  },
  enter_expense: {
    context: 'tax', page: () => ({ route: '/admin/tax' }), gates: ['GATE_IB_ENTER_EXPENSE'],
    seed: async (cast) => {
      const s = { vendor: `Fixture Vendor ${uuid().slice(0, 8)}` };
      cast.onRetire((db) => db('expenses').where({ vendor_name: s.vendor }).del());
      return s;
    },
    ask: (s) => `Log $1,234.56 at ${s.vendor} on March 31, 2025 for sprayer parts, under Tools & Equipment`,
    input: (s) => ({ description: 'Sprayer parts', amount: 1234.56, expense_date: '2025-03-31', vendor: s.vendor, category: 'Tools & Equipment' }),
    read: async (h, s) => (await h.db('expenses').where({ vendor_name: s.vendor }).select('description', 'amount', 'tax_deductible_amount', 'tax_year', 'quarter', 'payment_method'))
      .map((r) => ({ ...r, amount: Number(r.amount), tax_deductible_amount: Number(r.tax_deductible_amount) })),
    expect: () => [{ description: 'Sprayer parts', amount: 1234.56, tax_deductible_amount: 1234.56, tax_year: '2025', quarter: 'Q1', payment_method: 'card' }],
  },
  run_tax_advisor: {
    context: 'tax', page: () => ({ route: '/admin/tax' }),
    // No Stripe sync has run here, so the report is saved and says its revenue is not final.
    outcome: 'partially_completed',
    seed: async (cast) => { const s = { since: new Date() }; cast.onRetire((db) => db('tax_advisor_reports').where('created_at', '>=', s.since).del()); return s; },
    ask: () => 'Run the tax advisor', input: () => ({}),
    read: async (h, s) => ({ reports: (await h.db('tax_advisor_reports').where('created_at', '>=', s.since)).length }), expect: () => ({ reports: 1 }),
  },
  submit_review_reply: {
    context: 'reviews', page: () => ({ route: '/admin/reviews' }),
    // Google Business Profile is not connected here, so the button saves the reply and says it is not on Google yet.
    outcome: 'partially_completed',
    seed: async (cast) => {
      const s = {};
      s.review = { id: uuid(), google_review_id: `fixture-${uuid()}`, location_id: 'bradenton', reviewer_name: 'Kit Example', star_rating: 5, review_text: 'Great visit, very friendly.', review_created_at: new Date() };
      await cast.db('google_reviews').insert(s.review);
      cast.onRetire((db) => db('google_reviews').where({ id: s.review.id }).del());
      const { buildReplyGrounding } = require('../../../services/review-reply/grounding');
      const review = await cast.db('google_reviews').where({ id: s.review.id }).first();
      const grounding = await buildReplyGrounding(review);
      s.reply = `Hi Kit, thank you for the kind words, Kit. We are glad the visit went well.\n\n${require('../../../services/review-reply/drafter').signOffFor(grounding.locationName)}`;
      s.token = require('../../../services/review-reply/runner').groundingToken(review, grounding, s.reply);
      return s;
    },
    ask: (s) => `Post the drafted reply to review ${s.review.id}`, input: (s) => ({ review_id: s.review.id, reply_text: s.reply, grounding_token: s.token }),
    read: (h, s) => h.db('google_reviews').where({ id: s.review.id }).first('review_reply'), expect: (s) => ({ review_reply: s.reply }),
  },
  trigger_review_request: onCustomer('ask them for a review', {
    sends: 1, seed: async (cast) => {
      const s = await person(cast, 'Review', { pipeline_stage: 'active_customer' });
      cast.onRetire((db) => db('review_requests').where({ customer_id: s.customer.id }).del());
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id }),
    read: async (h, s) => ({ requests: (await h.db('review_requests').where({ customer_id: s.customer.id })).length }), expect: () => ({ requests: 1 }),
  }),
  create_customer_link: onCustomer('make their referral link', {
    seed: (cast) => person(cast, 'Link', { pipeline_stage: 'active_customer' }), input: (s) => ({ customer_id: s.customer.id, kind: 'referral' }),
    read: async (h, s) => ({ promoter: (await h.db('referral_promoters').where({ customer_id: s.customer.id })).length }), expect: () => ({ promoter: 1 }),
  }),
  send_autopay_setup_link: onCustomer('text them the Auto Pay setup link', {
    sends: 1,
    seed: async (cast) => {
      const { gates } = require('../../../config/feature-gates');
      const real = { autopaySetupLink: gates.autopaySetupLink, autopayCustomerSms: gates.autopayCustomerSms };
      Object.assign(gates, { autopaySetupLink: true, autopayCustomerSms: true });
      cast.onRetire(() => Object.assign(gates, real));
      // This text's wording ships switched off.
      await cast.db('sms_templates').where({ template_key: 'autopay_setup_link' }).update({ is_active: true });
      cast.onRetire((db) => db('sms_templates').where({ template_key: 'autopay_setup_link' }).update({ is_active: false }));
      const s = await person(cast, 'Autopay', { pipeline_stage: 'active_customer', billing_mode: 'per_application' });
      cast.onRetire((db) => db('appointment_card_requests').where({ customer_id: s.customer.id }).del());
      return s;
    },
    input: (s) => ({ customer_id: s.customer.id }),
    read: async (h, s) => ({ links: (await h.db('appointment_card_requests').where({ customer_id: s.customer.id })).length }), expect: () => ({ links: 1 }),
  }),
  propose_admin_edit: onCustomer('add a staff note to the next visit: use the side gate', {
    gates: ['GATE_IB_GENERAL_EDIT'],
    seed: async (cast) => { const s = await person(cast, 'Note'); s.visit = await cast.visit(s.customer.id); return s; },
    input: (s) => ({ method: 'PATCH', endpoint: '/admin/dispatch/:serviceId/note', params: { serviceId: s.visit.id }, body: { notes: 'Use the side gate' }, customer_id: s.customer.id }),
    read: (h, s) => h.db('scheduled_services').where({ id: s.visit.id }).first('notes'), expect: () => ({ notes: 'Use the side gate' }),
  }),
};
