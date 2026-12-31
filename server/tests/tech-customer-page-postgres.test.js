// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician opens the office's customer page
// for the customers on their route and nobody else's, without what stays with the office (owner 2026-12-30).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: async (_s3, command) => `https://signed.example/${command.input.Key}` }));
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  // `beforeWrite`: something that happens between the route's check and its write.
  db.transaction = async (...args) => { const first = db.beforeWrite; db.beforeWrite = null; await first?.(); return db.connection.transaction(...args); };
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));

jest.mock('../services/account-membership-email', () => ({ sendMovingLink: jest.fn(async () => ({ ok: true })), sendRequestUpdated: jest.fn(async () => ({ ok: true })) }));

jest.mock('../services/sendgrid-mail', () => ({ ...jest.requireActual('../services/sendgrid-mail'), isConfigured: () => true, sendOne: jest.fn(async () => ({ messageId: 'synthetic' })) }));
jest.mock('../services/photos', () => ({
  ...jest.requireActual('../services/photos'),
  getDownloadUrl: jest.fn(async () => 'https://storage.example.invalid/file'), getPhotoBuffer: jest.fn(async () => ({ buffer: Buffer.from('%PDF-1.4 synthetic') })),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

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
    app.use('/d', require('../routes/admin-dispatch'));
    app.use('/n', require('../routes/admin-neighborhood-access'));
    app.use('/m', require('../routes/admin-customer-moves'));
    app.use('/r', require('../routes/admin-requests'));
    app.use('/f/:customerId/documents', require('../routes/admin-customer-documents'));
    app.use('/t', require('../routes/tech-track'));
    app.use((err, _req, res, _next) => res.status(err.isOperational ? err.statusCode : 500).json({ error: err.message })); // as middleware/errors.js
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
    const addresses = async () => (await call(`/${id}/properties`)).body.properties.map((row) => row.address_line1).sort(); // made in one instant, so in any order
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
      expect(autopay.body).toEqual({ state: 'active', paused_until: null });
      expect(JSON.stringify([page.body, credit.body, autopay.body])).not.toMatch(SECRET);
    });

    test('an archived client is refused on every read, though their visit is still on the route', async () => {
      const id = await billedClient(mockStaff);
      await trx('customers').where({ id }).update({ deleted_at: new Date() });
      expect(await Promise.all([...reads(id), `/${id}/timeline`, `/${id}/properties`, `/${id}/home-note`].map(async (path) => (await call(path)).status)))
        .toEqual([404, 404, 404, 404, 404, 404]);
    });

    test('a gate code written into an estimate stays with the visit, and a price still to be set is not $0', async () => {
      const id = await billedClient(mockStaff);
      await trx('property_preferences').insert({ customer_id: id, property_gate_code: 'Heron77' });
      await trx('estimates').where({ customer_id: id }).update({ service_interest: 'Mosquito, gate Heron77', monthly_total: 0, onetime_total: 0 });
      const [estimate] = (await call(`/${id}`)).body.estimates;
      expect(estimate.service_interest).toMatch(/^Mosquito/);
      expect(estimate).toMatchObject({ monthly_total: null, onetime_total: null });
      expect(JSON.stringify(estimate)).not.toMatch(/Heron77/);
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
      expect(estimates.map((row) => [row.service_interest, row.onetime_total && Number(row.onetime_total), row.oneTimePriceHeld]).sort()).toEqual([['Chose once', 210, false], ['Chose the plan', null, true], ['Mosquito', 180, false], ['Plan or once', null, true]]);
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

  describe('the Contacts tab for a technician', () => {
    const TENANT = '+19415550177'; const HELPER = '+19415550188';
    let reminderId;
    async function clientWithContacts(tech) {
      const id = await client(tech);
      await trx('customers').where({ id }).update({ service_contact_name: 'Tenant Sample', service_contact_phone: TENANT, service_contact_email: 'tenant@example.invalid', service_contact_role: 'tenant' });
      await trx('notification_prefs').insert({ customer_id: id, billing_email: 'bills@example.invalid', marketing_offers: false });
      reminderId = randomUUID();
      await trx('customer_reminder_contacts').insert({ id: reminderId, customer_id: id, phone_key: '9415550188', phone_e164: HELPER, first_name: 'Helper', consent_version: 'test', listed_for_visits: true });
      return id;
    }
    const state = async (id) => JSON.stringify([
      await trx('notification_prefs').where({ customer_id: id }), await trx('service_contact_notification_prefs').where({ customer_id: id }),
      await trx('customer_reminder_contacts').where({ customer_id: id }), await trx('customers').where({ id }).select('service_preferences'),
    ]);
    const saves = [
      ['who else gets the texts and reports', () => ['/notification-prefs', 'PUT', { billingContactName: 'New Name', serviceReportNotifyBilling: true }]],
      ['one contact choice', () => ['/contact-notification-prefs/1', 'PUT', { techEnRoute: false, expectedPhoneKey: TENANT }]],
      ['service reports to a tenant', () => ['/contacts/1/tenant-reports', 'PUT', { ok: true, expectedPerson: '9415550177' }]],
      ['texts to someone named on a call', () => [`/reminder-contacts/${reminderId}/stop`, 'POST', {}]],
    ];

    test('reads their own client, and no other setting on the row', async () => {
      const id = await clientWithContacts(mockStaff);
      expect((await call(`/${id}`)).body.notificationPrefs).toEqual({
        billing_contact_name: null, billing_email: 'bills@example.invalid', appointment_notify_primary: expect.any(Boolean),
        service_report_notify_primary: expect.any(Boolean), service_report_notify_billing: expect.any(Boolean),
      });
      expect((await call(`/${id}/reminder-contacts`)).body.reminderContacts.map((row) => row.firstName)).toEqual(['Helper']);
      expect((await call(`/${id}/contact-access`)).body.contacts.map((row) => row.name)).toEqual(['Tenant Sample']);
    });

    test.each(saves)('saves %s for their own client only', async (_what, save) => {
      const own = await clientWithContacts(mockStaff);
      let [path, method, body] = save();
      const before = await state(own);
      const saved = await call(`/${own}${path}`, method, body);
      expect([saved.status, saved.body.error]).toEqual([200, undefined]);
      expect(await state(own)).not.toBe(before);
      expect(JSON.stringify(saved.body)).not.toMatch(/marketing/);

      const theirs = await clientWithContacts(await technician());
      [path, method, body] = save();
      const untouched = await state(theirs);
      expect((await call(`/${theirs}${path}`, method, body)).status).toBe(404);
      expect(await state(theirs)).toBe(untouched);
    });

    test.each(saves)('refuses %s when the visit is given away as it is saved', async (_what, save) => {
      const id = await clientWithContacts(mockStaff);
      const other = await technician();
      const before = await state(id);
      const [path, method, body] = save();
      require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id });
      expect((await call(`/${id}${path}`, method, body)).status).toBe(404);
      expect(await state(id)).toBe(before);
    });

    test('a visit someone is changing right now is a try-again, never a wait that could deadlock', async () => {
      // Two connections: these rows are committed, then deleted.
      const { lockOwnCustomer } = require('../services/technician-visit-scope');
      const rolledBack = trx;
      trx = database;
      const staff = await technician();
      const id = await client(staff);
      trx = rolledBack;
      const req = { techRole: 'technician', technicianId: staff.id };
      const holder = await database.transaction();
      try {
        await holder('scheduled_services').where({ customer_id: id }).forUpdate();
        await expect(database.transaction(async (conn) => { await conn.raw("SET LOCAL statement_timeout = '2s'"); return lockOwnCustomer(conn, req, id); }))
          .rejects.toMatchObject({ statusCode: 409, code: 'visit_busy' });
        await holder.rollback();
        expect(await database.transaction((conn) => lockOwnCustomer(conn, req, id))).toMatchObject({ id });
      } finally {
        if (!holder.isCompleted()) await holder.rollback();
        await database('scheduled_services').where({ customer_id: id }).del();
        await database('customers').where({ id }).del();
        await database('technicians').where({ id: staff.id }).del();
      }
    });

    test('changes no setting the Contacts tab does not show, such as the payment receipt text', async () => {
      const id = await clientWithContacts(mockStaff);
      const before = await state(id);
      expect((await call(`/${id}/notification-prefs`, 'PUT', { paymentConfirmationSms: false })).status).toBe(400);
      expect(await state(id)).toBe(before);
      await call(`/${id}/notification-prefs`, 'PUT', { paymentConfirmationSms: false, appointmentNotifyPrimary: false });
      const receipt = async () => trx('notification_prefs').where({ customer_id: id }).first('payment_confirmation_sms', 'appointment_notify_primary');
      expect(await receipt()).toEqual({ payment_confirmation_sms: true, appointment_notify_primary: false });
      await asAdmin(() => call(`/${id}/notification-prefs`, 'PUT', { paymentConfirmationSms: false }));
      expect((await receipt()).payment_confirmation_sms).toBe(false);
    });

    test('never changes who may sign in, and reads it for no one else', async () => {
      const own = await clientWithContacts(mockStaff);
      expect((await call(`/${own}/contact-access`, 'PUT', { phone: TENANT, accessLevel: 'none' })).status).toBe(403);
      const theirs = await clientWithContacts(await technician());
      expect((await call(`/${theirs}/contact-access`)).status).toBe(404);
      expect((await call(`/${theirs}/reminder-contacts`)).status).toBe(404);
    });
  });

  describe('the Property tab for a technician', () => {
    const LAWN = { areaLabel: 'Front lawn', shape: { type: 'rect', x: 0.1, y: 0.1, w: 0.3, h: 0.3 } };
    const saves = [
      ['treatment areas', 'property-zones', { serviceLine: 'lawn', zoneShapes: [LAWN] }],
      ['bait stations', 'termite-stations', { stations: [{ number: 1, shape: { type: 'circle', cx: 0.4, cy: 0.4, r: 0.035 } }], program: 'termite' }],
    ];
    const marks = async (id) => (await trx('property_zones').where({ customer_id: id })).length + (await trx('termite_stations').where({ customer_id: id })).length;

    test('reads the maps, sod holds and neighborhood of their own client only', async () => {
      const [own, theirs] = [await client(mockStaff), await client(await technician())];
      const reads = (id) => [`/../d/customers/${id}/property-map`, `/../d/customers/${id}/property-outlines`, `/${id}/new-sod`, `/../n/customers/${id}/properties`];
      for (const path of reads(own)) expect([path, (await call(path)).status]).toEqual([path, 200]);
      for (const path of reads(theirs)) expect([path, (await call(path)).status]).toEqual([path, 404]);
      await asAdmin(async () => { for (const path of reads(theirs)) expect([path, (await call(path)).status]).toEqual([path, 200]); });
    });

    test('a code typed into the name of an area or a station is hidden, and saving the mark keeps the name', async () => {
      const id = await client(mockStaff);
      await trx('customers').where({ id }).update({ gate_code: 'K7755' });
      await trx('property_zones').insert({ customer_id: id, letter: 'A', label: 'Bed by gate K7755', category: 'perimeter', geometry: '{}', service_lines: ['lawn'] });
      const { mapForCaller } = require('../services/customers/tech-customer-map');
      const payload = { zones: [{ label: 'Bed by gate K7755' }], stations: [{ label: 'K7755 side' }, { label: null }] };
      const req = { techRole: 'technician', technicianId: mockStaff.id };
      expect(await mapForCaller(req, id, payload)).toEqual({ zones: [{ label: 'Bed by gate [redacted]' }], stations: [{ label: '[redacted] side' }, { label: null }] });
      expect(await mapForCaller({ techRole: 'admin' }, id, payload)).toEqual(payload);

      const put = (areaLabel) => call(`/../d/customers/${id}/property-zones`, 'PUT', { serviceLine: 'lawn', zoneShapes: [{ ...LAWN, areaLabel }] });
      const partial = await put('Back lawn');
      expect(partial).toMatchObject({ status: 400, body: { missing: ['Bed by gate [redacted]'] } });
      expect(JSON.stringify(partial.body)).not.toMatch(/K7755/);
      expect((await put('Bed by gate [redacted]')).status).toBe(200);
      expect(await trx('property_zones').where({ customer_id: id }).select('label', trx.raw('geometry_image is not null as marked'))).toEqual([{ label: 'Bed by gate K7755', marked: true }]);

      const stations = (list) => call(`/../d/customers/${id}/termite-stations`, 'PUT', { stations: list, program: 'termite' });
      const shape = { type: 'circle', cx: 0.4, cy: 0.4, r: 0.035 };
      expect((await stations([{ shape, label: 'Post K7755' }])).status).toBe(200);
      const [{ id: post }] = await trx('termite_stations').where({ customer_id: id }).select('id');
      for (const label of ['Post [redacted]', 'Post', null]) {
        expect((await stations([{ id: post, shape: { ...shape, cx: 0.5 }, label }])).status).toBe(200);
        expect((await trx('termite_stations').where({ id: post }).first()).label).toBe('Post K7755');
      }
      // A refusal repeats the name it was sent: never the saved one behind it.
      const refusal = (zoneShapes) => call(`/../d/customers/${id}/property-zones`, 'PUT', { serviceLine: 'lawn', zoneShapes });
      const shown = { ...LAWN, areaLabel: 'Bed by gate [redacted]' };
      for (const shapes of [[shown, shown], [{ ...shown, shape: { type: 'blob' } }]]) {
        const { status, body } = await refusal(shapes);
        expect([status, /K7755/.test(JSON.stringify(body))]).toEqual([400, false]);
      }
      // Two names that differ only by the code: neither is guessed.
      await trx('property_zones').insert({ customer_id: id, letter: 'B', label: 'Bed by gate 7755K', category: 'perimeter', geometry: '{}', service_lines: ['pest'] });
      await trx('property_preferences').insert({ customer_id: id, garage_code: '7755K' });
      expect(await refusal([shown])).toMatchObject({ status: 400, body: { error: expect.stringMatching(/Open the map again/) } });
      await trx('property_zones').where({ customer_id: id }).update({ is_active: false });
      expect((await refusal([shown])).status).toBe(400);
      expect(await trx('property_zones').where({ customer_id: id })).toHaveLength(2);
    });

    test('an outline is drawn on a visit of their own, never a colleague\'s', async () => {
      const id = await client(mockStaff);
      const other = await technician();
      await trx('scheduled_services').insert({ customer_id: id, technician_id: other.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn Care', status: 'confirmed' });
      const drawnOn = async () => (await call(`/../d/customers/${id}/property-outlines`)).body.items.filter((item) => item.targetVisit).map((item) => item.family);
      expect(await drawnOn()).toEqual(['pest']);
      expect(await asAdmin(drawnOn)).toEqual(['pest', 'lawn']);
      const theirs = await trx('scheduled_services').where({ technician_id: other.id }).first('id');
      await trx('treatment_zone_maps').insert({ scheduled_service_id: theirs.id, capture_mode: 'lawn', path_points: '[]', closed_loop: true, snapshot_s3_key: `treatment-zone-maps/${theirs.id}/a.png` });
      const { s3 } = require('../config');
      const { bucket } = s3;
      s3.bucket = 'qa';
      const lawn = async () => (await call(`/../d/customers/${id}/property-outlines`)).body.items.find((item) => item.family === 'lawn').outline;
      expect(await asAdmin(lawn)).toMatchObject({ scheduledServiceId: theirs.id });
      expect(await lawn()).toMatchObject({ captureMode: 'lawn', snapshotUrl: null });
      expect(JSON.stringify(await lawn())).not.toMatch(new RegExp(`${theirs.id}|serviceDate`));
      await trx('scheduled_services').where({ id: theirs.id }).update({ technician_id: mockStaff.id });
      expect(await lawn()).toMatchObject({ scheduledServiceId: theirs.id, snapshotUrl: expect.stringContaining(theirs.id) });
      // Copied from a colleague's visit to one of theirs: the picture still names that visit.
      await trx('treatment_zone_maps').where({ scheduled_service_id: theirs.id }).update({ snapshot_s3_key: `treatment-zone-maps/${other.id}/a.png` });
      expect(await lawn()).toMatchObject({ scheduledServiceId: theirs.id, snapshotUrl: null });
      const editor = async () => (await call(`/../t/${theirs.id}/treatment-zone`)).body.treatmentZone;
      const resave = async () => (await call(`/../t/${theirs.id}/treatment-zone`, 'POST', { payload: JSON.stringify({ captureMode: 'lawn', pathPoints: [{ px: { x: 1, y: 1 } }, { px: { x: 9, y: 1 } }, { px: { x: 9, y: 9 } }], closedLoop: true }) })).body;
      expect(await resave()).toMatchObject({ treatmentZone: { scheduled_service_id: theirs.id, snapshot_s3_key: null } });
      expect(await editor()).toMatchObject({ capture_mode: 'lawn', snapshot_s3_key: null, mask_s3_key: null, snapshotUrl: null });
      expect((await asAdmin(editor)).snapshot_s3_key).toContain(other.id);
      const [mine] = await trx('scheduled_services').insert({ customer_id: id, technician_id: mockStaff.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn Care', status: 'confirmed' }).returning('id');
      await trx('treatment_zone_maps').where({ scheduled_service_id: theirs.id }).update({ snapshot_s3_key: `treatment-zone-maps/${mine.id}/a.png` });
      expect((await lawn()).snapshotUrl).toContain(mine.id); // copied from another visit of their own
      s3.bucket = bucket;
    });

    test('the neighborhood is a name, without its gate codes or a home off their route', async () => {
      const id = await client(mockStaff);
      const [hood] = await trx('neighborhoods').insert({ name: 'Sample Lakes', county: 'Manatee', match_key: randomUUID(), source: 'office' }).returning('*');
      await trx('neighborhood_access').insert({ neighborhood_id: hood.id, code: '4821', status: 'active', source: 'office', access_type: 'keypad' });
      for (const [address_line1, is_primary] of [['12 Sample Way', true], ['16 Elsewhere Rd', false]]) {
        await trx('customer_properties').insert({ customer_id: id, address_line1, is_primary, city: 'Bradenton', state: 'FL', zip: '34205', address_key: address_line1, neighborhood_id: hood.id, neighborhood_source: 'office' });
      }
      const { properties } = (await call(`/../n/customers/${id}/properties`)).body;
      expect(properties.map((home) => [home.addressLine1, home.neighborhood.name, 'entries' in home])).toEqual([['12 Sample Way', 'Sample Lakes', false]]);
      // A name or a label with the gate's code in it.
      await trx('neighborhoods').where({ id: hood.id }).update({ name: 'Lakes gate 4821' });
      await trx('customer_properties').where({ customer_id: id, is_primary: true }).update({ label: 'Home, gate 4821' });
      const [named] = (await call(`/../n/customers/${id}/properties`)).body.properties;
      expect([named.label, named.neighborhood.name]).toEqual(['Home, gate [redacted]', 'Lakes gate [redacted]']);
      expect((await call(`/${id}/properties`)).body.properties.map((home) => home.label)).toEqual(['Home, gate [redacted]']);
      const office = await asAdmin(() => call(`/../n/customers/${id}/properties`));
      expect(office.body.properties.map((home) => home.entries.map((entry) => entry.code))).toEqual([['4821'], ['4821']]);
      expect((await call(`/../n/properties/${properties[0].id}/neighborhood`, 'PUT', { neighborhoodId: null })).status).toBe(403);
    });

    test.each(saves)('saves %s for their own client only', async (_what, path, body) => {
      const [own, theirs] = [await client(mockStaff), await client(await technician())];
      const saved = await call(`/../d/customers/${own}/${path}`, 'PUT', body);
      expect([saved.status, saved.body.error]).toEqual([200, undefined]);
      expect(await marks(own)).toBe(1);
      expect((await call(`/../d/customers/${theirs}/${path}`, 'PUT', body)).status).toBe(404);
      expect(await marks(theirs)).toBe(0);
    });

    test.each(saves)('refuses %s when the visit is given away as it is saved', async (_what, path, body) => {
      const id = await client(mockStaff);
      const other = await technician();
      require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id });
      expect((await call(`/../d/customers/${id}/${path}`, 'PUT', body)).status).toBe(404);
      expect(await marks(id)).toBe(0);
    });

    describe('home preferences', () => {
      const HELD = { property_gate_code: 'K4821', access_notes: 'Key under the pot', special_instructions: 'Call first', blackout_start: '2027-01-10', blackout_end: '2027-01-12' };
      const withPreferences = async (tech) => {
        const id = await client(tech);
        await trx('property_preferences').insert({ customer_id: id, ...HELD, pet_details: 'Two dogs, side gate K4821', mowing_notes: 'Mows Fridays' });
        return id;
      };
      const row = (id) => trx('property_preferences').where({ customer_id: id }).first();
      const save = (id, body) => call(`/${id}/property-preferences`, 'PUT', body);

      test('reads and changes them for their own client only, and never a code, a note or an away date', async () => {
        const id = await withPreferences(mockStaff);
        const read = (await call(`/${id}/property-preferences`)).body.preferences;
        expect(read.mowing_notes).toBe('Mows Fridays');
        expect(JSON.stringify(read)).not.toMatch(/K4821|under the pot|Call first|blackout/);
        const saved = await save(id, { mowingNotes: 'Mows Mondays', propertyGateCode: 'K9999', access_notes: 'x', specialInstructions: '', blackoutStart: null, blackoutEnd: null });
        expect([saved.status, saved.body.error]).toEqual([200, undefined]);
        expect(JSON.stringify(saved.body)).not.toMatch(/K4821|K9999|under the pot|Call first|blackout/);
        const stored = await row(id);
        expect([stored.mowing_notes, stored.property_gate_code, stored.access_notes, stored.special_instructions]).toEqual(['Mows Mondays', 'K4821', 'Key under the pot', 'Call first']);
        expect(stored.blackout_start).not.toBeNull();

        const theirs = await withPreferences(await technician());
        expect((await call(`/${theirs}/property-preferences`)).status).toBe(404);
        expect((await save(theirs, { mowingNotes: 'Changed' })).status).toBe(404);
        expect((await row(theirs)).mowing_notes).toBe('Mows Fridays');
      });

      test('a text shown with its code blanked out is not saved over the code', async () => {
        const id = await withPreferences(mockStaff);
        const { pet_details: shown } = (await call(`/${id}/property-preferences`)).body.preferences;
        expect(shown).toMatch(/redacted/);
        expect(await save(id, { petDetails: `${shown}, one cat` })).toMatchObject({ status: 400, body: { rejected: [{ field: 'petDetails' }] } });
        for (const petDetails of ['Two dogs', '', null]) {
          expect(await save(id, { petDetails })).toMatchObject({ status: 400, body: { rejected: [{ field: 'petDetails' }] } });
        }
        // Sent back as shown beside another change, it stays as it was and the rest is saved.
        expect(await save(id, { petDetails: shown, mowingNotes: 'Mows Mondays' })).toMatchObject({ status: 200, body: { saved: true } });
        expect(await row(id)).toMatchObject({ pet_details: 'Two dogs, side gate K4821', mowing_notes: 'Mows Mondays' });
      });

      test('a refused change to the sensitivity details leaves their warning on', async () => {
        const id = await withPreferences(mockStaff);
        await trx('property_preferences').where({ customer_id: id }).update({ chemical_sensitivities: true, chemical_sensitivity_details: 'Asthma, gate K4821' });
        expect(await save(id, { chemicalSensitivities: false, chemicalSensitivityDetails: '', mowingNotes: 'Mows Mondays' }))
          .toMatchObject({ status: 200, body: { rejected: [{ field: 'chemicalSensitivityDetails' }] } });
        expect(await row(id)).toMatchObject({ chemical_sensitivities: true, chemical_sensitivity_details: 'Asthma, gate K4821', mowing_notes: 'Mows Mondays' });
        // The same when the details are refused for their length, for the office too.
        await trx('property_preferences').where({ customer_id: id }).update({ chemical_sensitivity_details: 'Asthma' });
        const tooLong = () => save(id, { chemicalSensitivities: false, chemicalSensitivityDetails: 'x'.repeat(2001), mowingNotes: 'Mows Tuesdays' });
        for (const answer of [await tooLong(), await asAdmin(tooLong)]) expect(answer.body.rejected).toEqual([expect.objectContaining({ field: 'chemicalSensitivityDetails' })]);
        expect(await row(id)).toMatchObject({ chemical_sensitivities: true, chemical_sensitivity_details: 'Asthma', mowing_notes: 'Mows Tuesdays' });
        await trx('property_preferences').where({ customer_id: id }).update({ chemical_sensitivities: false });
        await save(id, { chemicalSensitivities: true, chemicalSensitivityDetails: 'x'.repeat(2001) });
        expect((await row(id)).chemical_sensitivities).toBe(true); // switching it on is always kept
      });

      test('a one-digit code never hides a sprinkler number', async () => {
        const id = await withPreferences(mockStaff);
        await trx('property_preferences').where({ customer_id: id }).update({ property_gate_code: '1' });
        const hide = await require('../services/customers/tech-customer-preferences').codeHider({ techRole: 'technician', technicianId: mockStaff.id }, id, trx);
        expect([hide('1.00', 'irrigation_inches_per_week'), hide('12', 'irrigation_revision')]).toEqual(['1.00', '12']);
        expect(hide('Gate 1', 'irrigation_schedule_notes')).not.toMatch(/1/);
      });

      test('a code on file anywhere for the customer is hidden in every text, nested ones too, and in the page itself', async () => {
        const id = await withPreferences(mockStaff);
        await trx('customers').where({ id }).update({ gate_code: 'K7755' });
        await trx('property_preferences').where({ customer_id: id }).update({ mowing_notes: 'Back gate K7755', irrigation_schedule_notes: 'Box code K4821', hoa_restrictions: 'Pool gate K7755',
          pets_structured: JSON.stringify([{ name: 'Rex K7755', type: 'Dog' }]), sod_area: 'By gate K7755', sod_covers: 'part', sod_laid_on: etDateString(new Date()), hoa_timing_restrictions: '2026-12-30T: back door K7755' });
        for (const path of [`/${id}/property-preferences`, `/${id}/new-sod`, `/${id}`]) {
          const { status, body } = await call(path);
          expect([path, status]).toEqual([path, 200]);
          expect(JSON.stringify(body.preferences || body.newSod)).toMatch(/redacted/);
          expect(JSON.stringify(body)).not.toMatch(/K7755|K4821/);
        }
        expect(JSON.stringify((await asAdmin(() => call(`/${id}/property-preferences`))).body)).toMatch(/Rex K7755/);
        // A changed area beside a new date: neither is saved.
        const yesterday = etDateString(addETDays(new Date(), -1));
        expect((await save(id, { sodArea: 'Side yard', sodLaidOn: yesterday, mowingNotes: 'x' })).body.rejected).toMatchObject([{ field: 'mowingNotes' }, { field: 'sodArea' }]);
        expect(dateOnlyString((await row(id)).sod_laid_on)).toBe(etDateString(new Date()));
        // Clearing the date, or picking the whole lawn, would clear the area with it: the whole sod change is refused.
        for (const change of [{ sodLaidOn: null }, { sodCovers: 'whole' }]) {
          expect(await save(id, change)).toMatchObject({ status: 400, body: { rejected: [{ field: 'sodArea' }] } });
          expect(await row(id)).toMatchObject({ sod_area: 'By gate K7755', sod_covers: 'part', sod_laid_on: expect.anything() });
        }
        // The holds' own dates are not text, whatever the code.
        for (const gate_code of ['12', 'PART']) {
          await trx('customers').where({ id }).update({ gate_code });
          const { holdLines, record } = (await call(`/${id}/new-sod`)).body.newSod;
          expect([/redacted/.test(JSON.stringify(holdLines)), record.sod_covers]).toEqual([false, 'part']);
        }
      });

      test('is refused when the visit is given away as it is saved', async () => {
        const id = await withPreferences(mockStaff);
        const other = await technician();
        require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id });
        expect((await save(id, { mowingNotes: 'Changed' })).status).toBe(404);
        expect((await row(id)).mowing_notes).toBe('Mows Fridays');
      });

      test("another home's preferences open only with a visit there", async () => {
        const id = await withPreferences(mockStaff);
        const home = async (address_line1, is_primary) => (await trx('customer_properties').insert({ customer_id: id, address_line1, is_primary, city: 'Bradenton', state: 'FL', zip: '34205', address_key: address_line1 }).returning('*'))[0];
        await home('12 Sample Way', true);
        const other = await home('16 Elsewhere Rd', false);
        const path = `/${id}/property-preferences?propertyId=${other.id}`;
        expect((await call(path)).status).toBe(404);
        expect((await save(id, { propertyId: other.id, mowingNotes: 'Changed' })).status).toBe(404);
        await trx('scheduled_services').insert({ customer_id: id, technician_id: mockStaff.id, property_id: other.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn', status: 'confirmed' });
        expect((await call(path)).body).toMatchObject({ isSecondary: true });
        expect((await save(id, { propertyId: other.id, mowingNotes: 'Mows Sundays' })).status).toBe(200);
        // The visit there is held from the check to the save, so it cannot be given away in between.
        const { lockOwnHome } = require('../services/customers/tech-customer-preferences');
        const locked = [];
        const seen = ({ sql }) => { if (/scheduled_services/.test(sql) && /for update/.test(sql) && !/limit/.test(sql)) locked.push(sql); };
        trx.on('query', seen);
        expect(await lockOwnHome(trx, { techRole: 'technician', technicianId: mockStaff.id }, id, other.id)).toBe(true);
        trx.removeListener('query', seen);
        expect(locked).toHaveLength(1);
        expect((await row(id)).mowing_notes).toBe('Mows Fridays');
      });
    });

    describe('the moving card', () => {
      const { sendMovingLink } = require('../services/account-membership-email');
      const moves = async (id) => (await trx('customer_moves').where({ customer_id: id })).length;
      beforeEach(() => sendMovingLink.mockClear());

      test('makes and emails the link for their own client only, and reads the status without the office notes', async () => {
        const [own, theirs] = [await client(mockStaff), await client(await technician())];
        expect((await call(`/../m/${own}/moving-link`, 'POST', {})).body).toMatchObject({ status: 'open', url: expect.stringContaining('/') });
        expect((await call(`/../m/${own}/moving-email`, 'POST', {})).body).toMatchObject({ sent: true });
        await trx('customer_moves').where({ customer_id: own }).update({ pause_note: 'Office only note', typed_address: '40 Sample Road, Venice', normalized_address: JSON.stringify({ line1: '40 Sample Road', city: 'Venice', zip: '34285' }) });
        const { moves: [move], estimateEnabled } = (await call(`/../m/${own}/moves`)).body;
        expect([move.status, estimateEnabled, 'apply' in move, 'new_home' in move, 'estimate_id' in move]).toEqual(['open', false, false, false, false]);
        expect(JSON.stringify(move)).not.toMatch(/Office only|40 Sample|34285/);
        expect([move.typed_address, move.normalized_address]).toEqual([true, { city: 'Venice' }]);
        const { GATE_TECH_QUICK_LINK_TEXTS: was } = process.env;
        const target = async () => (await call(`/../m/${own}/moves`)).body.text;
        delete process.env.GATE_TECH_QUICK_LINK_TEXTS;
        expect([await target(), await asAdmin(target)]).toEqual([null, expect.objectContaining({ hasTexts: false })]);
        process.env.GATE_TECH_QUICK_LINK_TEXTS = 'true';
        expect(await target()).toEqual(expect.objectContaining({ hasTexts: false }));
        if (was === undefined) delete process.env.GATE_TECH_QUICK_LINK_TEXTS; else process.env.GATE_TECH_QUICK_LINK_TEXTS = was;

        sendMovingLink.mockClear();
        for (const [path, method] of [['moves', 'GET'], ['moving-link', 'POST'], ['moving-email', 'POST']]) {
          expect([path, (await call(`/../m/${theirs}/${path}`, method, method === 'POST' ? {} : undefined)).status]).toEqual([path, 404]);
        }
        expect([await moves(theirs), sendMovingLink.mock.calls.length]).toEqual([0, 0]);
        expect((await call(`/../m/${own}/moves/${move.id}/apply`, 'POST', { version: 'x' })).status).toBe(403);
        expect((await call(`/../m/${own}/moves/${move.id}/estimate-source`)).status).toBe(403);
      });

      test('sends nothing when the visit was given away since the page opened', async () => {
        const id = await client(mockStaff);
        const other = await technician();
        require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id });
        expect((await call(`/../m/${id}/moving-email`, 'POST', {})).status).toBe(404);
        expect([await moves(id), sendMovingLink.mock.calls.length]).toEqual([0, 0]);
      });
    });
  });

  describe('the Documents tab for a technician', () => {
    const { sendOne } = require('../services/sendgrid-mail');
    beforeEach(() => {
      sendOne.mockClear();
      jest.spyOn(require('../config/feature-gates'), 'customerDocUploadEmailLive').mockReturnValue(true);
    });
    afterEach(() => jest.restoreAllMocks());
    const file = async (customer_id, fields = {}) => (await trx('customer_documents').insert({
      customer_id, document_type: 'service_agreement', title: 'Termite bond', file_name: 'bond.pdf', s3_key: `documents/uploads/${randomUUID()}.pdf`, uploaded_by: 'admin', ...fields,
    }).returning('*'))[0];
    const agreement = async (customer_id, fields = {}) => (await trx('customer_contracts').insert({
      customer_id, contract_type: 'document_template', title: 'Service agreement', status: 'sent', recipient_name: 'Route Sample', signer_ip: '203.0.113.9',
      consent_text_version: 'v1', consent_text_snapshot: 'text', contract_text_snapshot: 'Full agreement text', ...fields,
    }).returning('*'))[0];
    const list = async (id) => (await call(`/../f/${id}/documents`)).body;
    const email = (id, docId) => call(`/../f/${id}/documents/${docId}/email`, 'POST', { expectedEmail: 'route@example.invalid' });

    test('reads the files and agreements of their own client, by allow-list', async () => {
      const id = await client(mockStaff);
      const bond = await file(id);
      const invoiceFile = await file(id, { document_type: 'invoice', title: 'Invoice' });
      const signed = await agreement(id);
      await agreement(id, { contract_type: 'autopay_authorization', title: 'Auto Pay' });
      await agreement(id, { recipient_type: 'third_party', recipient_role: 'landlord', recipient_name: 'Someone Else', recipient_email: 'else@example.invalid', signing_authority_attested: true, signing_authority_attested_at: new Date() });
      const body = await list(id);
      expect([body.documents.map((d) => d.id), body.agreements.map((a) => a.id)]).toEqual([[bond.id], [signed.id]]);
      expect(JSON.stringify(body)).not.toMatch(/203\.0\.113|Full agreement text|Someone Else|uploadedBy|s3_key|canDelete/);
      expect((await call(`/../f/${id}/documents/${bond.id}/download-url`)).body.url).toMatch(/^https/);
      expect((await call(`/../f/${id}/documents/${invoiceFile.id}/download-url`)).status).toBe(404);
      expect((await asAdmin(() => list(id))).documents).toHaveLength(2);
      // The office's own files and a landlord's agreement never use up a page.
      expect((await call(`/../f/${id}/documents?limit=1`)).body.documents.map((d) => d.id)).toEqual([bond.id]);
      // The one home on file, but a visit stamped for another address: not proven, so with the office.
      await trx('customer_properties').insert({ customer_id: id, address_line1: '12 Sample Way', is_primary: true, city: 'Bradenton', state: 'FL', zip: '34205', address_key: '12 Sample Way|34205' });
      expect((await list(id)).documents).toHaveLength(1);
      await trx('scheduled_services').where({ customer_id: id }).update({ service_address_line1: '16 Elsewhere Rd', service_address_city: 'Bradenton', service_address_zip: '34205' });
      expect(await list(id)).toMatchObject({ documents: [], withOffice: true });
      await trx('scheduled_services').where({ customer_id: id }).update({ service_address_line1: '12 Sample Way' });
      // Visited at the one home on file, but the customer says there is another.
      await trx('customers').where({ id }).update({ has_multi_home: true });
      expect(await list(id)).toMatchObject({ documents: [], withOffice: true });
      await trx('customers').where({ id }).update({ has_multi_home: false });
      // A gate code someone wrote in a file's name or note, or an agreement's title.
      await trx('property_preferences').insert({ customer_id: id, garage_code: '4821' });
      await trx('customer_documents').where({ id: bond.id }).update({ title: 'Bond, gate 4821', description: 'Use 4821', file_name: 'gate-4821.pdf' });
      await trx('customer_contracts').where({ id: signed.id }).update({ title: 'Agreement 4821' });
      expect(JSON.stringify(await list(id))).not.toMatch(/4821/);
      const { getDownloadUrl } = require('../services/photos');
      expect((await call(`/../f/${id}/documents/${bond.id}/download-url`)).status).toBe(200);
      expect(getDownloadUrl.mock.calls.at(-1)[1]).not.toMatch(/4821/);
      await asAdmin(() => call(`/../f/${id}/documents/${bond.id}/download-url`));
      expect(getDownloadUrl.mock.calls.at(-1)[1]).toMatch(/4821/);
    });

    test('a colleague\'s client is refused on every route, and adding or removing a file stays with the office', async () => {
      const id = await client(await technician());
      const mine = await client(mockStaff);
      const bond = await file(id);
      const own = await file(mine);
      expect([(await call(`/../f/${id}/documents`)).status, (await call(`/../f/${id}/documents/${bond.id}/download-url`)).status, (await email(id, bond.id)).status,
        (await call(`/../f/${mine}/documents/${bond.id}/download-url`)).status, (await email(mine, bond.id)).status]).toEqual([404, 404, 404, 404, 404]);
      expect([(await call(`/../f/${mine}/documents`, 'POST', {})).status, (await call(`/../f/${mine}/documents/${own.id}`, 'DELETE')).status]).toEqual([403, 403]);
      expect(sendOne).not.toHaveBeenCalled();
    });

    test('emails a file when they tap Send, and not once the visit is given away', async () => {
      const id = await client(mockStaff);
      const [first, second] = [await file(id), await file(id)];
      expect((await email(id, first.id))).toEqual({ status: 200, body: { ok: true } });
      expect(sendOne.mock.calls.map(([message]) => message.to)).toEqual(['route@example.invalid']);
      const other = await technician();
      require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id });
      expect((await email(id, second.id)).status).toBe(404);
      expect(sendOne).toHaveBeenCalledTimes(1);
      expect((await trx('customer_documents').where({ id: second.id }).first()).email_send_state).toBeNull();
    });

    test('a client with a home off their route keeps the documents with the office', async () => {
      const id = await client(mockStaff);
      const bond = await file(id);
      await agreement(id);
      expect((await list(id)).documents).toHaveLength(1);
      for (const [address_line1, is_primary] of [['12 Sample Way', true], ['16 Elsewhere Rd', false]]) {
        await trx('customer_properties').insert({ customer_id: id, address_line1, is_primary, city: 'Bradenton', state: 'FL', zip: '34205', address_key: `${address_line1}|34205` });
      }
      expect(await list(id)).toMatchObject({ documents: [], agreements: [], withOffice: true });
      expect([(await email(id, bond.id)).status, sendOne.mock.calls.length]).toEqual([404, 0]);
      await trx('scheduled_services').where({ customer_id: id }).update({ service_address_line1: '12 Sample Way', service_address_city: 'Bradenton', service_address_zip: '34205' });
      // A visit at each home on file proves no more: a third can be known only from a colleague's visit.
      await trx('scheduled_services').insert({ id: randomUUID(), customer_id: id, technician_id: mockStaff.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn Care', status: 'confirmed',
        service_address_line1: '16 Elsewhere Rd', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205' });
      expect(await list(id)).toMatchObject({ documents: [], withOffice: true });
      // One home, until another is added while the email is being sent.
      await trx('scheduled_services').where({ customer_id: id, service_type: 'Lawn Care' }).del();
      await trx('customer_properties').where({ customer_id: id, is_primary: false }).del();
      expect((await list(id)).documents).toHaveLength(1);
      require('../models/db').beforeWrite = () => trx('customers').where({ id }).update({ has_multi_home: true });
      expect([(await email(id, bond.id)).status, sendOne.mock.calls.length]).toEqual([404, 0]);
    });
  });

  describe('the Summary tab for a technician: requests and the review mark', () => {
    const { sendRequestUpdated } = require('../services/account-membership-email');
    beforeEach(() => sendRequestUpdated.mockClear());
    const ask = async (customerId, fields = {}) => (await trx('service_requests').insert({
      customer_id: customerId, category: 'pest_issue', subject: 'Ants in the kitchen', description: 'Back door code 4821', admin_notes: 'Office only', urgency: 'routine', status: 'new', ...fields,
      metadata: JSON.stringify({ writer: 'portal_form', ...fields.metadata }),
    }).returning('*'))[0];
    const read = (id) => call(`/../r?customerId=${id}&openOnly=true`);
    const done = (id, body = { status: 'resolved', quiet: true }) => call(`/../r/${id}`, 'PATCH', body);
    const status = async (id) => (await trx('service_requests').where({ id }).first()).status;

    test('reads their own client\'s open requests, without office notes, a stored code, a card or a staff entry', async () => {
      const id = await client(mockStaff);
      await trx('property_preferences').insert({ customer_id: id, garage_code: '4821' });
      const shown = await ask(id, { photos: JSON.stringify(['data:image/png;base64,aGk=']) });
      const card = await ask(id, { subject: 'New card', description: 'Use 4242 4242 4242 4242 exp 04/29' });
      await ask(id, { subject: 'Typed by the office', source: 'admin' });
      const moving = await ask(id, { category: 'moving', subject: 'Moving', description: 'New address as typed: 77 Secret Ln.' });
      const call1 = await ask(id, { source: 'voice_agent', subject: 'From a call', description: 'What they said on the call' });
      const cancel = await ask(id, { metadata: { writer: undefined }, subject: 'Case 12', description: 'Office instructions' });
      expect([(await done(call1.id)).status, (await done(cancel.id)).status]).toEqual([404, 404]);
      for (const description of ['Please cancel all services', 'I want to stop my quarterly service', 'My payment failed', 'How do I pay my bill?', 'I am moving, my new address is 12 Example Street', 'We sold the house']) {
        const other = await ask(id, { category: 'other', subject: 'Question', description });
        expect([description, (await done(other.id)).status]).toEqual([description, 404]);
        await trx('service_requests').where({ id: other.id }).del();
      }
      const old = await ask(id, { status: 'resolved', subject: 'Finished before' });
      expect([(await call(`/../r/${moving.id}/photos`)).status, (await call(`/../r/${old.id}/photos`)).status]).toEqual([404, 404]);
      expect((await call(`/../r?customerId=${id}`)).body.requests.map((r) => r.id)).toEqual([shown.id]); // open ones, asked for or not
      await trx('service_requests').where({ id: shown.id }).update({ created_at: minutesAgo(60) });
      expect((await call(`/../r?customerId=${id}&limit=1`)).body.requests.map((r) => r.id)).toEqual([shown.id]); // older than the office's own
      await trx('service_requests').where({ id: shown.id }).update({ metadata: JSON.stringify({ writer: 'portal_form', property: { label: 'Lake house 4821' } }) });
      expect((await trx('service_requests').where({ customer_id: id })).length).toBe(7);
      const { requests, total } = (await read(id)).body;
      expect([total, requests.map((r) => r.id)]).toEqual([1, [shown.id]]);
      expect(Object.keys(requests[0]).sort()).toEqual(['category', 'createdAt', 'customerId', 'description', 'id', 'locationOnProperty', 'property', 'status', 'subject', 'updatedAt', 'urgency'].filter((k) => k in requests[0]).sort());
      expect(JSON.stringify(requests)).not.toMatch(/4821|Office only|example\.invalid/);
      expect((await call(`/../r/${shown.id}/photos`)).body.photos).toHaveLength(1);
      expect((await call(`/../r/${card.id}/photos`)).status).toBe(404);
      expect((await done(card.id)).status).toBe(404);
    });

    test('a colleague\'s client is refused on every route, and so is the list of everyone', async () => {
      const id = await client(await technician());
      const theirs = await ask(id);
      expect([(await read(id)).status, (await call('/../r?openOnly=true')).status, (await call(`/../r/${theirs.id}/photos`)).status, (await done(theirs.id)).status]).toEqual([404, 403, 404, 404]);
      // Their own, archived since: the visit is still there.
      const gone = await client(mockStaff);
      const left = await ask(gone);
      await trx('customers').where({ id: gone }).update({ deleted_at: new Date() });
      expect([(await read(gone)).status, (await call(`/../r/${left.id}/photos`)).status, (await done(left.id)).status]).toEqual([404, 404, 404]);
      expect((await call(`/${id}/google-review`, 'PUT', { hasLeftGoogleReview: true })).status).toBe(404);
      expect([await status(theirs.id), (await trx('customers').where({ id }).first()).has_left_google_review]).toEqual(['new', false]);
    });

    test('Done closes it and emails nobody; anything else about a request stays with the office', async () => {
      const id = await client(mockStaff);
      const request = await ask(id);
      for (const body of [{ status: 'resolved' }, { status: 'scheduled', quiet: true }, { adminNotes: 'x' }, { status: 'resolved', quiet: true, adminNotes: 'x' }]) {
        expect([body, (await done(request.id, body)).status]).toEqual([body, 403]);
      }
      // The customer adds to it at the same moment: it stays open to be read.
      require('../models/db').beforeWrite = () => trx('service_requests').where({ id: request.id }).update({ description: 'And the dog is out', updated_at: new Date(Date.now() + 1000) });
      expect([(await done(request.id)).status, await status(request.id)]).toEqual([409, 'new']);
      // An appointment id that reads as a card's digits hides nothing.
      await trx('service_requests').where({ id: request.id }).update({ description: 'Appointment 42424242-4242-4242-8242-424242424242: Pest Control on 2027-01-05' });
      // Or since their screen loaded.
      const seenAt = (await read(id)).body.requests[0].updatedAt;
      await trx('service_requests').where({ id: request.id }).update({ updated_at: new Date(Date.now() + 5000) });
      const quietly = { status: 'resolved', quiet: true };
      expect([(await done(request.id, { ...quietly, seenAt })).status, await status(request.id)]).toEqual([409, 'new']);
      const now = (await read(id)).body.requests[0].updatedAt;
      expect((await done(request.id, { ...quietly, seenAt: now })).body).toEqual({ request: { id: request.id, status: 'resolved' }, statusChanged: true });
      expect([await status(request.id), sendRequestUpdated.mock.calls.length]).toEqual(['resolved', 0]);
      // One who may use office messages closes any request, still only as their screen had it.
      const theirs = mockStaff;
      mockStaff = { ...theirs, can_use_office_messages: true };
      const inbox = await ask(id);
      expect([(await done(inbox.id, { ...quietly, seenAt: minutesAgo(9) })).status, (await done(inbox.id)).status]).toEqual([409, 200]);
      mockStaff = { ...theirs, role: 'admin' };
      expect((await done((await ask(id)).id, { status: 'resolved' })).status).toBe(200);
      expect(sendRequestUpdated).toHaveBeenCalledTimes(1);
    });

    test('a request about a home off their route is not theirs', async () => {
      const id = await client(mockStaff);
      const home = (address_line1, is_primary) => trx('customer_properties').insert({ customer_id: id, address_line1, is_primary, city: 'Bradenton', state: 'FL', zip: '34205', address_key: address_line1 }).returning('*').then(([row]) => row);
      await trx('scheduled_services').where({ customer_id: id }).update({ service_address_line1: '12 Sample Way', service_address_city: 'Bradenton', service_address_zip: '34205' });
      const main = await home('12 Sample Way', true);
      const other = await home('16 Elsewhere Rd', false);
      const request = await ask(id, { metadata: { property: { id: other.id, address: '16 Elsewhere Rd, Bradenton, FL 34205' } } });
      const [visit, lawnVisit] = [await trx('scheduled_services').where({ customer_id: id }).first(), randomUUID()];
      const reschedule = (property, scheduledServiceId) => ask(id, { category: 'schedule_change', source: 'customer_portal_reschedule', metadata: { propertyId: property.id, scheduledServiceId } });
      const move = await reschedule(other, lawnVisit);
      const noHome = await ask(id); // says no home, and there are two
      const mainMove = await reschedule(main, visit.id);
      const notTheirVisit = await reschedule(main, randomUUID()); // it holds no address, and the home's may have changed
      expect((await done(notTheirVisit.id)).status).toBe(404);
      expect((await read(id)).body.requests.map((r) => r.id)).toEqual([mainMove.id]);
      expect([(await done(move.id)).status, (await done(noHome.id)).status]).toEqual([404, 404]);
      expect((await done(request.id)).status).toBe(404);
      // Theirs with a visit there, until that visit is given away under the tap.
      const colleague = await technician();
      await trx('scheduled_services').insert({ id: lawnVisit, customer_id: id, technician_id: mockStaff.id, scheduled_date: etDateString(new Date()), service_type: 'Lawn Care', status: 'confirmed',
        service_address_line1: '16 Elsewhere Rd', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205' });
      expect((await read(id)).body.requests.map((r) => r.id)).toEqual(expect.arrayContaining([request.id, move.id, mainMove.id]));
      expect((await done(noHome.id)).status).toBe(404);
      // The home's address was corrected to another one since it was filed.
      await trx('service_requests').where({ id: request.id }).update({ metadata: JSON.stringify({ writer: 'portal_form', property: { id: other.id, address: '99 Former St, Bradenton, FL 34205' } }) });
      expect((await read(id)).body.requests.map((r) => r.id)).not.toContain(request.id);
      expect((await done(request.id)).status).toBe(404);
      await trx('service_requests').where({ id: request.id }).update({ metadata: request.metadata });
      // Only the second home is theirs: the main home's request is not, on the list or by its id.
      await trx('scheduled_services').where({ customer_id: id }).whereNot({ service_type: 'Lawn Care' }).update({ technician_id: colleague.id });
      expect((await read(id)).body.requests.map((r) => r.id).sort()).toEqual([request.id, move.id].sort());
      expect((await done(mainMove.id)).status).toBe(404);
      await trx('scheduled_services').where({ customer_id: id }).update({ technician_id: mockStaff.id });
      require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id, service_type: 'Lawn Care' }).update({ technician_id: colleague.id });
      expect((await done(request.id)).status).toBe(404);
      expect(await status(request.id)).toBe('new');
    });

    test('the review mark reads and saves for their own client, and neither save lands once the visit is given away', async () => {
      const id = await client(mockStaff);
      expect((await call(`/${id}/google-review`, 'PUT', { hasLeftGoogleReview: 'yes' })).status).toBe(400);
      expect((await call(`/${id}/google-review`, 'PUT', { hasLeftGoogleReview: true })).body).toEqual({ hasLeftGoogleReview: true, reviewMarkedAt: expect.any(String) });
      expect((await call(`/${id}`)).body.customer).toMatchObject({ hasLeftGoogleReview: true });
      const request = await ask(id);
      const other = await technician();
      const giveAway = () => { require('../models/db').beforeWrite = () => trx('scheduled_services').where({ customer_id: id }).update({ technician_id: other.id }); };
      giveAway();
      expect((await call(`/${id}/google-review`, 'PUT', { hasLeftGoogleReview: false })).status).toBe(404);
      await trx('scheduled_services').where({ customer_id: id }).update({ technician_id: mockStaff.id });
      giveAway();
      expect((await done(request.id)).status).toBe(404);
      expect([await status(request.id), (await trx('customers').where({ id }).first()).has_left_google_review]).toEqual(['new', true]);
    });
  });
});
