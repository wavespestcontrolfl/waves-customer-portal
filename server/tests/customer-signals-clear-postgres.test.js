/**
 * Customer health marks (customer_signals) against REAL Postgres: a mark counts only while it is still true.
 * detectSignals opens a mark when its rule finds something and clears it when the rule no longer does, so an old text or
 * a long-paid bill never keeps a customer on the "may cancel" list.
 *
 * Runs in the DB-gated CI step (DATABASE_URL on the migrated waves_test database) or a local scratch Postgres; it skips
 * without one. Fixtures are fictitious. Every row it makes is removed in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(60000);

const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days) => new Date(Date.now() - days * DAY);

postgres('customer health marks clear when they are over (real Postgres)', () => {
  let db;
  let detector;
  let health;
  const customerIds = [];

  async function makeCustomer() {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture', phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    customerIds.push(id);
    return id;
  }

  const openMark = (customerId, signalType, signalValue, severity = 'critical') => db('customer_signals').insert({
    customer_id: customerId, signal_type: signalType, signal_value: signalValue, severity, detected_at: daysAgo(200),
  });
  const text = (customerId, body, sentDaysAgo) => db('sms_log').insert({
    customer_id: customerId, direction: 'inbound', from_phone: '+15555550100', to_phone: '+15555550101', message_body: body,
    status: 'received', created_at: daysAgo(sentDaysAgo),
  });
  const visit = (customerId, doneDaysAgo) => db('service_records').insert({
    customer_id: customerId, service_date: daysAgo(doneDaysAgo), service_type: 'Quarterly Pest Control', status: 'completed',
  });
  const marks = async (customerId, resolved = false) => (await db('customer_signals').where({ customer_id: customerId, resolved }))
    .map((row) => row.signal_type).sort();

  beforeAll(() => {
    db = require('../models/db');
    detector = require('../services/customer-intelligence/signal-detector');
    health = require('../services/customer-health');
  });

  afterAll(async () => {
    if (customerIds.length) {
      for (const table of ['customer_signals', 'customer_health_scores', 'customer_health_history', 'sms_log', 'service_records']) {
        await db(table).whereIn('customer_id', customerIds).del();
      }
      await db('customers').whereIn('id', customerIds).del();
    }
    await db.destroy();
  });

  test('a mark whose text is long past is cleared, with the time; one that is still true stays', async () => {
    const id = await makeCustomer();
    await openMark(id, 'COMPETITOR_MENTIONED', 'Competitor mentioned');
    await openMark(id, 'DOWNGRADE_REQUEST', 'Cancellation language detected');
    await text(id, 'We are switching to Orkin', 200);
    await text(id, 'Please cancel my plan', 3);

    const fresh = await detector.detectSignals(id);

    expect(fresh.map((signal) => signal.signal_type)).not.toContain('DOWNGRADE_REQUEST');
    expect(await marks(id)).toEqual(['DOWNGRADE_REQUEST']);
    expect(await marks(id, true)).toEqual(['COMPETITOR_MENTIONED']);
    expect((await db('customer_signals').where({ customer_id: id, resolved: true }).first()).resolved_at).not.toBeNull();
  });

  test('a mark opens again when it is true again', async () => {
    const id = await makeCustomer();
    await openMark(id, 'COMPETITOR_MENTIONED', 'Competitor mentioned');
    await detector.detectSignals(id);
    expect(await marks(id)).toEqual([]);

    await text(id, 'Terminix gave me a quote', 1);
    await detector.detectSignals(id);
    await detector.detectSignals(id);
    expect(await marks(id)).toEqual(['COMPETITOR_MENTIONED']);
  });

  test('a rule that could not be read clears nothing', async () => {
    const id = await makeCustomer();
    await openMark(id, 'NO_RESPONSE_MULTIPLE', '9 outbound, 0 replies in 30 days', 'warning');
    await openMark(id, 'SERVICE_SKIPPED', '2 skipped in 90 days', 'warning');
    const realQuery = db.client.query;
    const failing = jest.spyOn(db.client, 'query').mockImplementation(function query(connection, obj) {
      if (/from "sms_log"/.test(obj.sql || obj)) return Promise.reject(new Error('read failed'));
      return realQuery.call(this, connection, obj);
    });
    try {
      await detector.detectSignals(id);
    } finally {
      failing.mockRestore();
    }
    expect(await marks(id)).toEqual(['NO_RESPONSE_MULTIPLE']);
    expect(await marks(id, true)).toEqual(['SERVICE_SKIPPED']);
  });

  test('a mark another service owns is left alone', async () => {
    const id = await makeCustomer();
    await openMark(id, 'LAWN_SCORE_DECLINING', 'Lawn score fell', 'warning');
    await detector.detectSignals(id);
    expect(await marks(id)).toEqual(['LAWN_SCORE_DECLINING']);
  });

  test('a customer served last week is not at risk because of an old no-visit mark or an old text-check mark', async () => {
    const id = await makeCustomer();
    await openMark(id, 'SERVICE_GAP_90_DAYS', '96 days since last service');
    await openMark(id, 'COMPLAINT_FILED', 'AI detected: frustration (90% confidence)');
    await visit(id, 7);

    await detector.detectSignals(id);
    const score = await health.scoreCustomer(id);

    expect(score).not.toBeNull();
    const row = await db('customer_health_scores').where({ customer_id: id }).first();
    const reasons = (typeof row.churn_signals === 'string' ? JSON.parse(row.churn_signals) : row.churn_signals).map((reason) => reason.signal);
    expect(reasons).not.toContain('SERVICE_GAP_90_DAYS');
    expect(reasons).not.toContain('COMPLAINT_FILED');
    expect(['low', 'moderate']).toContain(row.churn_risk);
  });
});
