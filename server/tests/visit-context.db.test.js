// Why we are here and the open promises on the stop brief, read through the real queries on the migrated database.
// Made-up customers, removed afterwards; self-skips without DATABASE_URL.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

suite('visitContextFacts on the real schema', () => {
  const customers = [];
  let db;
  let logger;
  let visitContextFacts;

  beforeAll(() => {
    db = require('../models/db');
    logger = require('../services/logger');
    ({ visitContextFacts } = require('../services/visit-context'));
    // The service loads these on first use. Loaded here, a cold start does not count against the first test's time.
    for (const name of ['context-aggregator', 'tech-visit-texts', 'visit-customer-asked', 'visit-loops-facts', 'call-commitments',
      'sms-operational-actions', 'reservice-office-only', 'reservice-property-scope', 'service-report/visit-property-scope']) {
      require(`../services/${name}`);
    }
  }, 60000);
  beforeEach(() => logger.warn.mockClear());
  afterEach(() => expect(logger.warn).not.toHaveBeenCalled());
  afterAll(async () => {
    const calls = db('call_log').whereIn('customer_id', customers).select('id');
    await db('call_commitments').whereIn('call_log_id', calls).del();
    await db('call_commitments').whereIn('email_id', db('emails').whereIn('customer_id', customers).select('id')).del();
    for (const table of ['emails', 'scheduled_services', 'service_records', 'leads', 'call_log', 'property_preferences']) {
      await db(table).whereIn('customer_id', customers).del();
    }
    await db('customers').whereIn('id', customers).del();
    await db.destroy();
  });

  async function visit(over = {}) {
    const id = randomUUID();
    customers.push(id);
    await db('customers').insert({
      id, first_name: 'Brief', last_name: 'Fixture', address_line1: '100 Example Ave', city: 'Bradenton', zip: '34205',
      phone: `+1555${String(parseInt(id.slice(0, 6), 16) % 10000000).padStart(7, '0')}`,
    });
    return { id: randomUUID(), customer_id: id, scheduled_date: etDateString(new Date()), service_type: 'Waves Assessment', ...over };
  }
  async function call(svc, summary, at, over = {}) {
    const id = randomUUID();
    await db('call_log').insert({ id, customer_id: svc.customer_id, direction: 'inbound', call_summary: summary, created_at: at, updated_at: at, ...over });
    return id;
  }

  it('shows the newest call in short, without its price, number and code sentences', async () => {
    const svc = await visit();
    await call(svc, 'Older call about roaches.', daysAgo(9));
    await call(svc, 'Fire ants by the front door. Quoted $149 for the visit. Gate code is 4821. She wants the lawn looked at too. The mound is new.', daysAgo(2));
    const facts = await visitContextFacts(svc, db);
    expect(facts.why).toMatchObject({ source: 'call', text: 'Fire ants by the front door. She wants the lawn looked at too.' });
    expect(facts.account_wide).toBe(false);
  });

  it('puts the call that booked the visit ahead of a newer one', async () => {
    const svc = await visit();
    svc.source_call_log_id = await call(svc, 'Wants an assessment for fire ants.', daysAgo(5));
    await call(svc, 'Asked what time we arrive.', daysAgo(1));
    expect((await visitContextFacts(svc, db)).why.text).toBe('Wants an assessment for fire ants.');
  });

  it('keeps the booking call when another service was done since', async () => {
    const svc = await visit();
    svc.source_call_log_id = await call(svc, 'Wants the lawn looked at.', daysAgo(20));
    await db('service_records').insert({
      id: randomUUID(), customer_id: svc.customer_id, service_type: 'Pest Control', service_date: etDateString(addETDays(new Date(), -10)), status: 'completed',
      technician_id: (await db('technicians').first('id'))?.id || null,
    });
    expect((await visitContextFacts(svc, db)).why.text).toBe('Wants the lawn looked at.');
  });

  it("never reads another customer's call through the booking link", async () => {
    const other = await visit();
    const svc = await visit();
    svc.source_call_log_id = await call(other, 'Another home has rats.', daysAgo(1));
    expect(await visitContextFacts(svc, db)).toBeNull();
  });

  it('leaves out a wrong number, a complaint, a stored code and a call from before the last service', async () => {
    const svc = await visit();
    await db('property_preferences').insert({ customer_id: svc.customer_id, property_gate_code: 'PALM' });
    await call(svc, 'Looking for a plumber.', daysAgo(1), { call_outcome: 'wrong_number' });
    await call(svc, 'The word for the side is PALM.', daysAgo(2));
    await call(svc, 'Wants a refund for the last visit.', daysAgo(3));
    await call(svc, 'Ants in the kitchen.', daysAgo(20));
    await db('service_records').insert({
      id: randomUUID(), customer_id: svc.customer_id, service_type: 'Pest Control', service_date: etDateString(addETDays(new Date(), -10)), status: 'completed',
      technician_id: (await db('technicians').first('id'))?.id || null,
    });
    expect(await visitContextFacts(svc, db)).toBeNull();
  });

  it('falls back to what the lead asked for', async () => {
    const svc = await visit();
    await db('leads').insert({ customer_id: svc.customer_id, first_name: 'Brief', phone: '+15550001111', service_interest: 'Lawn care', status: 'new' });
    expect((await visitContextFacts(svc, db)).why).toMatchObject({ source: 'lead', text: 'Lawn care' });
  });

  it('lists an open promise from a call, and not one about money', async () => {
    const svc = await visit();
    const callId = await call(svc, null, daysAgo(2));
    const row = (description, key) => ({ call_log_id: callId, party: 'waves', kind: 'other', description, status: 'open', source: 'ai', commitment_key: key });
    await db('call_commitments').insert([row('Check the lanai for ants', 'a'), row('Refund the $40 fee', 'b')]);
    const facts = await visitContextFacts(svc, db);
    expect(facts.we_owe).toEqual([{ text: 'Check the lanai for ants', since: etDateString(daysAgo(2)), source: 'call' }]);
    expect(facts.waiting).toEqual([]);
  });

  async function email(svc, summary, at, over = {}) {
    const { extracted, ...row } = over;
    const id = randomUUID();
    await db('emails').insert({ id, gmail_id: id, gmail_thread_id: id, from_address: 'fixture@example.com', customer_id: svc.customer_id,
      classification: 'customer_request', received_at: at, extracted_data: JSON.stringify({ summary, ...extracted }), ...row });
    return id;
  }

  it('shows the two newest emails in short, one per thread', async () => {
    const svc = await visit();
    await email(svc, 'Oldest question.', daysAgo(8));
    await email(svc, 'Customer asks if the lawn spray is safe for dogs.', daysAgo(5));
    await email(svc, 'Customer first asked about Friday.', daysAgo(3), { gmail_thread_id: `t-${svc.id}` });
    await email(svc, 'Customer asks to move the visit to the morning. Gate code is 4821.', daysAgo(2), { gmail_thread_id: `t-${svc.id}`, classification: 'scheduling' });
    expect((await visitContextFacts(svc, db)).emails).toEqual([
      { text: 'Customer asks to move the visit to the morning.', since: etDateString(daysAgo(2)) },
      { text: 'Customer asks if the lawn spray is safe for dogs.', since: etDateString(daysAgo(5)) },
    ]);
  });

  it("leaves out complaints, money, quarantined mail, a bare subject line, old mail and another customer's", async () => {
    const other = await visit();
    const svc = await visit();
    await email(other, 'Another home has rats.', daysAgo(1));
    await email(svc, 'Customer is unhappy with the last visit.', daysAgo(1), { classification: 'complaint' });
    await email(svc, 'Customer asks for a refund of $40.', daysAgo(1));
    await email(svc, 'Looks odd.', daysAgo(1), { quarantined_at: new Date() });
    await email(svc, 'Re: my yard', daysAgo(1), { extracted: { router: 'x' } });
    await email(svc, 'Asked about mulch.', daysAgo(20));
    await email(svc, 'Asked about palms.', daysAgo(70));
    await db('service_records').insert({
      id: randomUUID(), customer_id: svc.customer_id, service_type: 'Pest Control', service_date: etDateString(addETDays(new Date(), -10)), status: 'completed',
      technician_id: (await db('technicians').first('id'))?.id || null,
    });
    expect(await visitContextFacts(svc, db)).toBeNull();
  });

  it('does not repeat an email whose request is already listed as waiting', async () => {
    const svc = await visit();
    const gate = process.env.GATE_EMAIL_OPERATIONAL_ACTIONS;
    process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = 'true';
    try {
      const id = await email(svc, 'Customer wants the side yard checked.', daysAgo(1));
      await db('call_commitments').insert({ email_id: id, email_customer_id: svc.customer_id, channel: 'email', party: 'waves', kind: 'other', description: 'Check the side yard',
        status: 'open', source: 'ai', commitment_key: 'email-a', sms_context: { channel: 'email', basis: 'request' },
        evidence: JSON.stringify([{ quote: 'check the side yard', email_id: id, matched: true, speaker: 'caller' }]) });
      const facts = await visitContextFacts(svc, db);
      expect(facts.waiting).toEqual([{ text: 'Check the side yard', since: etDateString(daysAgo(1)), source: 'email' }]);
      expect(facts.emails).toEqual([]);
    } finally {
      if (gate === undefined) delete process.env.GATE_EMAIL_OPERATIONAL_ACTIONS; else process.env.GATE_EMAIL_OPERATIONAL_ACTIONS = gate;
    }
  });

  it('reads nothing for a visit with no customer', async () => {
    expect(await visitContextFacts({ id: 'v', customer_id: null }, db)).toBeNull();
  });
});
