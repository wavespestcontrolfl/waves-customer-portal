/**
 * alert-text-draft.js against live Postgres: the text a bell row offers, who it goes to, and the link it carries.
 * Fixtures only; every row made here is deleted afterwards.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

const { etDateString, addETDays } = require('../utils/datetime-et');

const SETTLED = 'This is already taken care of, so there is nothing to text.';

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
      body: 'Hi Pat, this is Waves. Thanks for letting us know about your estimate for termite treatment. Is there anything we can change to make it work for you?',
    });
  });

  test('a caller with no customer record is texted at the number on their lead, tied to no customer', async () => {
    const lead = await insert('leads', { first_name: 'Sam', last_name: 'Fixture', phone: '+19415550143', status: 'new', created_at: addETDays(new Date(), -4) });
    const bell = await row({ dedupeKey: `needs-estimate:${lead.id}`, leadId: lead.id });
    expect(await textDraftFor(bell.id)).toMatchObject({ to: '+19415550143', customerId: null, body: expect.stringMatching(/^Hi Sam, /) });
  });

  test('an estimate that ended since the bell rang is offered no text', async () => {
    const est = await estimate({ status: 'expired' });
    const bell = await row({ dedupeKey: `estimate-viewed:${est.id}`, estimateId: est.id, customerId: customer.id });
    expect(await textDraftFor(bell.id)).toEqual({ error: SETTLED });
  });

  test('an accepted estimate asks for a day only while no first visit is booked', async () => {
    const est = await estimate({ status: 'accepted', accepted_at: new Date() });
    const bell = await row({ triggerKey: 'estimate_accepted', estimateId: est.id, customerId: customer.id });
    expect((await textDraftFor(bell.id)).body).toMatch(/What day works best for your first visit\?$/);
    await insert('scheduled_services', { customer_id: customer.id, source_estimate_id: est.id, service_type: 'Termite Treatment', status: 'confirmed', scheduled_date: etDateString(addETDays(new Date(), 5)) });
    expect((await textDraftFor(bell.id)).body).toMatch(/Thanks for approving your estimate for termite treatment\. Do you have any questions for us\?$/);
  });

  test('an open estimate carries its own link', async () => {
    const est = await estimate({ status: 'sent', sent_at: new Date(), token: `fixture-${Date.now()}`, expires_at: new Date(Date.now() + 864e5) });
    const bell = await row({ dedupeKey: `estimate-expiring:${est.id}`, estimateId: est.id, customerId: customer.id });
    expect((await textDraftFor(bell.id)).body).toMatch(/expires soon\. You can approve it here: \S+$/);
    await db('short_codes').where({ entity_id: est.id }).del();
  });

  describe('money', () => {
    const invoice = (patch = {}) => insert('invoices', {
      token: `fixture-${Math.random()}`, invoice_number: `FX-${Math.random()}`.slice(0, 20), customer_id: customer.id, status: 'sent',
      total: 80, due_date: etDateString(addETDays(new Date(), -40)), ...patch,
    });
    const paid = (bill) => db('invoices').where({ id: bill.id }).update({ status: 'paid', amount_paid: 80 });
    const overdueBell = (bill) => row({ dedupeKey: `invoice-overdue:${bill.id}`, invoiceId: bill.id, customerId: customer.id }, { category: 'billing' });
    afterEach(async () => {
      const ids = made.filter(([table]) => table === 'invoices').map(([, id]) => id);
      await db('short_codes').whereIn('entity_id', ids).del();
      await db('invoices').whereIn('id', ids).update({ status: 'void' });
    });

    test('one late bill is named with its figure and link; once paid, nobody is asked for it', async () => {
      const bill = await invoice();
      const bell = await overdueBell(bill);
      expect((await textDraftFor(bell.id)).body).toMatch(/Your \$80\.00 invoice is past due\. You can view and pay it here: \S+$/);
      await paid(bill);
      expect(await textDraftFor(bell.id)).toEqual({ error: SETTLED });
    });

    test('with a second bill open, no single figure is called past due', async () => {
      await invoice({ total: 45, due_date: etDateString(addETDays(new Date(), 10)), created_at: addETDays(new Date(), -60) });
      const bell = await overdueBell(await invoice());
      expect((await textDraftFor(bell.id)).body).toMatch(/Your balance is past due\./);
    });

    test('a late bill the customer cannot pay online is offered no text', async () => {
      const bell = await overdueBell(await invoice({ scheduled_send_error: 'payer_billed:fixture' }));
      expect(await textDraftFor(bell.id)).toEqual({ error: 'There is no open balance to text about.' });
    });

    test('a failed payment is offered a text until its invoice is paid', async () => {
      const bill = await invoice();
      const bell = await row({ triggerKey: 'payment_failed', payload: { invoiceId: bill.id, customerId: customer.id } }, { category: 'payment' });
      expect((await textDraftFor(bell.id)).body).toMatch(/Your last payment did not go through\./);
      await paid(bill);
      expect(await textDraftFor(bell.id)).toEqual({ error: SETTLED });
    });
  });

  describe('a customer\'s text is answered in the row (owner 2026-12-24)', () => {
    const TWILIO = require('../config/twilio-numbers');
    const textRow = async ({ from = '+19415550142', to = TWILIO.mainLine.number, threadId = customer.id } = {}) => {
      const sid = `SMfixture${Math.random().toString(36).slice(2)}`;
      await insert('sms_log', { direction: 'inbound', from_phone: from, to_phone: to, message_body: 'Fixture', twilio_sid: sid, status: 'received' });
      return row({ triggerKey: 'sms_reply', payload: { fromPhone: from, threadId, twilioSid: sid } }, { category: 'inbound_sms' });
    };

    test('an empty box, to the number that texted', async () => {
      expect(await textDraftFor((await textRow()).id)).toEqual({ to: '+19415550142', customerId: customer.id, body: '' });
    });

    test('a number that is not the customer\'s own is answered without naming the customer', async () => {
      expect(await textDraftFor((await textRow({ from: '+19415550199' })).id)).toEqual({ to: '+19415550199', customerId: null, body: '' });
    });

    test('a text to a technician\'s own line is answered from that line', async () => {
      const line = TWILIO.fieldTech[0].number;
      expect(await textDraftFor((await textRow({ to: line })).id)).toMatchObject({ to: '+19415550142', fromNumber: line });
    });

    test('a text from nobody we know opens the conversation instead', () => {
      const { withTextKinds } = require('../services/alert-text-draft');
      const [unknown] = withTextKinds([{ metadata: { triggerKey: 'sms_reply', payload: { fromPhone: '+19415550142', threadId: null } } }], { role: 'admin' });
      expect(unknown.text).toBeUndefined();
    });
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
