const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/twilio-numbers', () => ({ isInternalNumber: () => false, isOwnedNumber: () => false }));
const { _test: { findReusableCallLead, extractedNameMatchesCustomer, leadPrimaryService, repeatCallLeadId } } = require('../services/call-recording-processor');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('caller identity lookup on PostgreSQL', () => {
  let database; let trx;
  const phone = '+19415550101';
  beforeAll(() => { database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  beforeEach(async () => {
    trx = await database.transaction();
    await trx.raw('CREATE TEMP TABLE leads ON COMMIT DROP AS SELECT * FROM public.leads WITH NO DATA');
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });
  const lead = (first_name, minutesAgo, extra = {}) => ({ id: randomUUID(), first_name, last_name: 'Example', phone,
    status: 'new', created_at: new Date(Date.now() - minutesAgo * 60000), ...extra });
  const lookup = (firstName, extra = {}) => findReusableCallLead(trx, { phone, firstName, lastName: 'Example', workableUnnamedLead: true, ...extra });

  test('a matching older spelling is eligible behind a conflicting newest lead', async () => {
    const older = lead('Jason', 10);
    await trx('leads').insert([older, lead('Aisha', 1)]);
    const result = await lookup('Jayson');
    expect(result.lead?.id).toBe(older.id);
    expect(extractedNameMatchesCustomer({ first_name: 'Jayson', last_name: 'Example' }, result.lead)).toBe(true);
  });
  test('an internal insertion leaves distinct shared-phone callers separate', async () => {
    const other = lead('Alisha', 1);
    await trx('leads').insert(other);
    expect(await lookup('Aisha')).toMatchObject({ lead: null, phoneNameConflictLeadId: other.id });
    expect(extractedNameMatchesCustomer({ first_name: 'Aisha', last_name: 'Example' }, other)).toBe(false);
  });
  test('a voicemail lead is reused when the callback transcript spells the first name with the other letter', async () => {
    const voicemail = lead('Erik', 10);
    await trx('leads').insert([voicemail, lead('Aisha', 1)]);
    const result = await lookup('Eric');
    expect(result).toMatchObject({ matchedVia: 'phone' });
    expect(result.lead?.id).toBe(voicemail.id);
    expect(extractedNameMatchesCustomer({ first_name: 'Eric', last_name: 'Example' }, result.lead)).toBe(true);
  });
  test('a listed pair leaves a different name on the same phone and surname separate', async () => {
    const other = lead('Erica', 1);
    await trx('leads').insert(other);
    expect(await lookup('Erik')).toMatchObject({ lead: null, phoneNameConflictLeadId: other.id });
  });
  describe('a repeat call heard with another surname (owner 2026-12-30)', () => {
    const roach = 'Cockroach Treatment Service';
    const open = (extra = {}) => lead('Nora', 6, { last_name: 'Dell', status: 'contacted', service_interest: roach, ...extra });
    const again = (extra = {}) => lookup('Nora', { lastName: 'Tell', service: roach, ...extra });
    test.each([
      ['the same service', {}],
      ['the same first service with another added', { service_interest: `${roach} + Lawn Care Service` }],
    ])('joins the open lead for %s', async (_name, extra) => {
      const first = open(extra);
      await trx('leads').insert(first);
      expect(await again()).toMatchObject({ lead: { id: first.id, last_name: 'Dell' }, matchedVia: 'phone' });
    });
    test.each([
      ['another service', { service_interest: 'Lawn Care Service' }],
      ['no service on the lead', { service_interest: null }],
      ['another first name', { first_name: 'Marco' }],
      ['a won lead', { status: 'won', converted_at: new Date() }],
      ['a lost lead', { status: 'lost' }],
      ['another customer', { customer_id: randomUUID() }],
    ])('stays separate for %s', async (_name, extra) => {
      await trx('leads').insert(open(extra));
      expect((await again({ workableUnnamedLead: false, customerId: randomUUID() })).lead).toBeNull();
    });
    test('stays separate when the call names no service', async () => {
      await trx('leads').insert(open());
      expect((await again({ service: null })).lead).toBeNull();
    });
    test('stays separate when two open leads both fit', async () => {
      await trx('leads').insert([open(), open({ last_name: 'Cruz' })]);
      expect((await again()).lead).toBeNull();
    });
    test('an exact surname still wins over a newer respelled one', async () => {
      const exact = lead('Nora', 60, { last_name: 'Tell', service_interest: roach });
      await trx('leads').insert([exact, open()]);
      expect((await again()).lead?.id).toBe(exact.id);
    });
    test('asked again before the write, a second open lead for that first name ends the match', async () => {
      const first = open();
      const ask = () => repeatCallLeadId(trx, { phone, firstName: 'Nora', lastName: 'Tell', service: roach });
      await trx('leads').insert(first);
      expect(await ask()).toBe(first.id);
      await trx('leads').insert(open({ last_name: 'Cruz' }));
      expect(await ask()).toBeNull();
    });
    test('a catalog name with a plus sign is one service, not its first word', async () => {
      const first = open({ service_interest: 'Lawn + Tree & Shrub' });
      await trx('leads').insert(first);
      expect((await again({ service: 'Lawn' })).lead).toBeNull();
      expect((await again({ service: 'Lawn + Tree & Shrub' })).lead?.id).toBe(first.id);
    });
    test('the service compared is the one the lead writer saves, not the coarse category', async () => {
      const service = leadPrimaryService({ matched_service: 'Rodent Control' }, { service_request: { primary_service_category: 'exclusion' } });
      expect(service).toBe('Rodent Exclusion');
      const first = open({ service_interest: service });
      await trx('leads').insert(first);
      expect((await again({ service })).lead?.id).toBe(first.id);
      expect((await again({ service: 'Rodent Control' })).lead).toBeNull();
    });
  });
  test('spelling support cannot override surname or ownership conflicts', async () => {
    await trx('leads').insert([lead('Jason', 1, { last_name: 'Different' }), lead('Jason', 5, { customer_id: randomUUID() })]);
    expect((await lookup('Jayson', { unclaimedOnly: true })).lead).toBeNull();
  });
});
