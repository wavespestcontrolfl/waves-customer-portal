// CI's DB-gated pass runs this against PostgreSQL: who the reschedule-page follow-up alerts on, and the daily limit on
// the request box (services/reschedule-follow-up.js). Each test runs in a transaction that is rolled back. Synthetic data.
const SKIP = !process.env.DATABASE_URL;
const knex = require('knex');
const { randomUUID } = require('crypto');

let mockTrx;
jest.mock('../models/db', () => {
  const proxy = (...args) => mockTrx(...args);
  proxy.raw = (...args) => mockTrx.raw(...args);
  return proxy;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockRecord = jest.fn();
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: (...a) => mockRecord(...a) }));
const { customersWhoLeft, runRescheduleLeftSweep, recordRequest } = require('../services/reschedule-follow-up');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('reschedule page follow-up on PostgreSQL', () => {
  let pool;
  let customerId;
  let visitId;
  beforeAll(() => { pool = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(() => pool.destroy());
  beforeEach(async () => {
    mockRecord.mockReset().mockResolvedValue({ ok: true, channel: 'in_app' });
    mockTrx = await pool.transaction();
    customerId = randomUUID();
    visitId = randomUUID();
    await mockTrx('customers').insert({ id: customerId, first_name: 'Pat', last_name: 'Sample', phone: '+19415550177', active: true });
    await mockTrx('scheduled_services').insert({
      id: visitId, customer_id: customerId, service_type: 'Pest Control', status: 'confirmed', is_recurring: true,
      scheduled_date: mockTrx.raw("(now() AT TIME ZONE 'America/New_York')::date + 5"), window_start: '09:00', window_end: '10:00',
    });
  });
  afterEach(() => mockTrx.rollback());

  const opened = (ago) => mockTrx('customer_page_views').insert({
    customer_id: customerId, page: 'reschedule', subject_type: 'scheduled_service', subject_id: visitId, viewed_at: mockTrx.raw(`now() - interval '${ago}'`),
  });
  const moved = (by) => mockTrx('reschedule_log').insert({
    scheduled_service_id: visitId, customer_id: customerId, initiated_by: by, reason_code: 'customer_request',
    original_date: '2026-01-05', new_date: '2026-01-06', created_at: mockTrx.raw("now() - interval '1 hour'"),
  });
  const alerted = (kind) => mockTrx('notifications').insert({
    recipient_type: 'admin', category: 'ops', title: 'x', body: 'x', metadata: JSON.stringify({ ownerAlert: kind, subject: { type: 'visit', id: visitId } }),
  });
  const left = async () => (await customersWhoLeft()).filter((v) => v.id === visitId).length;

  test('alerts once the customer has been gone 2 hours, with the visit still on the schedule', async () => {
    await opened('3 hours');
    expect(await left()).toBe(1);
    await runRescheduleLeftSweep();
    const call = mockRecord.mock.calls.find(([, f]) => f.subject.id === visitId);
    expect(call[0]).toBe('reschedule-left');
    expect(call[1].text).toMatch(/Pat Sample[\s\S]*Pest Control[\s\S]*at 9:00 AM/);
  });

  test.each([
    ['opened less than 2 hours ago', () => opened('1 hour')],
    ['came back within 2 hours', async () => { await opened('5 hours'); await opened('30 minutes'); }],
    ['opened more than a day ago', () => opened('30 hours')],
    ['moved it online', async () => { await opened('3 hours'); await moved('customer_self_serve'); }],
    ...['admin', 'admin_ib', 'admin_bulk', 'tech'].map((by) => [`was moved by the office (${by})`, async () => { await opened('3 hours'); await moved(by); }]),
    ['was already alerted on', async () => { await opened('3 hours'); await alerted('reschedule-left'); }],
    ['already wrote to the office', async () => { await opened('3 hours'); await alerted('reschedule-request'); }],
    ['has no plan', async () => { await opened('3 hours'); await mockTrx('scheduled_services').where({ id: visitId }).update({ is_recurring: false }); }],
    ['has a cancelled visit', async () => { await opened('3 hours'); await mockTrx('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' }); }],
    ['has a visit in the past', async () => { await opened('3 hours'); await mockTrx('scheduled_services').where({ id: visitId }).update({ scheduled_date: '2026-01-05' }); }],
    ['is no longer active', async () => { await opened('3 hours'); await mockTrx('customers').where({ id: customerId }).update({ active: false }); }],
  ])('no alert when the customer %s', async (_label, arrange) => {
    await arrange();
    expect(await left()).toBe(0);
  });

  test('an alert from more than a week ago, already handled, does not silence a new one', async () => {
    await opened('3 hours');
    await alerted('reschedule-left');
    await mockTrx('notifications').whereRaw("metadata->'subject'->>'id' = ?", [visitId]).update({ created_at: mockTrx.raw("now() - interval '8 days'") });
    expect(await left()).toBe(1);
    await runRescheduleLeftSweep();
    expect(mockRecord.mock.calls.find(([, f]) => f.subject.id === visitId)[1].dedupeKey).toMatch(/:\d{4}-\d{2}-\d{2}$/);
  });

  test('the same words are one alert on a quick retry and a new alert later', async () => {
    const svc = { id: visitId, customer_id: customerId, scheduled_date: '2026-12-30' };
    const at = new Date('2026-12-21T15:00:00Z').getTime();
    const clock = jest.spyOn(Date, 'now');
    for (const later of [0, 60 * 1000, 60 * 60 * 1000]) { clock.mockReturnValue(at + later); await recordRequest(svc, 'call me'); }
    clock.mockRestore();
    const [first, retry, later] = mockRecord.mock.calls.map(([, f]) => f.dedupeKey);
    expect(retry).toBe(first);
    expect(later).not.toBe(first);
  });

  test('a move by the overnight planner is not an answer to the customer', async () => {
    await opened('3 hours');
    await moved('auto_dispatch');
    expect(await left()).toBe(1);
  });

  test('the request box takes three messages a day for a visit, then points to the phone', async () => {
    const svc = { id: visitId, customer_id: customerId, cust_first_name: 'Pat', service_type: 'Pest Control', scheduled_date: '2026-12-30', window_start: '09:00' };
    for (let i = 0; i < 3; i += 1) { expect(await recordRequest(svc, `message ${i}`)).toEqual({ ok: true }); await alerted('reschedule-request'); }
    expect(await recordRequest(svc, 'one more')).toMatchObject({ ok: false, status: 429 });
    expect(mockRecord).toHaveBeenCalledTimes(3);
    expect(new Set(mockRecord.mock.calls.map(([, f]) => f.dedupeKey)).size).toBe(3);
  });

  test('a message the office did not get is never reported as sent', async () => {
    mockRecord.mockResolvedValue({ ok: false, error: 'x' });
    const svc = { id: visitId, customer_id: customerId, scheduled_date: '2026-12-30' };
    expect(await recordRequest(svc, 'hello')).toMatchObject({ ok: false, status: 503 });
  });
});
