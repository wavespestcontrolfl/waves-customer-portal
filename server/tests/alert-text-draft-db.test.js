/**
 * alert-text-draft.js against live Postgres: the text a bell row offers, who it goes to, and the link it carries.
 * Fixtures only; every row made here is deleted afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('text draft for an admin bell row (live Postgres)', () => {
  let db;
  let textDraftFor;
  let customer;
  const made = [];
  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    return saved;
  };
  const row = (metadata, patch = {}) => insert('notifications', {
    recipient_type: 'admin', category: 'estimate', title: 'Fixture', body: 'Fixture', metadata: JSON.stringify(metadata), ...patch,
  });
  const estimate = (patch = {}) => insert('estimates', {
    customer_id: customer.id, customer_name: 'Pat Fixture', customer_phone: '+19415550142', address: '1 Test Way', status: 'declined',
    service_interest: 'Termite Treatment', monthly_total: 49, ...patch,
  });

  beforeAll(async () => {
    db = require('../models/db');
    ({ textDraftFor } = require('../services/alert-text-draft'));
    require('../routes/estimate-public'); // Large: loaded here, not inside the first test that builds a link.
    customer = await insert('customers', { first_name: 'Pat', last_name: 'Fixture', phone: '+19415550142', active: true });
  }, 60000);
  afterAll(async () => {
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db.destroy();
  });

  test('a declined estimate greets the customer by name, names the work and goes to their own number', async () => {
    const est = await estimate();
    const bell = await row({ dedupeKey: `estimate-declined:${est.id}`, estimateId: est.id, customerId: customer.id });
    expect(await textDraftFor(bell.id)).toEqual({
      to: '+19415550142', customerId: customer.id,
      body: 'Hi Pat, this is Waves Pest Control. Thanks for letting us know about your estimate for termite treatment. Is there anything we can change to make it work for you?',
    });
  });

  test('a caller with no customer record is texted at the number on their lead, tied to no customer', async () => {
    const lead = await insert('leads', { first_name: 'Sam', last_name: 'Fixture', phone: '+19415550143', status: 'new' });
    const bell = await row({ dedupeKey: `needs-estimate:${lead.id}`, leadId: lead.id });
    expect(await textDraftFor(bell.id)).toMatchObject({ to: '+19415550143', customerId: null, body: expect.stringMatching(/^Hi Sam, /) });
  });

  test('an estimate that can no longer be opened is offered without a link', async () => {
    const est = await estimate({ status: 'expired' });
    const bell = await row({ dedupeKey: `estimate-viewed:${est.id}`, estimateId: est.id, customerId: customer.id });
    expect((await textDraftFor(bell.id)).body).toMatch(/your estimate for termite treatment\?$/);
  });

  test('an open estimate carries its own link', async () => {
    const est = await estimate({ status: 'sent', sent_at: new Date(), token: `fixture-${Date.now()}`, expires_at: new Date(Date.now() + 864e5) });
    const bell = await row({ dedupeKey: `estimate-expiring:${est.id}`, estimateId: est.id, customerId: customer.id });
    expect((await textDraftFor(bell.id)).body).toMatch(/expires soon\. You can approve it here: \S+$/);
    await db('short_codes').where({ entity_id: est.id }).del();
  });

  test('a customer with nothing left to pay is not quoted a figure or a link', async () => {
    const bell = await row({ dedupeKey: 'invoice-overdue:none', customerId: customer.id }, { category: 'billing' });
    expect((await textDraftFor(bell.id)).body).toBe('Hi Pat, this is Waves Pest Control. Your balance is past due.');
  });

  test.each([
    ['a row that is already done', { dedupeKey: 'may-cancel:x' }, { done_at: new Date() }],
    ['a row with no text of its own', { dedupeKey: 'stock-low:x' }, {}],
    ['an estimate that was never sent, which has its own send', { dedupeKey: 'estimate-unsent:x' }, {}],
  ])('%s has no draft', async (_name, metadata, patch) => {
    const bell = await row({ ...metadata, customerId: customer.id }, patch);
    expect(await textDraftFor(bell.id)).toEqual({ error: 'This one has no text to send.' });
  });
});

test('only an admin is offered a text, and only on a row that has one', () => {
  const { withTextKinds } = require('../services/alert-text-draft');
  const rows = ['estimate-viewed:1', 'estimate-unsent:1', 'attention-group:needs-estimate'].map((dedupeKey) => ({ metadata: { dedupeKey } }));
  rows.push({ metadata: { triggerKey: 'payment_failed' } });
  expect(withTextKinds(rows, { role: 'admin' }).map((r) => r.text)).toEqual(['draft', 'estimate', undefined, 'draft']);
  expect(withTextKinds(rows, { role: 'technician' })).toBe(rows);
});
