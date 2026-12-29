/**
 * The two free wasp visits a year, against real PostgreSQL: a visit counts in the year it was accepted, not the year it
 * is done (owner 2026-12-29, sweep #9375 B12). Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const FREE_WASP = JSON.stringify({ result: { oneTime: { specItems: [{ service: 'stinging_insect', price: 0, memberFreeTier1WaspApplied: true }] } } });
const IN_2026 = new Date('2026-12-31T17:00:00Z');
const IN_2027 = new Date('2027-01-20T17:00:00Z');

postgres('free wasp visits a year', () => {
  let db; let usedIn; let customerId;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local/CI database');
    db = require('../models/db');
    const { loadMemberFreeTier1WaspUsage } = require('../services/member-free-wasp-usage');
    usedIn = async (now) => {
      const { available, usedCount } = await loadMemberFreeTier1WaspUsage(db, { customerId, now });
      return available ? usedCount : 'unavailable';
    };
  });
  afterAll(() => db.destroy());
  beforeEach(async () => {
    customerId = randomUUID();
    await db('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fixture', phone: '+19415550187', active: true, pipeline_stage: 'active_customer' });
  });
  afterEach(async () => {
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('estimates').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  const freeVisit = async ({ estimate, day, status = 'confirmed' }) => {
    const id = randomUUID();
    await db('estimates').insert({ id, customer_id: customerId, customer_name: 'Synthetic Fixture', status: 'accepted', estimate_data: FREE_WASP, ...estimate });
    if (day) {
      await db('scheduled_services').insert({
        customer_id: customerId, source_estimate_id: id, scheduled_date: day, status, estimated_price: 0,
        service_type: 'Wasp Removal', service_key_snapshot: 'bee_wasp_removal',
      });
    }
  };

  test.each([
    ['accepted in December and done in January', { accepted_at: '2026-12-20T15:00:00Z' }, '2027-01-08'],
    ['accepted at 11 PM Eastern on New Year\'s Eve', { accepted_at: '2027-01-01T04:00:00Z' }, '2027-01-08'],
    ['accepted with no time saved, so by the day it was written', { accepted_at: null, created_at: '2026-12-20T15:00:00Z' }, '2027-01-08'],
    ['archived after it was accepted', { accepted_at: '2026-12-20T15:00:00Z', archived_at: '2027-01-02T15:00:00Z' }, '2027-01-08'],
  ])('%s: takes a 2026 visit only', async (_name, estimate, day) => {
    await freeVisit({ estimate, day });
    expect([await usedIn(IN_2026), await usedIn(IN_2027)]).toEqual([1, 0]);
  });

  test('accepted and done in January takes a 2027 visit only', async () => {
    await freeVisit({ estimate: { accepted_at: '2027-01-01T06:00:00Z' }, day: '2027-01-08' });
    expect([await usedIn(IN_2026), await usedIn(IN_2027)]).toEqual([0, 1]);
  });

  test('a December yes leaves both 2027 visits, and two 2027 ones use them up', async () => {
    await freeVisit({ estimate: { accepted_at: '2026-12-20T15:00:00Z' }, day: '2027-01-08' });
    await freeVisit({ estimate: { accepted_at: '2027-01-10T15:00:00Z' }, day: '2027-01-12' });
    await freeVisit({ estimate: { accepted_at: '2027-01-11T15:00:00Z' }, day: '2027-01-14' });
    expect(await usedIn(IN_2027)).toBe(2);
  });

  test('a visit whose estimate was never accepted counts by its own day', async () => {
    await freeVisit({ estimate: { status: 'declined', accepted_at: null, created_at: '2026-12-20T15:00:00Z' }, day: '2027-01-01' });
    expect([await usedIn(IN_2026), await usedIn(IN_2027)]).toEqual([0, 1]);
  });
});
