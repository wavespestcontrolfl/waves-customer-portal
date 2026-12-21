// Payers audit (owner 2026-12-19 admin audit program): the Payers screen now
// loads inactive payers too, so the list must put active payers first. The row
// cap then drops inactive payers before any active one.
const { randomUUID } = require('crypto');
const db = require('../models/db');
const PayerService = require('../services/payer');

const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const usable = url && (/^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname)
  || (process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/waves_test'));
jest.setTimeout(30000);

(usable ? describe : describe.skip)('PayerService.listPayers order (real PG)', () => {
  const tag = randomUUID().slice(0, 8);
  const ids = [];
  afterAll(async () => {
    if (ids.length) await db('payers').whereIn('id', ids).del();
    await db.destroy();
  });

  test('lists active payers first, then inactive ones, each by name', async () => {
    for (const [name, active] of [[`Alpha ${tag}`, false], [`Bravo ${tag}`, true], [`Charlie ${tag}`, true]]) {
      const [row] = await db('payers').insert({ display_name: name, ap_email: `${randomUUID()}@example.invalid`, active }).returning('id');
      ids.push(row.id);
    }
    const all = await PayerService.listPayers({ search: tag, includeInactive: true });
    expect(all.map((p) => p.display_name)).toEqual([`Bravo ${tag}`, `Charlie ${tag}`, `Alpha ${tag}`]);
    const activeOnly = await PayerService.listPayers({ search: tag });
    expect(activeOnly.map((p) => p.display_name)).toEqual([`Bravo ${tag}`, `Charlie ${tag}`]);
  });
});
