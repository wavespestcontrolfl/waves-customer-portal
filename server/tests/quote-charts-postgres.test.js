// Real migrated PostgreSQL, synthetic records, rolled back after every test.
// The Dashboard tab in Quotes: every chart follows the period, on Eastern days, and nobody is counted twice.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.SPEED_TO_LEAD_FRESH_START = ''; // no start date: the made-up year is long before it
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');

postgres('Quotes charts against migrated PostgreSQL', () => {
  // A year no migration seed writes leads or estimates in.
  const NOW = new Date('2003-06-20T16:00:00Z');
  let database;
  let trx;
  let charts;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (!local || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    require('../models/db').connection = database;
    charts = require('../services/quote-charts');
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  let phones = 1000;
  const lead = (first_contact_at, response_time_minutes, status = 'contacted', fields = {}) => ({
    id: randomUUID(), first_name: 'Synthetic', last_name: 'Fixture', phone: `+1202555${phones++}`, first_contact_at, response_time_minutes, status, ...fields,
  });
  const estimate = (status, fields) => ({
    id: randomUUID(), token: randomUUID(), customer_name: 'Synthetic Fixture', status, monthly_total: 10, onetime_total: 30, service_interest: 'Lawn Care',
    created_at: '2003-05-01T15:00:00Z', updated_at: '2003-05-01T15:00:00Z', sent_at: '2003-05-02T15:00:00Z', ...fields,
  });
  const [testFirst, ...testLast] = INTERNAL_TEST_CUSTOMERS[0].split(' ');
  const testPerson = { first_name: testFirst, last_name: testLast.join(' ') };

  const APP_ONLY = lead('2003-06-05T14:00:00Z', 1);

  // A text one of us typed to a lead, so many minutes after they asked.
  const typed = (to, minutes, fields = {}) => ({
    id: randomUUID(), direction: 'outbound', to_phone: to.phone, from_phone: '+12025550999', message_type: 'manual', status: 'delivered', message_body: 'Synthetic',
    metadata: JSON.stringify({ human_authored: true }), created_at: new Date(new Date(to.first_contact_at).getTime() + minutes * 60000), ...fields,
  });

  test('first answer: the usual wait of each month from the records, on Eastern days, never from the stamp, without spam or test records', async () => {
    const [ten, fifteen, long, may] = [lead('2003-06-02T15:00:00Z', 1, 'won'), lead('2003-06-03T15:00:00Z', 1), lead('2003-06-04T15:00:00Z', 1, 'won'), lead('2003-06-01T03:00:00Z', 1)];
    const [spam, tester] = [lead('2003-06-06T15:00:00Z', 1, 'spam'), lead('2003-06-06T15:00:00Z', 1, 'won', testPerson)];
    await trx('leads').insert([
      ten, fifteen, long,
      // Stamped as answered in a minute, but only the app wrote to them; and one nobody wrote to.
      APP_ONLY, lead('2003-06-05T15:00:00Z', null, 'new'),
      // 11 PM ET on May 31 is June in UTC and must stay in May.
      may, spam, tester, lead('2002-12-31T15:00:00Z', 1, 'won'),
    ]);
    await trx('sms_log').insert([
      typed(ten, 4), typed(fifteen, 15), typed(long, 200), typed(may, 5000), typed(spam, 1), typed(tester, 1),
      typed(APP_ONLY, 1, { message_type: 'auto_reply', metadata: '{}' }),
    ]);
    const { buckets, unit, unfinished, steps, speed } = await charts.quoteCharts('6m', NOW);
    expect([unit, unfinished, buckets.length, buckets[0].start]).toEqual(['month', true, 6, '2003-01-01']);
    expect(buckets.slice(-2).map((b) => b.speed)).toEqual([{ minutes: 5000, people: 1 }, { minutes: 15, people: 5 }]);
    expect(speed).toMatchObject({ people: 6, real: { live: 0, five: 1, hour: 1, day: 1, later: 1, none: 2, unclear: 0 } });
    expect(steps).toEqual({ asked: 6, contacted: 4, sent: 2, opened: 2, won: 2 });
  });

  test('won and lost: each decided estimate once, one booked another way as won without dollars', async () => {
    await trx('estimates').insert([
      estimate('accepted', { accepted_at: '2003-06-03T15:00:00Z' }), estimate('accepted', { accepted_at: '2003-06-04T15:00:00Z', archived_at: '2003-06-05T15:00:00Z' }),
      estimate('expired', { expires_at: '2003-06-05T15:00:00Z' }), estimate('expired', { expires_at: '2003-06-06T15:00:00Z', disposition: 'converted_other_path' }),
      estimate('declined', { declined_at: '2003-05-31T15:00:00Z' }), estimate('expired', { expires_at: '2003-06-30T15:00:00Z' }),
      estimate('accepted', { accepted_at: '2003-06-04T15:00:00Z', customer_name: INTERNAL_TEST_CUSTOMERS[0] }), estimate('draft', {}),
    ]);
    const { buckets, services } = await charts.quoteCharts('6m', NOW);
    expect(buckets.slice(-2).map(({ won, lost }) => [won, lost])).toEqual([
      [{ count: 0, value: 0 }, { count: 1, value: 150 }], [{ count: 2, value: 150 }, { count: 1, value: 150 }],
    ]);
    expect(services).toEqual([{ key: 'lawn', label: expect.any(String), won: 2, total: 4, winRatePct: 50 }]);
    const month = await charts.quoteCharts('month', NOW);
    expect(month.buckets.map((b) => b.won.count + b.lost.count)).toEqual([3, 0, 0]);
    expect(month.services).toMatchObject([{ won: 2, total: 3 }]);
  });

  test('won and lost: a draft nobody sent and a request that was no real one are neither, also on the Dashboard', async () => {
    const lostIn = (fields) => estimate('expired', { expires_at: '2003-06-05T15:00:00Z', ...fields });
    await trx('estimates').insert([
      lostIn(), lostIn({ sent_at: null }), lostIn({ sent_at: null, disposition: 'expired_unsent' }), lostIn({ disposition: 'invalid_lead' }),
      estimate('declined', { declined_at: '2003-06-05T15:00:00Z', disposition: 'converted_other_path' }), estimate('accepted', { accepted_at: '2003-06-05T15:00:00Z', sent_at: null }),
    ]);
    const { buckets } = await charts.quoteCharts('6m', NOW);
    expect(buckets.at(-1)).toMatchObject({ won: { count: 1, value: 150 }, lost: { count: 1, value: 150 } });
    expect(charts.wonAndLost(await charts.decidedEstimates('2003-06-01', '2003-06-20'))).toEqual({ won: { count: 1, value: 150 }, lost: { count: 1, value: 150 } });
  });

  test('steps: a step never holds more people than the one above it', async () => {
    const [sent, opened, self] = [estimate('sent'), estimate('viewed', { viewed_at: '2003-06-05T15:00:00Z' }), estimate('expired', { expires_at: '2003-06-10T15:00:00Z', disposition: 'converted_other_path', sent_at: null })];
    await trx('estimates').insert([sent, opened, self]);
    const spoken = lead('2003-06-02T15:00:00Z', null);
    await trx('leads').insert([
      lead('2003-06-02T15:00:00Z', null, 'new'), spoken, lead('2003-06-02T15:00:00Z', null, 'contacted', { estimate_id: sent.id }),
      // Nobody answered on record, yet they opened it, and one booked by phone.
      lead('2003-06-02T15:00:00Z', null, 'new', { estimate_id: opened.id }), lead('2003-06-02T15:00:00Z', null, 'new', { estimate_id: self.id }),
    ]);
    await trx('sms_log').insert(typed(spoken, 5));
    expect((await charts.quoteCharts('30d', NOW)).steps).toEqual({ asked: 5, contacted: 4, sent: 3, opened: 2, won: 1 });
  });

  test('steps and lost reasons: someone who asks twice is one person, on the day they first asked', async () => {
    const [ann, bea, cal, dee] = ['+12025550001', '+12025550002', '+12025550003', '+12025550004'].map((phone) => ({ phone }));
    await trx('leads').insert([
      lead('2003-06-02T15:00:00Z', 5, 'won', ann), lead('2003-06-03T15:00:00Z', 5, 'contacted', ann),
      lead('2003-06-02T15:00:00Z', 5, 'lost', { ...bea, lost_reason: 'price' }), lead('2003-06-04T15:00:00Z', 5, 'lost', { ...bea, lost_reason: 'diy' }),
      // Asked again and still talking, so not lost.
      lead('2003-06-02T15:00:00Z', 5, 'lost', { ...cal, lost_reason: 'price' }), lead('2003-06-05T15:00:00Z', 5, 'contacted', cal),
      // First asked in April.
      lead('2003-04-02T15:00:00Z', 5, 'contacted', dee), lead('2003-06-05T15:00:00Z', 5, 'won', dee),
    ]);
    const month = await charts.quoteCharts('month', NOW);
    expect(month.steps).toEqual({ asked: 3, contacted: 1, sent: 1, opened: 1, won: 1 }); // a stamp alone is no contact
    expect(month.lostReasons).toEqual([{ reason: 'diy', count: 1 }]);
    expect(month.speed).toMatchObject({ people: 4, real: { booked: 2, none: 2 } });
    expect((await charts.quoteCharts('6m', NOW)).steps).toMatchObject({ asked: 4, won: 2 });
  });

  test('lost reasons: a lost lead counts only when it has no estimate, and one reason is one row', async () => {
    const lost = estimate('declined', { declined_at: '2003-06-10T15:00:00Z', disposition: 'declined_price' });
    await trx('estimates').insert([lost, estimate('expired', { expires_at: '2003-06-11T15:00:00Z', disposition: 'invalid_lead' })]);
    await trx('leads').insert([
      lead('2003-06-02T15:00:00Z', 5, 'lost', { lost_reason: 'price', estimate_id: lost.id }), lead('2003-06-02T15:00:00Z', 5, 'lost', { lost_reason: 'price' }),
      lead('2003-06-02T15:00:00Z', 5, 'unresponsive', { lost_reason: 'no_response' }), lead('2003-06-02T15:00:00Z', 5, 'lost'),
      lead('2003-06-02T15:00:00Z', 5, 'lost', { lost_reason: 'price', ...testPerson }),
    ]);
    const { lostReasons } = await charts.quoteCharts('month', NOW);
    expect(lostReasons[0]).toEqual({ reason: 'price', count: 2 });
    expect(lostReasons).toHaveLength(3);
    expect(lostReasons).toEqual(expect.arrayContaining([{ reason: 'no_response', count: 1 }, { reason: 'none', count: 1 }]));
    // The Intelligence Bar's answer to "why are we losing leads?" is these same rows.
    expect(await charts.lostReasonsBetween({ from: new Date('2003-06-01T04:00:00Z'), before: new Date('2003-06-21T04:00:00Z') })).toEqual(lostReasons);
  });
});
