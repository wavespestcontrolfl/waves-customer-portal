/**
 * The monthly score against REAL Postgres: a month without a completed visit has no score, whatever the two months
 * before it hold (owner 2026-12-27). Skips without DATABASE_URL. Fixtures are fictitious and removed in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(60000);

postgres('monthly score of a month without work (real Postgres)', () => {
  const db = require('../models/db');
  const { readMonthlyScorecard } = require('../services/tech-scorecard-v2-monthly');
  const techId = randomUUID();
  const customerId = randomUUID();

  const visit = (serviceDate, fields = {}) => db('service_records').insert({
    customer_id: customerId, technician_id: techId, service_date: serviceDate, service_type: 'Quarterly Pest Control',
    status: 'completed', ...fields,
  });

  beforeAll(async () => {
    await db('technicians').insert({ id: techId, name: 'Synthetic Monthly', role: 'technician', employment_status: 'active', active: true });
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', phone: `fixture-${customerId.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
    });
    await visit('2041-01-10');
    await visit('2041-01-20');
  });

  afterAll(async () => {
    await db('service_records').where({ technician_id: techId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('technicians').where({ id: techId }).del();
    await db.destroy();
  });

  test('no completed visit that month: no score, tier or bonus, though the rolling window has visits', async () => {
    const worked = await readMonthlyScorecard(techId, '2041-01');
    expect(worked).toMatchObject({ complete: true, effectiveParts: { callbacks: { status: 'scored', score: 100 } } });

    const off = await readMonthlyScorecard(techId, '2041-02');
    expect(off).toMatchObject({ complete: false, score: null, tier: 'none', bonusCents: 0 });
    expect(off.details.callbacks).toMatchObject({ callbacks: 0, completedVisits: 2 });
  });

  test('a visit that was not performed is not work; one that was brings the score back', async () => {
    await visit('2041-03-05', { structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }) });
    expect((await readMonthlyScorecard(techId, '2041-03')).complete).toBe(false);

    await visit('2041-03-06', { is_callback: true });
    expect((await readMonthlyScorecard(techId, '2041-03'))).toMatchObject({ complete: true, details: { callbacks: { completedVisits: 2 } } });
  });
});
