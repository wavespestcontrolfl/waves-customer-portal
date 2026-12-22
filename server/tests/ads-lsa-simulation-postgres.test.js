/**
 * The SQL texts of the LSA simulation on a real PostgreSQL: who is a new caller, who became a customer, which Local
 * Services leads cost money, and how many stops Matt's weeks hold. Invented rows only, in a throwaway schema.
 * Self-skips without REPAIR_TEST_DATABASE_URL (a local waves_test database; CI sets it).
 */
jest.mock('../models/db', () => jest.fn());

const knexLib = require('knex');
const { randomUUID } = require('crypto');
const { VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE } = require('../services/voice-agent/relay-protocol');
const { CALLERS_SQL, REAL_SQL, mattSql, toCaller } = require('../services/ads/lsa-simulation');

const describeOrSkip = process.env.REPAIR_TEST_DATABASE_URL ? describe : describe.skip;
const schema = `lsa_simulation_${randomUUID().replace(/-/g, '')}`;
let db;

const TABLES = {
  call_log: 'direction varchar, from_phone varchar, created_at timestamptz, answered_by varchar, duration_seconds int, source varchar',
  customers: 'phone varchar, created_at timestamptz',
  leads: 'phone varchar, created_at timestamptz, deleted_at timestamptz, status varchar, service_interest varchar, customer_id uuid',
  scheduled_services: 'customer_id uuid, visit_id uuid, status text, scheduled_date date, window_start time, estimated_price numeric, customer_pick_by date, recurring_dispatch_due_date date, track_state text, held_at timestamptz',
  invoices: 'customer_id uuid, status varchar, created_at timestamptz, total numeric',
  lsa_leads: 'account_id text, call_log_id uuid, lead_id uuid, lead_type text, charged boolean, credit_state text, lead_created_at timestamptz',
};
const add = async (table, row) => { const id = randomUUID(); await db(table).insert({ id, ...row }); return id; };

const AT = '2026-12-01T15:05:00Z'; // 10:05 AM in Florida
const call = (from_phone, over = {}) => add('call_log', { direction: 'inbound', from_phone, created_at: AT, answered_by: 'human', duration_seconds: 90, ...over });
// One new caller with a lead, its visits and its invoices. Gives the lead id.
async function person(phone, { status = 'won', visits = [], invoices = [], interest = 'Pest control' } = {}) {
  const customer_id = randomUUID();
  await call(phone);
  for (const [scheduled_date, visitStatus, estimated_price, track_state] of visits) await add('scheduled_services', { customer_id, scheduled_date, status: visitStatus, estimated_price, track_state });
  for (const [invoiceStatus, total] of invoices) await add('invoices', { customer_id, status: invoiceStatus, total, created_at: '2026-12-02T15:00:00Z' });
  return add('leads', { phone, status, customer_id, service_interest: interest, created_at: '2026-12-01T15:08:00Z' });
}
const callers = async () => (await db.raw(CALLERS_SQL, { since: '2026-11-01T00:00:00Z' })).rows.map(toCaller);
const oneCaller = async (phone, person_) => { await person(phone, person_); const rows = await callers(); expect(rows).toHaveLength(1); return rows[0]; };

