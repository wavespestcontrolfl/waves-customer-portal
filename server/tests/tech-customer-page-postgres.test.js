// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician opens the office's customer page
// for the customers on their route and nobody else's, without what stays with the office (owner 2026-12-30).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  for (const part of ['fn', 'schema']) Object.defineProperty(db, part, { get: () => db.connection[part] });
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(120000);

const PHONE = '+19415550142';
const minutesAgo = (n) => new Date(Date.now() - n * 60000);

postgres("a technician's customer page against migrated PostgreSQL", () => {
  let database;
  let trx;
  let server;
  let base;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/c', require('../routes/admin-customers'));
    app.use('/b', require('../routes/admin-billing-health'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/c`;
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await technician();
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await database?.destroy();
  });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true }).returning('*'))[0];
  }
  async function client(tech, visit = {}) {
    const id = randomUUID();
    await trx('customers').insert({
      id, first_name: 'Route', last_name: 'Sample', phone: PHONE, email: 'route@example.invalid',
      address_line1: '12 Sample Way', city: 'Bradenton', state: 'FL', zip: '34205',
    });
    await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: id, technician_id: tech.id, scheduled_date: etDateString(new Date()), service_type: 'Quarterly Pest Control', status: 'confirmed', ...visit,
    });
    return id;
  }
  async function call(path, method = 'GET', body = undefined) {
    const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const asAdmin = async (work) => { const staff = mockStaff; mockStaff = { ...staff, role: 'admin' }; try { return await work(); } finally { mockStaff = staff; } };

  async function conversation(customerId, channel, contactPhone = PHONE) {
    const id = randomUUID();
    await trx('conversations').insert({ id, channel, customer_id: customerId, contact_phone: contactPhone });
    return (body, fields = {}) => trx('messages').insert({ id: randomUUID(), conversation_id: id, channel, direction: 'inbound', author_type: 'customer', body, ...fields });
  }
  const invoice = async (customerId, fields) => (await trx('invoices').insert({ id: randomUUID(), token: randomUUID(), customer_id: customerId, total: 100, status: 'sent', created_at: minutesAgo(5), ...fields }).returning('*'))[0];

  test("a colleague's customer answers not found, the technician's own opens, and the office opens both", async () => {
    const mine = await client(mockStaff);
    const theirs = await client(await technician());
    for (const path of ['timeline', 'properties', 'home-note']) {
      expect([path, (await call(`/${mine}/${path}`)).status]).toEqual([path, 200]);
      expect([path, (await call(`/${theirs}/${path}`)).status]).toEqual([path, 404]);
      expect([path, (await asAdmin(() => call(`/${theirs}/${path}`))).status]).toEqual([path, 200]);
    }
  });

  test("a colleague's customer takes no note and no photo", async () => {
    const theirs = await client(await technician());
    const body = { body: 'x', data: 'AAAA', expectedCustomerId: theirs };
    expect((await call(`/${theirs}/home-note`, 'PUT', body)).status).toBe(404);
    expect((await call(`/${theirs}/home-note/photos`, 'POST', body)).status).toBe(404);
    expect((await call(`/${theirs}/home-note/photos/${randomUUID()}`, 'DELETE')).status).toBe(404);
    expect(await trx('home_notes').where({ customer_id: theirs })).toEqual([]);
  });

  test('the home note opens in full, and for writing, only around the visit; other days its codes are blank', async () => {
    const today = await client(mockStaff);
    const save = (id, text) => call(`/${id}/home-note`, 'PUT', { body: text, expectedCustomerId: id });
    expect((await save(today, 'Dog in the yard. Gate code 4821')).status).toBe(200);
    expect((await call(`/${today}/home-note`)).body).toMatchObject({ editable: true, note: { body: 'Dog in the yard. Gate code 4821' } });

    const later = await client(mockStaff, { scheduled_date: etDateString(addETDays(new Date(), 5)) });
    await asAdmin(() => save(later, 'Dog in the yard. Gate code 4821'));
    const { body } = await call(`/${later}/home-note`);
    expect(body).toMatchObject({ editable: false, note: { body: 'Dog in the yard. Gate code (shown from the day before your visit)' } });
    expect(JSON.stringify(body)).not.toContain('4821');
    expect(body.photos).toBeUndefined();
    expect(await save(later, 'Overwritten')).toMatchObject({ status: 403, body: { code: 'home_note_read_only' } });
    expect((await trx('home_notes').where({ customer_id: later }).first()).body).toContain('4821');
  });

  test('another home on the account shows only with a visit there, by allow-list', async () => {
    const id = await client(mockStaff);
    const home = async (address_line1, fields = {}) => (await trx('customer_properties').insert({
      customer_id: id, address_line1, city: 'Bradenton', state: 'FL', zip: '34205', address_key: address_line1, ...fields,
    }).returning('*'))[0];
    await home('12 Sample Way', { is_primary: true, county_facts: { owner: 'SECRET owner' } });
    const [visited] = [await home('14 Sample Way'), await home('16 Elsewhere Rd')];
    const addresses = async () => (await call(`/${id}/properties`)).body.properties.map((row) => row.address_line1);
    expect(await addresses()).toEqual(['12 Sample Way']);
    await trx('scheduled_services').insert({ customer_id: id, technician_id: mockStaff.id, property_id: visited.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn', status: 'confirmed' });
    expect(await addresses()).toEqual(['12 Sample Way', '14 Sample Way']);
    // A visit made from an estimate may name its home only there.
    await home('18 Estimate Ct');
    const [estimate] = await trx('estimates').insert({ id: randomUUID(), token: randomUUID(), status: 'accepted', customer_id: id, address: '18 Estimate Ct, Bradenton, FL 34205' }).returning('*');
    await trx('scheduled_services').insert({ customer_id: id, technician_id: mockStaff.id, source_estimate_id: estimate.id, scheduled_date: etDateString(new Date()), service_type: 'Mosquito', status: 'confirmed' });
    expect(await addresses()).toEqual(['12 Sample Way', '14 Sample Way', '18 Estimate Ct']);
    expect(JSON.stringify((await call(`/${id}/properties`)).body)).not.toMatch(/SECRET|Elsewhere/);
    expect((await asAdmin(() => call(`/${id}/properties`))).body.properties).toHaveLength(4);
    expect((await call(`/${id}/properties`, 'POST', { address_line1: '1 New St' })).status).toBe(403);
  });

  test('the history shows the work, texts and bills, and none of what stays with the office', async () => {
    const id = await client(mockStaff);
    const text = await conversation(id, 'sms');
    const voice = await conversation(id, 'voice');
    await text('Ants are back in the kitchen');
    await text('My card is 4111 1111 1111 1111');
    await text('Statement for the landlord', { direction: 'outbound', message_type: 'payer_statement' });
    await voice('SECRET transcript', { ai_summary: 'SECRET summary', duration_seconds: 65 });
    await trx('call_log').insert({ id: randomUUID(), customer_id: id, call_summary: 'SECRET old call', disposition: 'SECRET outcome' });
    await trx('customer_interactions').insert([
      { customer_id: id, interaction_type: 'note', subject: 'SECRET note', body: 'SECRET' },
      { customer_id: id, interaction_type: 'email_outbound', subject: 'Prep guide', body: 'SECRET email words' },
    ]);
    await trx('activity_log').insert({ customer_id: id, action: 'SECRET action', description: 'SECRET' });
    await trx('estimates').insert({ id: randomUUID(), token: randomUUID(), status: 'declined', customer_id: id, declined_at: minutesAgo(3), sent_at: minutesAgo(60), created_at: minutesAgo(90) });
    await trx('estimates').insert({ id: randomUUID(), token: randomUUID(), status: 'sent', customer_id: id, sent_at: minutesAgo(60), created_at: minutesAgo(90) });
    const [payer] = await trx('payers').insert({ display_name: 'SECRET payer' }).returning('*');
    await invoice(id, { invoice_number: 'WPC-OWN', service_type: 'Pest' });
    await invoice(id, { invoice_number: 'SECRET-PAYER', payer_id: payer.id });
    await trx('payments').insert([
      { customer_id: id, amount: 100, payment_date: etDateString(new Date()), status: 'paid', description: 'Pest' },
      { customer_id: id, amount: 777, payment_date: etDateString(new Date()), status: 'paid', description: 'SECRET payer payment', payer_id: payer.id },
    ]);

    const { body } = await call(`/${id}/timeline`);
    const titles = body.timeline.map((row) => row.title);
    for (const title of ['SMS received', 'Phone call', 'Email: Prep guide', 'Estimate created', 'Estimate sent', 'Invoice WPC-OWN created', 'Payment · paid: $100.00', 'Scheduled: Quarterly Pest Control']) expect(titles).toContain(title);
    expect(titles.filter((title) => title === 'Phone call')).toHaveLength(2);
    expect(titles.filter((title) => title === 'Estimate sent')).toHaveLength(1);
    expect(titles.filter((title) => title === 'SMS received')).toHaveLength(1);
    // Random ids and times can hold any run of digits.
    const words = JSON.stringify(body.timeline).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\dT[\d:.]+Z/g, '');
    expect(words).not.toMatch(/SECRET|4111|landlord|declined|777/i);

    const office = await asAdmin(() => call(`/${id}/timeline`));
    expect(JSON.stringify(office.body)).toMatch(/SECRET summary/);
    expect(JSON.stringify(office.body)).toMatch(/Estimate declined/);
  });

  test('a search answers nothing about what is held back, not even that more is there', async () => {
    const id = await client(mockStaff);
    const text = await conversation(id, 'sms');
    const voice = await conversation(id, 'voice');
    for (let i = 0; i < 4; i += 1) await text(`Card 4111 1111 1111 1111 try ${i}`, { created_at: minutesAgo(10 + i) });
    await text('Old ants', { created_at: minutesAgo(900) });
    await voice('They were angry', { ai_summary: 'angry' });
    for (const search of ['4111', 'angry']) {
      expect((await call(`/${id}/timeline?limit=1&search=${search}`)).body).toMatchObject({ timeline: [], hasMore: false, nextCursor: null });
    }
    // Four held-back texts sit above it: the page reads past them to the one that may be shown.
    const { body } = await call(`/${id}/timeline?type=sms&limit=1`);
    expect(body).toMatchObject({ timeline: [{ description: 'Old ants' }], hasMore: false });
  });

  // A conversation linked to a customer often has no phone of its own: the sender is on the logged text, or the customer.
  test.each([['the conversation', PHONE], ['the logged text', null]])('a card number sent as several texts is held back, whole (sender on %s)', async (_where, contactPhone) => {
    const id = await client(mockStaff);
    if (!contactPhone) await trx('customers').where({ id }).update({ phone: '+19415550999' });
    const text = await conversation(id, 'sms', contactPhone);
    for (const [i, body] of ['4111 1111', '1111 1111', 'Thanks!'].entries()) {
      const sid = `SM${i}${randomUUID().replace(/-/g, '')}`.slice(0, 34);
      await text(body, { twilio_sid: sid, created_at: minutesAgo(10 - i) });
      await trx('sms_log').insert({ customer_id: id, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100', message_body: body, status: 'received', twilio_sid: sid, created_at: minutesAgo(10 - i) });
    }
    expect((await call(`/${id}/timeline?type=sms`)).body.timeline.map((row) => row.description)).toEqual(['Thanks!']);
  });

  test.each([[true, 'true', true], [false, 'true', false], [true, '', false]])('an estimate links to its screen only for who may open it (may create %s, gate "%s")', async (allowed, gate, linked) => {
    const before = process.env.GATE_WALKUP_TECH_ESTIMATE;
    process.env.GATE_WALKUP_TECH_ESTIMATE = gate;
    try {
      const id = await client(mockStaff);
      await trx('estimates').insert({ id: randomUUID(), token: randomUUID(), status: 'sent', customer_id: id, sent_at: minutesAgo(60), created_at: minutesAgo(90) });
      mockStaff = { ...mockStaff, can_create_estimates: allowed };
      const { body } = await call(`/${id}/timeline?search=estimate`);
      expect(body.timeline.map((row) => [row.title, Boolean(row.metadata.estimateId)])).toEqual([['Estimate sent', linked], ['Estimate created', linked]]);
    } finally {
      if (before === undefined) delete process.env.GATE_WALKUP_TECH_ESTIMATE; else process.env.GATE_WALKUP_TECH_ESTIMATE = before;
    }
  });

  test('a text whose sender cannot be told is held back', async () => {
    const id = await client(mockStaff);
    await trx('customers').where({ id }).update({ phone: '' });
    const text = await conversation(id, 'sms', null);
    await text('4111 1111');
    await text('On our way', { direction: 'outbound', author_type: 'admin' });
    expect((await call(`/${id}/timeline?type=sms`)).body.timeline.map((row) => row.description)).toEqual(['On our way']);
  });

  test('older pages carry on where the last one stopped, with held-back rows between', async () => {
    const id = await client(mockStaff);
    const text = await conversation(id, 'sms');
    for (let i = 0; i < 9; i += 1) await text(i % 2 ? `Card 4111 1111 1111 1111 ${i}` : `Shown ${i}`, { created_at: minutesAgo(10 + i) });
    const seen = [];
    let cursor = '';
    do {
      const { body } = await call(`/${id}/timeline?type=sms&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      seen.push(...body.timeline.map((row) => row.description));
      cursor = body.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['Shown 0', 'Shown 2', 'Shown 4', 'Shown 6', 'Shown 8']);
  });

  describe('what the Billing tab shows a technician', () => {
    const SECRET = /pm_SECRET|cus_SECRET|SECRET-|note SECRET|Bank SECRET|made-by|log SECRET/;
    async function billedClient(tech) {
      const id = await client(tech);
      const [payer] = await trx('payers').insert({ display_name: 'Sample Property Management', notes: 'note SECRET', stripe_customer_id: 'cus_SECRET' }).returning('*');
      await trx('customers').where({ id }).update({
        payer_id: payer.id, account_credits: 25, autopay_enabled: true, next_charge_date: '2027-01-15', autopay_pause_reason: 'log SECRET',
      });
      await trx('payment_methods').insert([
        { customer_id: id, method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: 4, exp_year: 2029, is_default: true, stripe_payment_method_id: 'pm_SECRET', stripe_customer_id: 'cus_SECRET' },
        { customer_id: id, method_type: 'us_bank_account', bank_name: 'Bank SECRET', bank_last_four: '6789' },
      ]);
      await trx('customer_credit_ledger').insert({ id: randomUUID(), customer_id: id, delta: 25, balance_after: 25, source: 'manual', note: 'note SECRET', created_by: 'made-by' });
      await trx('autopay_log').insert({ customer_id: id, event_type: 'charge_failed', details: JSON.stringify({ why: 'log SECRET' }) });
      const estimate = (service, status) => ({ id: randomUUID(), token: `SECRET-${randomUUID()}`, status, customer_id: id, service_interest: service, onetime_total: 180, notes: 'note SECRET', decline_reason: status === 'declined' ? 'note SECRET' : null });
      await trx('estimates').insert([estimate('Mosquito', 'sent'), estimate('Rodent', 'declined')]);
      return id;
    }
    const reads = (id) => [`/${id}`, `/${id}/credits`, `/../b/customers/${id}/autopay-state`];

    test('their own client: saved cards, who pays, credit, Auto Pay and estimates, by allow-list', async () => {
      const id = await billedClient(mockStaff);
      const [page, credit, autopay] = await Promise.all(reads(id).map((path) => call(path)));
      expect([page.status, credit.status, autopay.status]).toEqual([200, 200, 200]);
      expect(page.body.cards).toEqual([{ method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: '4', exp_year: '2029', is_default: true }]);
      expect(page.body.customer.payerName).toBe('Sample Property Management');
      expect(page.body.canOpenEstimates).toBe(false);
      expect(page.body.customer).not.toHaveProperty('payerId');
      expect(page.body.estimates.map((row) => [row.service_interest, row.status, Number(row.onetime_total)])).toEqual([['Mosquito', 'sent', 180]]);
      expect(credit.body).toEqual({ balance: 25, ledger: [{ id: expect.any(String), delta: '25.00', balance_after: '25.00', source: 'manual', created_at: expect.any(String) }] });
      expect(Object.keys(autopay.body).sort()).toEqual(['next_charge_date', 'paused_until', 'state']);
      expect(autopay.body.state).toBe('active');
      expect(JSON.stringify([page.body, credit.body, autopay.body])).not.toMatch(SECRET);
    });

    test('an archived client is refused on every read, though their visit is still on the route', async () => {
      const id = await billedClient(mockStaff);
      await trx('customers').where({ id }).update({ deleted_at: new Date() });
      expect(await Promise.all([...reads(id), `/${id}/timeline`, `/${id}/properties`, `/${id}/home-note`].map(async (path) => (await call(path)).status)))
        .toEqual([404, 404, 404, 404, 404, 404]);
    });

    test('a charge date shows only when that charge will run', async () => {
      const id = await billedClient(mockStaff);
      const read = async (fields) => { await trx('customers').where({ id }).update(fields); return (await call(reads(id)[2])).body; };
      await trx('payment_methods').where({ customer_id: id, method_type: 'card' }).update({ exp_year: 2099, autopay_enabled: true });
      const dues = { billing_mode: 'monthly_membership', monthly_rate: 50, next_charge_date: '2099-02-15' };
      expect(await read({ ...dues, autopay_paused_until: '2020-01-01' })).toEqual({ state: 'active', paused_until: null, next_charge_date: '2099-02-15' });
      expect(await read({ autopay_paused_until: '2099-02-01' })).toEqual({ state: 'paused', paused_until: '2099-02-01', next_charge_date: '2099-02-15' });
      expect(await read({ autopay_paused_until: '2099-02-15' })).toEqual({ state: 'paused', paused_until: '2099-02-15', next_charge_date: null });
      for (const stops of [{ billing_mode: 'per_application' }, { monthly_rate: null }, { service_paused_at: new Date() }, { next_charge_date: '2020-01-15' }]) {
        expect((await read({ ...dues, service_paused_at: null, autopay_paused_until: null, ...stops })).next_charge_date).toBeNull();
      }
      expect((await read({ ...dues, service_paused_at: null })).next_charge_date).toBe('2099-02-15');
      await trx('payment_methods').where({ customer_id: id }).del();
      expect((await read(dues)).next_charge_date).toBeNull();
    });

    test('a payer switched off by the office no longer pays, so is not named', async () => {
      const id = await billedClient(mockStaff);
      await trx('payers').update({ active: false }).whereIn('id', trx('customers').where({ id }).select('payer_id'));
      expect((await call(`/${id}`)).body.customer.payerName).toBeNull();
    });

    test('estimates the technician cannot open are not listed, here or in the history, and no one-time price is guessed', async () => {
      const id = await billedClient(mockStaff);
      const add = async (service, fields) => (await trx('estimates').insert({ id: randomUUID(), token: `SECRET-${randomUUID()}`, status: 'sent', customer_id: id, service_interest: service, ...fields }).returning('id'))[0].id;
      await add('Put away', { archived_at: new Date() });
      await add('Checkout', { source: 'one_tap_purchase' });
      const revoked = await add('Taken back', {});
      await trx('tech_walkup_intakes').insert({ id: randomUUID(), technician_id: mockStaff.id, estimate_id: revoked, revoked_at: new Date(), expires_at: new Date(),
        customer_id: id, customer_was_created: false, submitted_first_name: 'Sample', submitted_last_name: 'Client', submitted_phone_raw: '9415550100', submitted_address: '1 Sample St',
        consent_text_version: 'test', consent_text: 'test', consent_phone_normalized: '9415550100', consent_at: new Date(), idempotency_key: randomUUID() });
      await add('Plan or once', { monthly_total: 50, onetime_total: 999, show_one_time_option: true });
      await add('Chose once', { status: 'accepted', monthly_total: 50, onetime_total: 210, show_one_time_option: true, accepted_service_mode: 'one_time' });
      await add('Chose the plan', { status: 'accepted', monthly_total: 50, onetime_total: 999, show_one_time_option: true, accepted_service_mode: 'recurring' });
      const { estimates } = (await call(`/${id}`)).body;
      expect(estimates.map((row) => [row.service_interest, row.onetime_total && Number(row.onetime_total), row.oneTimeOffered]).sort()).toEqual([['Chose once', 210, false], ['Chose the plan', null, true], ['Mosquito', 180, false], ['Plan or once', null, true]]);
      const history = (await call(`/${id}/timeline?type=estimate`)).body.timeline;
      expect(history.filter((row) => row.title === 'Estimate created')).toHaveLength(4);
    });

    test("a colleague's client is refused on every read; the office still gets everything", async () => {
      const id = await billedClient(await technician());
      expect(await Promise.all(reads(id).map(async (path) => (await call(path)).status))).toEqual([404, 404, 404]);
      const [page, credit, autopay] = await asAdmin(() => Promise.all(reads(id).map((path) => call(path))));
      expect(page.body.cards).toHaveLength(2);
      expect(page.body.estimates).toHaveLength(2);
      expect(credit.body.ledger[0].note).toBe('note SECRET');
      expect(autopay.body.recent_events).toHaveLength(1);
    });

    test('a technician changes neither credit nor Auto Pay', async () => {
      const id = await billedClient(mockStaff);
      expect((await call(`/${id}/credits`, 'POST', { amount: 10, kind: 'goodwill' })).status).toBe(403);
      expect((await call(`/../b/customers/${id}/autopay-off`, 'POST', {})).status).toBe(403);
      expect(await trx('customers').where({ id }).first('account_credits', 'autopay_enabled')).toMatchObject({ account_credits: '25.00', autopay_enabled: true });
    });
  });
});
