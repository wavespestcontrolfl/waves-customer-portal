// Customers with a pool permit through PostgreSQL. Every write is rolled back. Synthetic people and addresses only.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  for (const name of ['raw', 'transaction', 'queryBuilder', 'ref']) db[name] = (...args) => mockPg[name](...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const knex = require('knex');
const { randomUUID } = require('node:crypto');
const { addressKey } = require('../services/customer-properties');
const { listPoolCustomers } = require('../services/prospects/pool-customers');

let database;
let mockPg;
const NOW = new Date('2026-12-30T17:00:00Z');

const describeDb = SKIP ? describe.skip : describe;

describeDb('listPoolCustomers (PostgreSQL)', () => {
  beforeAll(() => {
    // CI's own database only: the permit table is emptied, inside a transaction that is rolled back.
    if (process.env.CI !== 'true' || !/@(localhost|127\.0\.0\.1)(:\d+)?\/waves_test$/.test(process.env.DATABASE_URL)) throw new Error('Use the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); mockPg = database;
  });
  beforeEach(async () => { mockPg = await database.transaction(); await mockPg('pool_permit_records').del(); });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  async function customer(name, line1, over = {}) {
    const id = randomUUID();
    const address = { address_line1: line1, city: 'Parrish', state: 'FL', zip: '34219' };
    await mockPg('customers').insert({ id, first_name: name, last_name: 'Sample', phone: `+1941555${String(Math.random()).slice(2, 6)}`, active: true, pipeline_stage: 'active_customer', ...address, ...over });
    await mockPg('customer_properties').insert({ id: randomUUID(), customer_id: id, is_primary: true, active: true, address_key: addressKey(address), ...address });
    return id;
  }
  const permit = (id, line1, issued, over = {}) => ({ record_id: id, record_status: 'Permit Issued', issued_date: issued, address_line1: line1, city: 'PARRISH', zip: '34219',
    address_key: addressKey({ address_line1: line1, zip: '34219' }), contractor_name: 'SAMPLE POOLS LLC', ...over });

  test('lists live customers with a permit from the last 12 months, newest first, with what they are booked for', async () => {
    const ann = await customer('Ann', '200 Sample Trail');
    await customer('Bob', '300 Sample Trail');
    await customer('Lead', '400 Sample Trail', { pipeline_stage: 'new_lead' });
    const cam = await customer('Cam', '700 Sample Trail');
    await mockPg('customer_properties').where({ customer_id: cam }).del(); // address on the customer record only
    await customer('Old', '500 Sample Trail');
    await customer('Canceled', '600 Sample Trail');
    await mockPg('pool_permit_records').insert([
      permit('A', '200 SAMPLE TRL', '2026-12-01'), permit('F', '700 SAMPLE TRL', '2026-12-10'), permit('B', '300 SAMPLE TRL', '2026-12-15'), permit('C', '400 SAMPLE TRL', '2026-12-15'),
      permit('D', '500 SAMPLE TRL', '2025-12-01'), permit('E', '600 SAMPLE TRL', '2026-12-15', { record_status: 'Canceled' }),
    ]);
    const visit = (service_type, scheduled_date, status) => ({ id: randomUUID(), customer_id: ann, service_type, scheduled_date, status });
    await mockPg('scheduled_services').insert([visit('Quarterly Pest Control Service', '2027-01-12', 'confirmed'), visit('Lawn Care', '2027-01-05', 'cancelled'), visit('One-Time Service', '2026-12-20', 'completed')]);
    const { dataThrough, customers } = await listPoolCustomers({ now: NOW });
    expect(dataThrough).toBe('2026-12-15');
    expect(customers.map((c) => [c.name, c.issuedDate, c.sure, c.booked])).toEqual([
      ['Bob Sample', '2026-12-15', true, []], ['Cam Sample', '2026-12-10', true, []], ['Ann Sample', '2026-12-01', true, ['Quarterly Pest Control Service']],
    ]);
  });
});