describeOrSkip('lsa simulation SQL (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.REPAIR_TEST_DATABASE_URL);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname !== '/waves_test') throw new Error('This test requires a local waves_test database');
    db = knexLib({ client: 'pg', connection: url.toString(), searchPath: [schema], pool: { min: 0, max: 2 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    for (const [table, columns] of Object.entries(TABLES)) await db.raw(`CREATE TABLE ${table} (id uuid PRIMARY KEY, ${columns})`);
  });
  afterEach(async () => { await db.raw(`TRUNCATE ${Object.keys(TABLES).join(', ')}`); });
  afterAll(async () => { if (db) { await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]); await db.destroy(); } });

  test('a new caller is the first call of a number that was no customer yet', async () => {
    await call('+19415550101');
    await call('(941) 555-0101', { created_at: '2026-12-01T16:00:00Z' }); // the same number again
    await call('+19415550102');
    await add('customers', { phone: '941-555-0102', created_at: '2026-11-01T00:00:00Z' }); // a customer before the call
    await call('+19415550103', { answered_by: 'voicemail', duration_seconds: 31, created_at: '2026-12-01T15:07:00Z' });
    await add('customers', { phone: '9415550103', created_at: '2026-12-01T15:09:00Z' }); // became a customer after the call
    await call('+19415550104', { direction: 'outbound' });
    await call('+19415550105', { answered_by: 'ai_agent' });
    const rows = await callers();
    expect(rows.map((r) => [r.date, r.hour, r.minute, r.answered, r.seconds])).toEqual([['2026-12-01', 10, 5, true, 90], ['2026-12-01', 10, 7, false, 31]]);
    expect(rows.every((r) => r.pick >= 0 && r.pick < 1 && r.pick2 >= 0 && r.pick2 < 1)).toBe(true);
  });

  test('a test call to the voice assistant and a call of a technician to it are no new callers, and hide no later real call', async () => {
    for (const source of [VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE]) {
      await call('+19415550120', { source });
      await call('+19415550121', { source, created_at: '2026-12-01T14:00:00Z' });
    }
    await call('+19415550121', { source: 'website', created_at: '2026-12-01T16:00:00Z' });
    expect((await callers()).map((r) => [r.hour, r.minute])).toEqual([[11, 0]]);
  });

  test('a call that came from the real ad is no stand-in, and a duplicate or deleted lead is no lead', async () => {
    const paidCall = await call('+19415550106');
    await add('lsa_leads', { call_log_id: paidCall, charged: true, lead_created_at: AT });
    await call('+19415550107');
    await add('leads', { phone: '9415550107', status: 'duplicate', created_at: AT });
    await add('leads', { phone: '9415550107', status: 'won', created_at: AT, deleted_at: AT });
    expect((await callers()).map((r) => [r.lead, r.won])).toEqual([[false, false]]);
  });

  test.each([
    ['a visit that stands', { visits: [['2026-12-03', 'confirmed', 120]] }, true, 120],
    ['only cancelled visits and nothing paid', { visits: [['2026-12-03', 'cancelled', 120], ['2026-12-05', 'no_show', 120]] }, false, 0],
    ['only skipped and rescheduled visits', { visits: [['2026-12-03', 'skipped', 120], ['2026-12-05', 'rescheduled', 120]] }, false, 0],
    ['a rescheduled visit, then the new one', { visits: [['2026-12-03', 'rescheduled', 120], ['2026-12-10', 'pending', 90]] }, true, 90],
    ['only a paid invoice', { invoices: [['paid', 75]] }, true, 75],
    ['only an unpaid invoice', { invoices: [['sent', 75]] }, false, 0],
    ['a free check first, then a visit with a price', { visits: [['2026-12-03', 'completed', 0], ['2026-12-10', 'pending', 89.5]] }, true, 89.5],
    ['two services on the first day', { visits: [['2026-12-03', 'pending', 60], ['2026-12-03', 'pending', 40], ['2026-12-20', 'pending', 500]] }, true, 100],
    ['only a visit from before the call', { visits: [['2026-11-20', 'completed', 120]] }, false, 0],
    ['only a visit cancelled in the tracker', { visits: [['2026-12-03', 'confirmed', 120, 'cancelled']] }, false, 0],
    ['a visit, but the lead was lost', { status: 'lost', visits: [['2026-12-03', 'confirmed', 120]] }, false, 0],
  ])('customer or not: %s', async (_name, person_, won, firstSale) => {
    expect(await oneCaller('+19415550108', person_)).toMatchObject({ lead: true, won, firstSale });
  });

  test.each([['Lawn care', true], ['Lawn care and pest control', false], ['Pest control', false]])('%s has the lawn price: %s', async (interest, lawn) => {
    expect((await oneCaller('+19415550109', { interest })).lawn).toBe(lawn);
  });

  test("Matt's weeks: one stop is one visit, Monday to Thursday, and a cancelled one does not count", async () => {
    const [ann, ben, visit_id] = [randomUUID(), randomUUID(), randomUUID()];
    const stop = (scheduled_date, customer_id, over = {}) => add('scheduled_services', { scheduled_date, customer_id, status: 'confirmed', window_start: '09:00', ...over });
    await stop('2027-01-18', ann, { visit_id });
    await stop('2027-01-18', ann, { visit_id, window_start: '09:30' }); // a second service of the same visit
    await stop('2027-01-18', ben);
    await stop('2027-01-18', ben); // two services at the same time without a visit id
    await stop('2027-01-18', ben, { window_start: '14:00' }); // the same customer again in the afternoon
    await stop('2027-01-21', ann, { status: 'completed' });
    for (const status of ['cancelled', 'skipped', 'no_show', 'rescheduled']) await stop('2027-01-20', ann, { status });
    await stop('2027-01-22', ann); // a Friday
    await stop('2027-01-20', null); // a held time without a customer
    await stop('2027-01-25', ann, { window_start: null });
    await stop('2027-01-25', ben, { window_start: null }); // two customers without a time are two stops
    await stop('2027-02-22', ann); // after the last week
    await stop('2027-01-19', ann, { window_start: null, recurring_dispatch_due_date: '2027-01-19' }); // no place on the calendar yet
    await stop('2027-01-19', ann, { window_start: null, customer_pick_by: '2027-01-19' }); // the customer still picks a time
    await stop('2027-01-19', ann, { track_state: 'cancelled' });
    await stop('2027-01-26', ann, { recurring_dispatch_due_date: '2027-01-26' }); // has its time
    const { rows } = await db.raw(mattSql(), { from: '2027-01-18', to: '2027-02-21' });
    expect(rows.sort((a, b) => a.week.localeCompare(b.week))).toEqual([{ week: '2027-01-18', booked: 4 }, { week: '2027-01-25', booked: 3 }]);
  });

  test("a visit on hold takes no place in Matt's week while holds are on", async () => {
    const gate = process.env.GATE_VISIT_HOLD;
    const stop = (over = {}) => add('scheduled_services', { scheduled_date: '2027-01-18', customer_id: randomUUID(), status: 'confirmed', window_start: '09:00', ...over });
    await stop();
    await stop({ held_at: AT });
    const booked = async (value) => { process.env.GATE_VISIT_HOLD = value; return (await db.raw(mattSql(), { from: '2027-01-18', to: '2027-01-24' })).rows[0].booked; };
    try {
      expect([await booked('true'), await booked('false')]).toEqual([1, 2]);
    } finally {
      if (gate === undefined) delete process.env.GATE_VISIT_HOLD; else process.env.GATE_VISIT_HOLD = gate;
    }
  });

  test('the real ad: a customer from before the call is a paid call, but no new customer', async () => {
    const paidLead = async (phone, created_at) => {
      const lead_id = await person(phone, { visits: [['2027-01-05', 'pending', 150]] });
      const { customer_id } = await db('leads').where({ id: lead_id }).first();
      await db('customers').insert({ id: customer_id, phone, created_at });
      await add('lsa_leads', { account_id: '1', lead_type: 'calls', charged: true, lead_id, lead_created_at: '2026-12-28T15:12:00Z' });
    };
    await paidLead('+19415550130', '2026-06-01T15:00:00Z');
    await paidLead('+19415550131', '2026-12-28T15:20:00Z'); // became a customer after the call
    const { rows } = await db.raw(REAL_SQL, { account: '1', start: '2026-12-28', end: '2027-01-10' });
    expect(rows.map((r) => r.won).sort()).toEqual([false, true]);
  });

  test('the real ad: only phone leads that cost money, by the Florida date, with the match to our call', async () => {
    const lead_id = await person('+19415550110', { visits: [['2027-01-05', 'pending', 150]] });
    const missed = await call('+19415550111', { answered_by: 'missed' });
    const lead = (lead_created_at, over = {}) => add('lsa_leads', { account_id: '1', lead_type: 'calls', charged: true, lead_created_at, ...over });
    for (const lead_type of ['messages', 'bookings']) await lead('2026-12-28T16:00:00Z', { lead_type });
    await lead('2026-12-28T04:30:00Z'); // still Dec 27 in Florida
    await lead('2026-12-28T15:12:00Z', { lead_id });
    await lead('2026-12-29T15:00:00Z', { charged: false });
    await lead('2026-12-29T16:00:00Z', { account_id: '2' }); // kept from an earlier account
    await lead('2026-12-30T15:00:00Z', { credit_state: 'CREDITED' });
    await lead('2027-01-11T04:30:00Z', { call_log_id: missed, credit_state: 'PENDING' }); // still Jan 10 in Florida
    const { rows } = await db.raw(REAL_SQL, { account: '1', start: '2026-12-28', end: '2027-01-10' });
    expect(rows.map((r) => [r.date, r.hour, r.minute, r.answered, r.won, Number(r.first_sale)])).toEqual([
      ['2026-12-28', 10, 12, null, true, 150],
      ['2027-01-10', 23, 30, false, false, 0],
    ]);
    expect(rows.map((r) => r.customer_id)).toEqual([(await db('leads').where({ id: lead_id }).first()).customer_id, null]); // to count a customer once
  });
});
