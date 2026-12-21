// The past-service-reports list through PostgreSQL: the real query, search and paging.
// Every write runs in a transaction that is rolled back. Synthetic customers only.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.techRole = 'technician'; req.technicianId = 'tech-1'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const knex = require('knex');
const express = require('express');
const { randomBytes } = require('crypto');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(60000);
let database;
let mockPg;
let server;
let baseUrl;
const MARK = 'Zzarchive';

async function addCustomer(first, last, address, city) {
  const [row] = await mockPg('customers').insert({
    first_name: first, last_name: `${MARK}${last}`, phone: `+1941555${String(Math.floor(Math.random() * 1e4)).padStart(4, '0')}`,
    address_line1: address, city, state: 'FL', zip: '34285',
  }).returning('id');
  return row.id;
}
const addRecord = (customerId, serviceDate, serviceType, over = {}) => mockPg('service_records').insert({
  customer_id: customerId, service_date: serviceDate, service_type: serviceType, status: 'completed',
  report_view_token: randomBytes(16).toString('hex'), ...over,
});
const list = async (query) => (await fetch(`${baseUrl}?${new URLSearchParams(query)}`)).json();

describeDb('report archive (PostgreSQL)', () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    const ciTest = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test';
    if (!privateQa && !ciTest) throw new Error('Use a verified, task-private QA database or the isolated CI database');
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    mockPg = database;
    const app = express();
    app.use('/api/admin/report-archive', require('../routes/admin-report-archive'));
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/report-archive`;
  });
  beforeEach(async () => { mockPg = await database.transaction(); });
  afterEach(async () => { const trx = mockPg; mockPg = database; await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.destroy();
  });

  test('lists only completed visits that have a report, newest first, with the calendar day intact', async () => {
    const dana = await addCustomer('Dana', 'Cole', '12 Palm Way', 'Venice');
    await addRecord(dana, '2026-11-02', 'Quarterly Pest Control Service');
    await addRecord(dana, '2026-12-13', 'Mosquito Barrier Treatment');
    await addRecord(dana, '2026-12-14', 'No Report Yet', { report_view_token: null });
    await addRecord(dana, '2026-12-15', 'Cancelled Visit', { status: 'cancelled' });
    const { reports, hasMore } = await list({ search: `${MARK}Cole` });
    expect(reports.map((r) => [r.serviceDate, r.serviceType])).toEqual([
      ['2026-12-13', 'Mosquito Barrier Treatment'], ['2026-11-02', 'Quarterly Pest Control Service'],
    ]);
    expect(reports[0]).toMatchObject({ customerName: `Dana ${MARK}Cole`, address: '12 Palm Way, Venice' });
    expect(reports[0].reportUrl).toMatch(/^\/report\/[0-9a-f]{32}$/);
    expect(hasMore).toBe(false);
  });

  test('a technician finds another customer by name, address and service words together', async () => {
    const dana = await addCustomer('Dana', 'Cole', '12 Palm Way', 'Venice');
    const morgan = await addCustomer('Morgan', 'Avery', '900 Gulf Blvd', 'North Port');
    await addRecord(dana, '2026-12-13', 'Mosquito Barrier Treatment');
    await addRecord(morgan, '2026-12-13', 'Mosquito Barrier Treatment');
    const found = await list({ search: `mosquito ${MARK}Avery north port` });
    expect(found.reports.map((r) => r.customerName)).toEqual([`Morgan ${MARK}Avery`]);
    expect((await list({ search: `${MARK}Nobody` })).reports).toEqual([]);
  });

  test('pages 25 at a time', async () => {
    const dana = await addCustomer('Dana', 'Cole', '12 Palm Way', 'Venice');
    for (let day = 1; day <= 27; day += 1) await addRecord(dana, `2026-10-${String(day).padStart(2, '0')}`, 'Monthly Lawn Care Service');
    const first = await list({ search: `${MARK}Cole` });
    const second = await list({ search: `${MARK}Cole`, offset: 25 });
    expect([first.reports.length, first.hasMore, second.reports.length, second.hasMore]).toEqual([25, true, 2, false]);
    expect(second.reports.at(-1).serviceDate).toBe('2026-10-01');
  });
});
