// CI's DB-gated pass runs this against PostgreSQL, in a throwaway schema with the columns the facts read.
// A draft must never carry someone else's estimate, a price that is not theirs, or an estimate for mail that is not provably the lead's.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require('../services/logger');
const staffFacts = require('../services/sms-staff-facts');
const { loadOpenLeadFacts, withOpenLeadFacts } = require('../services/email/open-lead-facts');

const NOW = new Date('2026-12-28T17:00:00Z');
const LEAD = '11111111-1111-4111-8111-111111111111';
const OTHER_LEAD = '22222222-2222-4222-8222-222222222222';
const email = (over = {}) => ({
  id: 'e1', from_address: 'Sam@Example.com', reply_to: null, reply_to_invalid: false,
  authentication_results: 'mx.google.com; dkim=pass header.d=example.com; spf=pass smtp.mailfrom=example.com', ...over,
});

(SKIP ? describe.skip : describe)('open lead estimate facts on PostgreSQL', () => {
  const schema = `open_lead_facts_${randomUUID().replaceAll('-', '')}`;
  let conn;
  beforeAll(async () => {
    conn = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 2 } });
    await conn.raw('CREATE SCHEMA ??', [schema]);
    await conn.schema.createTable('leads', (t) => {
      t.uuid('id').primary(); t.string('email'); t.string('status'); t.uuid('estimate_id'); t.timestamp('converted_at'); t.timestamp('deleted_at');
    });
    await conn.schema.createTable('estimates', (t) => {
      t.uuid('id').primary().defaultTo(conn.raw('gen_random_uuid()')); t.string('customer_email'); t.string('status'); t.string('service_interest');
      t.jsonb('estimate_data'); t.decimal('monthly_total'); t.timestamp('sent_at', { useTz: true }); t.timestamp('expires_at', { useTz: true });
      t.timestamp('archived_at'); t.string('pricing_authority'); t.uuid('estimate_group_id');
    });
  });
  // How a price is worked out has its own tests (sms-staff-facts); here an estimate has none unless a test gives one.
  beforeEach(async () => { jest.spyOn(staffFacts, 'loadEstimateFacts').mockResolvedValue(null); await conn('leads').insert({ id: LEAD, email: 'sam@example.com', status: 'estimate_sent' }); });
  afterEach(async () => {
    expect(logger.warn).not.toHaveBeenCalled();
    await conn('estimates').del(); await conn('leads').del(); jest.restoreAllMocks();
  });
  afterAll(async () => { await conn.raw('DROP SCHEMA ?? CASCADE', [schema]); await conn.destroy(); });

  const sent = (over = {}) => conn('estimates').insert({
    customer_email: 'sam@example.com', status: 'viewed', service_interest: 'Pest control and lawn care for $99 at 12 Palm St',
    monthly_total: 99, sent_at: '2026-12-21T17:00:00Z', expires_at: '2027-01-20T17:00:00Z', ...over,
  });
  const facts = (mail = email(), leadId = LEAD) => loadOpenLeadFacts(mail, { leadId, db: conn, now: NOW });

  test('names the services and the day it was sent, never what the lead typed', async () => {
    await sent();
    const text = await facts();
    expect(text).toMatch(/includes .*Pest Control/);
    expect(text).toContain('Lawn Care');
    expect(text).toMatch(/Dec(ember)? 21/);
    expect(text).toMatch(/open until \w+, \w+ \d+.*: they can approve it/);
    expect(text).not.toMatch(/\$|99|Palm St/);
  });

  const PRICE = { perApplication: [{ label: 'Lawn Care', cents: 6500, applications: 9 }], terms: { setupFee: { cents: 9900, prepayWaives: false }, prepayTotal: null } };

  test('one open estimate gives its own price and setup fee, in the page\'s words', async () => {
    const read = jest.spyOn(staffFacts, 'loadEstimateFacts').mockResolvedValue(PRICE);
    await sent();
    const text = await facts();
    expect(text).toContain('Your estimate lists Lawn Care at $65.00 per application, 9 applications a year.');
    expect(text).toContain('Your estimate lists a one-time setup fee of $99.00.');
    expect(read.mock.calls[0][1]).toMatchObject({ soleOpen: true });
  });

  test.each([
    ['two open estimates', {}],
    ['a price that cannot be read', null],
  ])('%s give no price', async (_label, second) => {
    const read = jest.spyOn(staffFacts, 'loadEstimateFacts').mockResolvedValue(second ? PRICE : null);
    await sent();
    if (second) await sent(second);
    const text = await facts();
    expect(text).toContain('never state or guess one');
    expect(text).not.toContain('$');
    expect(read).toHaveBeenCalledTimes(second ? 0 : 1);
  });

  test('an older open estimate behind three newer ones still stops the price', async () => {
    const read = jest.spyOn(staffFacts, 'loadEstimateFacts').mockResolvedValue(PRICE);
    await sent();
    for (const day of [18, 19]) await sent({ status: 'expired', sent_at: `2026-12-${day}T17:00:00Z` });
    await sent({ sent_at: '2026-12-10T17:00:00Z' });
    const text = await facts();
    expect(text).not.toContain('$');
    expect(text.match(/^- /gm)).toHaveLength(3);
    expect(read).not.toHaveBeenCalled();
  });

  test('an estimate past its date is marked expired', async () => {
    await sent({ expires_at: '2026-12-24T17:00:00Z' });
    expect(await facts()).toContain('EXPIRED');
  });

  test('an estimate tied to the lead by id counts when it names no address', async () => {
    await sent({ customer_email: null, estimate_data: { lead_id: LEAD } });
    expect(await facts()).toContain('ESTIMATE WE ALREADY SENT');
  });

  test.each([
    ['another person\'s address', { customer_email: 'pat@example.com', estimate_data: { lead_id: LEAD } }],
    ['another lead as well', { customer_email: null, estimate_data: { lead_id: LEAD, leadId: OTHER_LEAD } }],
    ['no send date', { sent_at: null }],
    ['a draft status', { status: 'draft' }],
  ])('an estimate with %s is left out', async (_label, over) => {
    await sent(over);
    expect(await facts()).toBe('');
  });

  test.each([
    ['fails authentication', { authentication_results: 'mx.google.com; dkim=fail; spf=fail' }],
    ['sends replies elsewhere', { reply_to: 'thief@example.net' }],
    ['is not the address on the lead', { from_address: 'other@example.com' }],
  ])('mail that %s gets no facts', async (_label, over) => {
    await sent();
    expect(await facts(email(over))).toBe('');
  });

  test('an email not joined to a lead finds the one open lead with its address, and none when two share it', async () => {
    await sent();
    expect(await facts(email(), null)).toContain('ESTIMATE WE ALREADY SENT');
    await conn('leads').insert({ id: OTHER_LEAD, email: 'sam@example.com', status: 'new' });
    expect(await facts(email(), null)).toBe('');
  });
});

test.each([
  ['a new inquiry', { tone: 'lead' }],
  ['a complaint', { tone: 'complaint' }],
  ['a customer request', { tone: 'service', customer: { id: 'c1' } }],
])('%s keeps its prompt as it was', async (_label, options) => {
  const prompt = { system: 'rules', text: 'mail' };
  expect(await withOpenLeadFacts(prompt, { email: email(), ...options })).toBe(prompt);
});
