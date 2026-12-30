// Owner 2026-12-30: a technician cancels, prices and takes payment for their own visit from the Intelligence Bar. What the cards
// refuse, on real PostgreSQL in a transaction that is rolled back. The saves themselves are in intelligence-bar-every-button-db.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  for (const name of ['raw', 'transaction']) db[name] = (...args) => db.connection[name](...args);
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { testPhone } = require('./helpers/test-phone');
const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { executeTechActionTool, cardLines } = require('../services/intelligence-bar/tech-action-tools');

const GATES = ['GATE_TECH_CANCEL_VISITS', 'GATE_TECH_PRICE_CHANGES', 'GATE_TECH_BILLING', 'GATE_TECH_CARD_ON_FILE'];

(SKIP ? describe.skip : describe)('a technician\'s own visit (PostgreSQL)', () => {
  const TECH = randomUUID();
  const OTHER = randomUUID();
  const realFetch = global.fetch;
  const held = GATES.map((name) => [name, process.env[name]]);
  let knex; let trx; let mine; let theirs; let bill; let app; let asked;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    for (const name of GATES) process.env[name] = 'true';
    trx = await knex.transaction();
    db.connection = trx;
    for (const id of [TECH, OTHER]) await trx('technicians').insert({ id, name: `Zz ${id.slice(0, 6)}`, email: `${id}@example.invalid`, role: 'technician', employment_status: 'active', active: true, can_manage_billing: true });
    const visitFor = async (technician_id) => {
      const [customer] = await trx('customers').insert({ first_name: 'Zed', last_name: 'Quibble', phone: testPhone(), address_line1: '1 First St', city: 'Bradenton', state: 'FL', zip: '34202' }).returning('*');
      return (await trx('scheduled_services').insert({ customer_id: customer.id, technician_id, scheduled_date: etDateString(), window_start: '10:00', service_type: 'Pest Control', status: 'confirmed', estimated_price: 149 }).returning('*'))[0];
    };
    mine = await visitFor(TECH); theirs = await visitFor(OTHER);
    const billOf = async (visit) => (await trx('invoices').insert({ customer_id: visit.customer_id, scheduled_service_id: visit.id, invoice_number: `TST-${visit.id.slice(0, 8)}`, token: visit.id.replace(/-/g, ''), status: 'sent', subtotal: 149, total: 149,
      line_items: JSON.stringify([{ client_id: `scheduled_${visit.id}_primary`, description: 'Pest Control', quantity: 1, unit_price: 149, amount: 149 }]) }).returning('*'))[0];
    bill = await billOf(mine); await billOf(theirs);
    app = {}; asked = [];
    global.fetch = jest.fn(async (url, { method, body }) => {
      const path = url.replace(/^.*\/api\/admin/, '');
      if (method !== 'GET') asked.push([path, JSON.parse(body)]);
      const [status, answer] = Object.entries(app).find(([end]) => path.endsWith(end))?.[1] || [200, {}];
      return { ok: status < 300, status, json: async () => answer };
    });
  });
  afterEach(async () => { global.fetch = realFetch; await trx?.rollback(); });
  afterAll(async () => { for (const [name, value] of held) if (value === undefined) delete process.env[name]; else process.env[name] = value; await knex?.destroy(); });
  const run = (tool, input) => executeTechActionTool(tool, input, { techId: TECH, techRole: 'technician' }, { staffAuthorization: 'Bearer synthetic-token' });
  const words = (card) => cardLines(card).map(({ text }) => text).join('\n');

  test('another technician\'s visit or bill is refused by every one of them, and nothing is asked of the app', async () => {
    expect(await run('cancel_my_visit', { service_id: theirs.id, action: 'cancel' })).toMatchObject({ code: 'not_your_visit' });
    expect(await run('change_visit_price', { service_id: theirs.id, price: 1, reason: 'small yard' })).toMatchObject({ code: 'not_your_visit' });
    expect(await run('take_visit_payment', { service_id: theirs.id, how: 'cash' })).toMatchObject({ code: 'no_bill' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a late-cancel fee is asked about first, then said on the card and sent as chosen', async () => {
    app['/card-hold'] = [200, { feeApplies: true, feeAmount: 49, rule: { willCharge: true, code: 'late' } }];
    const ask = { service_id: mine.id, action: 'cancel' };
    expect(await run('cancel_my_visit', ask)).toMatchObject({ code: 'fee_choice_needed', error: expect.stringContaining('$49.00') });
    expect(words(await run('cancel_my_visit', { ...ask, waive_fee: true }))).toContain('The late-cancel fee is waived');
    const card = await run('cancel_my_visit', { ...ask, waive_fee: false });
    expect(words(card)).toContain('$49.00 late-cancel fee is charged to the saved card');
    expect(asked).toEqual([]);
    await run('cancel_my_visit', { ...ask, waive_fee: false, confirmed: true, _verified_visit: card._version });
    expect(asked).toEqual([[`/dispatch/${mine.id}/status`, expect.objectContaining({ status: 'cancelled', scope: 'this_only', notifyCustomer: true, waiveCardHoldFee: false })]]);
  });

  test('a fee that could not be checked is asked about too, never taken as none', async () => {
    app['/card-hold'] = [200, { feeApplies: false, rule: { willCharge: null, code: 'unresolved', text: 'Not known' } }];
    expect(await run('cancel_my_visit', { service_id: mine.id, action: 'cancel' })).toMatchObject({ code: 'fee_choice_needed' });
    app['/card-hold'] = [503, null];
    expect(await run('cancel_my_visit', { service_id: mine.id, action: 'cancel' })).toHaveProperty('error');
  });

  test('a late-cancel fee that starts after the card was shown is never charged: a new card is needed', async () => {
    const card = await run('cancel_my_visit', { service_id: mine.id, action: 'cancel' });
    const tap = { service_id: mine.id, action: 'cancel', confirmed: true, _verified_visit: card._version };
    app['/card-hold'] = [200, { feeApplies: true, feeAmount: 49, rule: { willCharge: true, code: 'late' } }];
    expect(await run('cancel_my_visit', tap)).toMatchObject({ code: 'preview_changed' });
    app['/card-hold'] = [503, null];
    expect(await run('cancel_my_visit', tap)).toHaveProperty('error');
    expect(asked).toEqual([]);
  });

  test('the card names the linked visit and the bill a cancel takes along; one added after it needs a new card', async () => {
    const linked = (over = {}) => trx('scheduled_services').insert({ customer_id: mine.customer_id, technician_id: TECH, parent_service_id: mine.id, source_action: 'ai_call_pipeline_followup',
      scheduled_date: '2027-03-04', window_start: '10:00', service_type: 'Second Treatment', status: 'pending', customer_confirmed: false, ...over });
    await linked();
    const ask = { service_id: mine.id, action: 'cancel' };
    const card = await run('cancel_my_visit', ask);
    expect(words(card)).toContain('Also cancels the linked visit on 2027-03-04: Second Treatment');
    expect(words(card)).toContain(`Voids the unpaid bill ${bill.invoice_number}`);
    const [linkedBill] = await trx('invoices').insert({ customer_id: mine.customer_id, scheduled_service_id: (await trx('scheduled_services').where({ parent_service_id: mine.id }).first('id')).id,
      invoice_number: `TSL-${mine.id.slice(0, 8)}`, token: randomUUID().replace(/-/g, ''), status: 'sent', subtotal: 60, total: 60 }).returning('*');
    expect(await run('cancel_my_visit', { ...ask, confirmed: true, _verified_visit: card._version })).toMatchObject({ code: 'preview_changed' });
    expect(words(await run('cancel_my_visit', ask))).toContain(`Voids the unpaid bill ${linkedBill.invoice_number}`);
    app['/card-hold?skip=1'] = [200, { skip: { eligible: true } }];
    const voids = `Voids the unpaid bill ${bill.invoice_number}`;
    expect((await run('cancel_my_visit', { ...ask, action: 'skip' })).also).toEqual([voids]); // a skip leaves a call's follow-up
    await linked({ source_action: 'package_followup_auto', service_type: 'Package Visit 2' });
    expect((await run('cancel_my_visit', { ...ask, action: 'skip' })).also).toEqual(['Also cancels the linked visit on 2027-03-04: Package Visit 2', voids]);
    expect(await run('cancel_my_visit', { ...ask, confirmed: true, _verified_visit: card._version })).toMatchObject({ code: 'preview_changed' });
    expect(asked).toEqual([]);
  });

  test('canceling a plan visit says a make-up visit may be added; a skip and a one-time visit do not', async () => {
    const MAKE_UP = 'The plan may add a make-up visit at the end';
    const ask = { service_id: mine.id, action: 'cancel' };
    process.env.GATE_CANCEL_RESEEDS_RECURRING = 'true';
    try {
      expect(words(await run('cancel_my_visit', ask))).not.toContain(MAKE_UP);
      await trx('scheduled_services').where({ id: mine.id }).update({ is_recurring: true });
      const card = await run('cancel_my_visit', ask);
      expect(words(card)).toContain(MAKE_UP);
      await trx('scheduled_services').where({ id: mine.id }).update({ is_callback: true }); // a free callback is not a plan visit
      expect(words(await run('cancel_my_visit', ask))).not.toContain(MAKE_UP);
      await trx('scheduled_services').where({ id: mine.id }).update({ is_callback: false, is_recurring: null, recurring_parent_id: theirs.id }); // an old plan visit
      expect(words(await run('cancel_my_visit', ask))).toContain(MAKE_UP);
      app['/card-hold?skip=1'] = [200, { skip: { eligible: true } }];
      expect(words(await run('cancel_my_visit', { ...ask, action: 'skip' }))).not.toContain(MAKE_UP);
      process.env.GATE_CANCEL_RESEEDS_RECURRING = 'false';
      expect(await run('cancel_my_visit', { ...ask, confirmed: true, _verified_visit: card._version })).toMatchObject({ code: 'preview_changed' });
    } finally { delete process.env.GATE_CANCEL_RESEEDS_RECURRING; }
  });

  test('a visit that changed since the card is not canceled, and a text that did not go out is said', async () => {
    const card = await run('cancel_my_visit', { service_id: mine.id, action: 'cancel' });
    const tap = { service_id: mine.id, action: 'cancel', confirmed: true, _verified_visit: card._version };
    app['/status'] = [200, { success: true, notificationSent: false }];
    expect(await run('cancel_my_visit', tap)).toMatchObject({ success: true, warning: expect.stringContaining('did not go out') });
    app['/status'] = [200, { success: true, notificationSent: false, notificationUncertain: true }];
    expect(await run('cancel_my_visit', tap)).toMatchObject({ success: true, warning: expect.stringContaining('may have gone out') });
    asked = [];
    for (const moved of [{ window_start: '15:00' }, { window_start: '10:00', status: 'on_site' }]) { // later the same day; then already there
      await trx('scheduled_services').where({ id: mine.id }).update(moved);
      expect(await run('cancel_my_visit', tap)).toMatchObject({ code: 'preview_changed' });
    }
    expect(asked).toEqual([]);
  });

  test('a price change sends the price the card was shown against, with the reason', async () => {
    const input = { service_id: mine.id, price: 120, reason: 'Small yard' };
    expect(await run('change_visit_price', { ...input, price: 149 })).toMatchObject({ code: 'no_change' });
    expect(await run('change_visit_price', { ...input, reason: ' ' })).toMatchObject({ code: 'reason_needed' });
    const card = await run('change_visit_price', input);
    expect(words(card)).toContain('Price: $149.00 to $120.00');
    await run('change_visit_price', { ...input, confirmed: true, _verified_price: card._version });
    expect(asked).toEqual([[`/schedule/${mine.id}/price`, { price: 120, was: 149, reason: 'Small yard' }]]);
  });

  test('cash needs the technician\'s own billing switch; the tap records the amount the card showed', async () => {
    const card = await run('take_visit_payment', { invoice_id: bill.id, how: 'cash' });
    expect(words(card)).toContain('Records $149.00 from Zed Quibble');
    await run('take_visit_payment', { invoice_id: bill.id, how: 'cash', confirmed: true, _verified_payment: card._version });
    expect(asked).toEqual([[`/invoices/${bill.id}/record-payment`, expect.objectContaining({ method: 'cash', checkoutTender: true, totalSeen: 149 })]]);
    await trx('technicians').where({ id: TECH }).update({ can_manage_billing: false });
    expect(await run('take_visit_payment', { invoice_id: bill.id, how: 'cash' })).toMatchObject({ code: 'not_allowed' });
  });

  test('a receipt is promised only when no other money is on the bill, and one that did not go out is said', async () => {
    const input = { invoice_id: bill.id, how: 'cash' };
    const receipt = async () => (await run('take_visit_payment', input)).notifies_customer;
    process.env.GATE_CHECKOUT_TENDER_RECEIPT = 'true';
    try {
      const card = await run('take_visit_payment', input);
      expect(words(card)).toContain('The customer gets a receipt');
      app['/record-payment'] = [200, { ok: true, receipt: { queued: true } }];
      expect(await run('take_visit_payment', { ...input, confirmed: true, _verified_payment: card._version })).not.toHaveProperty('warning');
      app['/record-payment'] = [200, { ok: true, receipt: { manual: true } }];
      expect(await run('take_visit_payment', { ...input, confirmed: true, _verified_payment: card._version })).toMatchObject({ success: true, warning: expect.stringContaining('No receipt went out') });
      await trx('invoices').where({ id: bill.id }).update({ credit_applied: 20 });
      expect(await receipt()).toBe(false);
      await trx('invoices').where({ id: bill.id }).update({ credit_applied: 0 });
      expect(await receipt()).toBe(true);
      await trx('payments').insert({ customer_id: mine.customer_id, payment_date: '2027-01-02', amount: 20, status: 'refunded', metadata: JSON.stringify({ invoice_id: bill.id }) });
      expect(await receipt()).toBe(false);
    } finally { delete process.env.GATE_CHECKOUT_TENDER_RECEIPT; }
  });

  test('cash for a past visit says it also finishes that visit; if that changes, a new card; a year paid ahead goes to the office', async () => {
    const input = { invoice_id: bill.id, how: 'cash' };
    const FINISHES = 'Also finishes the visit on';
    const { gates } = require('../config/feature-gates');
    gates.invoiceIssuedClosesVisit = true;
    try {
      await trx('scheduled_services').where({ id: mine.id }).update({ status: 'on_site', scheduled_date: trx.raw('scheduled_date - 1') });
      const card = await run('take_visit_payment', input);
      expect(words(card)).toContain(FINISHES);
      await trx('scheduled_services').where({ id: mine.id }).update({ status: 'cancelled' });
      expect(await run('take_visit_payment', { ...input, confirmed: true, _verified_payment: card._version })).toMatchObject({ code: 'preview_changed' });
      await trx('scheduled_services').where({ id: mine.id }).update({ status: 'completed' });
      expect(words(await run('take_visit_payment', input))).not.toContain(FINISHES);
      expect(asked).toEqual([]);
    } finally { gates.invoiceIssuedClosesVisit = false; }
    const [term] = await trx('annual_prepay_terms').insert({ customer_id: mine.customer_id, term_start: '2027-01-01', term_end: '2027-12-31', prepay_amount: 149, prepay_invoice_id: bill.id }).returning('id');
    await trx('scheduled_services').where({ id: mine.id }).update({ annual_prepay_term_id: term.id });
    expect(await run('take_visit_payment', input)).toMatchObject({ code: 'year_ahead' });
  });

  test('a draft bill and an old one behind many newer ones can be paid; a payer\'s, a held and a processing one cannot', async () => {
    const cash = () => run('take_visit_payment', { invoice_id: bill.id, how: 'cash' });
    const change = (fields) => trx('invoices').where({ id: bill.id }).update(fields);
    await change({ status: 'draft', created_at: '2026-01-05T12:00:00Z' });
    await trx('invoices').insert(Array.from({ length: 11 }, (_, i) => ({ customer_id: mine.customer_id, invoice_number: `TSN-${i}-${mine.id.slice(0, 8)}`, token: randomUUID().replace(/-/g, ''), status: 'paid', subtotal: 5, total: 5 })));
    expect(await cash()).toMatchObject({ preview: true, total: 149 });
    await change({ status: 'processing' });
    expect(await cash()).toMatchObject({ code: 'nothing_owed' });
    await change({ status: 'sent', scheduled_send_error: 'chemical_addon_review:1' });
    expect(await cash()).toMatchObject({ code: 'nothing_owed' });
    const [payer] = await trx('payers').insert({ display_name: 'Zz Payer' }).returning('id');
    await change({ scheduled_send_error: null, payer_id: payer.id });
    expect(await cash()).toMatchObject({ code: 'nothing_owed' });
  });

  test('a saved card waits for the visit to be done; a cash card never turns into a charge', async () => {
    expect(await run('take_visit_payment', { service_id: mine.id, how: 'saved_card' })).toMatchObject({ code: 'card_not_allowed' });
    expect(await run('take_visit_payment', { how: 'saved_card', confirmed: true, _verified_payment: { invoiceId: bill.id, total: 149 } })).toMatchObject({ code: 'preview_changed' });
    expect(asked).toEqual([]);
  });

  test('a saved card gets a receipt; account credit that covers the whole bill does not', async () => {
    await trx('scheduled_services').where({ id: mine.id }).update({ status: 'completed' });
    await trx('service_records').insert({ customer_id: mine.customer_id, scheduled_service_id: mine.id, technician_id: TECH, service_date: mine.scheduled_date, service_type: 'Pest Control', status: 'completed' });
    app['/cards'] = [200, { cards: [{ id: randomUUID(), brand: 'visa', last_four: '4242' }] }];
    const card = (quote) => { app['/charge-card-quote'] = [200, { quote }]; return run('take_visit_payment', { invoice_id: bill.id, how: 'saved_card' }); };
    expect(words(await card({ total: 153.32, surcharge: 4.32, coveredByCredit: false }))).toContain('The customer gets a receipt');
    expect(words(await card({ total: 0, projectedCreditApplied: 149, coveredByCredit: true }))).toContain('No receipt is sent');
  });

  test.each(['orphan', 'ambiguous', 'in_progress'])('a charge the app calls %s is never said to have failed', async (flag) => {
    app['/charge-card'] = [409, { error: 'DO NOT charge again until an admin checks Stripe.', [flag]: true }];
    const tap = { how: 'saved_card', confirmed: true, _verified_payment: { invoiceId: bill.id, total: 149, paymentMethodId: randomUUID() } };
    expect(await run('take_visit_payment', tap)).toMatchObject({ outcome_unknown: true, error: expect.stringContaining('DO NOT charge again') });
  });
});
