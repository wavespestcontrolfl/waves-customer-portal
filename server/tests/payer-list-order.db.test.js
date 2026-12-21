// Payers audit (owner 2026-12-19 admin audit program): the Payers screen now
// loads inactive payers too, so the list must put active payers first. The row
// cap then drops inactive payers before any active one.
// Every write runs in a transaction that is rolled back. Synthetic payers only.
// Skips without DATABASE_URL (CI runs it against the migrated database).
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => mockPg(...args);
  db.raw = (...args) => mockPg.raw(...args);
  return db;
});

const knex = require('knex');
const { randomUUID } = require('crypto');
const PayerService = require('../services/payer');

const describeDb = SKIP ? describe.skip : describe;
jest.setTimeout(30000);
let database;
let mockPg;

describeDb('PayerService.listPayers order (real PG)', () => {
  beforeAll(() => {
    database = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { mockPg = await database.transaction(); });
  afterEach(async () => { await mockPg.rollback(); });
  afterAll(async () => { await database.destroy(); });

  test('lists active payers first, then inactive ones, each by name', async () => {
    const tag = randomUUID().slice(0, 8);
    for (const [name, active] of [[`Alpha ${tag}`, false], [`Bravo ${tag}`, true], [`Charlie ${tag}`, true]]) {
      await mockPg('payers').insert({ display_name: name, ap_email: `${randomUUID()}@example.invalid`, active });
    }
    const all = await PayerService.listPayers({ search: tag, includeInactive: true });
    expect(all.map((p) => p.display_name)).toEqual([`Bravo ${tag}`, `Charlie ${tag}`, `Alpha ${tag}`]);
    const activeOnly = await PayerService.listPayers({ search: tag });
    expect(activeOnly.map((p) => p.display_name)).toEqual([`Bravo ${tag}`, `Charlie ${tag}`]);
  });
});
