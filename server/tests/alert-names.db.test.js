// Who an alert names, on real Postgres: one person on file for the number, else the number. Made-up people; all rolls back.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('node:crypto');

let mockTrx;
jest.mock('../models/db', () => new Proxy((...args) => mockTrx(...args), {
  get(_target, key) {
    const value = mockTrx?.[key];
    return typeof value === 'function' ? value.bind(mockTrx) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

(SKIP ? describe.skip : describe)('the caller an office call alert names (live Postgres)', () => {
  const { resolveCallerLabel } = require('../services/live-call-early-summary');
  const PHONE = '+15555550142';
  let database;
  const customer = (first_name, row) => mockTrx('customers').insert({ id: randomUUID(), first_name, last_name: 'Fixture', active: true, phone: '+15555550143', ...row });
  const label = (from_phone = PHONE) => resolveCallerLabel({ from_phone });

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => { mockTrx = await database.transaction(); });
  afterEach(() => mockTrx.rollback());
  afterAll(() => database.destroy());

  test('a waiting text names its customer', async () => {
    const id = randomUUID();
    await customer('J.', { id, phone: PHONE });
    const sentAt = new Date('2026-12-15T15:00:00Z');
    await mockTrx('sms_log').insert({ id: randomUUID(), customer_id: id, direction: 'outbound', from_phone: '+15555550190', to_phone: PHONE, message_body: 'Checking on it now.', message_type: 'ai_approved', status: 'delivered', created_at: sentAt });
    const raiseAlert = jest.fn();
    await require('../services/sms-stall-tracker').notifyOverdueStallThreads({ conn: mockTrx, now: new Date(sentAt.getTime() + 3 * 3600000), raiseAlert });
    expect(raiseAlert.mock.calls.filter(([, , opts]) => opts.customerId === id).map(([, spec]) => spec.action)).toEqual(['text J Fixture back']);
  });
  test('a number nobody has is its last four digits; no number at all is a new caller', async () => {
    expect(await label()).toBe('caller ***0142');
    expect(await label(null)).toBe('new caller');
  });
  test('a lead on the number is named', async () => {
    await mockTrx('leads').insert({ id: randomUUID(), first_name: 'Lee', last_name: 'Fixture', phone: PHONE, status: 'new' });
    expect(await label()).toBe('Lee Fixture');
  });
  test('a customer is named, by a second number too', async () => {
    await customer('Ann', { secondary_phone: PHONE });
    expect(await label()).toBe('Ann Fixture');
  });
  test("a number two customers share, as one's second number, names neither", async () => {
    await customer('Ann', { secondary_phone: PHONE });
    await customer('Bob', { phone: PHONE });
    expect(await label()).toBe('caller ***0142');
  });
});
