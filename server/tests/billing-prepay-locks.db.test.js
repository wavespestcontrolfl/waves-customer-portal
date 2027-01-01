// The annual-prepay locks a list of visits takes, on a real Postgres. Runs only with DATABASE_URL.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('crypto');

(SKIP ? describe.skip : describe)('annual-prepay locks for a list of visits (live Postgres)', () => {
  let db;
  let findBillingCoveredVisits;
  let ANNUAL_PREPAY_LOCK_NS;
  beforeAll(() => {
    db = require('../models/db');
    ({ findBillingCoveredVisits } = require('../routes/admin-schedule'));
    ({ ANNUAL_PREPAY_LOCK_NS } = require('../routes/admin-customers')._private);
  });
  afterAll(() => db.destroy());

  const visits = (count) => Array.from({ length: count }, () => ({
    id: randomUUID(), customer_id: randomUUID(), scheduled_date: '2026-12-01', service_type: 'Pest Control', status: 'on_site',
  }));
  const covered = (list) => findBillingCoveredVisits(db, list, { feeRails: false, liveInvoice: true });

  test('the look-ups do not grow with the customers', async () => {
    let queries = 0;
    const onQuery = () => { queries += 1; };
    const count = async (list) => { queries = 0; await covered(list); return queries; };
    db.on('query', onQuery);
    try {
      await count(visits(1)); // warm any per-process schema caches first
      const one = await count(visits(1));
      expect(await count(visits(12))).toBe(one);
    } finally { db.removeListener('query', onQuery); }
  });

  test('one customer whose prepay is being confirmed right now refuses the list, wherever they are in it', async () => {
    const list = visits(3);
    for (const { customer_id: busy } of list) {
      const holder = await db.transaction();
      try {
        await holder.raw('SELECT pg_advisory_xact_lock(?, hashtext(?))', [ANNUAL_PREPAY_LOCK_NS, busy]);
        await expect(covered(list)).rejects.toMatchObject({ code: 'VISIT_BUSY_RETRY', statusCode: 409 });
      } finally { await holder.rollback(); }
    }
    expect((await covered(list)).size).toBe(0);
  });

  test('a save keeps every customer\'s lock until it ends', async () => {
    const list = visits(3);
    const save = await db.transaction();
    try {
      await findBillingCoveredVisits(save, list, { feeRails: false, liveInvoice: true });
      for (const visit of list) await expect(covered([visit])).rejects.toMatchObject({ code: 'VISIT_BUSY_RETRY' });
    } finally { await save.rollback(); }
    expect((await covered(list)).size).toBe(0);
  });
});
