/** Finding the customer of a new invoice, through the real route, on PostgreSQL. Synthetic data. */
const { randomUUID } = require('crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('GET /admin/invoices/customers/search', () => {
  const db = require('../models/db');
  const router = require('../routes/admin-invoices');
  const handler = router.stack.find((l) => l.route?.path === '/customers/search').route.stack.at(-1).handle;
  const FAMILY = 'Pagingfixture';
  const ids = Array.from({ length: 13 }, () => randomUUID());

  const search = async (query) => {
    const res = { json: jest.fn() };
    const next = jest.fn();
    await handler({ query: { q: FAMILY, ...query } }, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.json.mock.calls[0][0];
  };

  beforeAll(async () => {
    // Twelve people with one name, so only the row order itself can keep the pages apart, and one archived.
    await db('customers').insert(ids.map((id, at) => ({
      id, first_name: 'Richard', last_name: FAMILY, phone: `+1941555${7000 + at}`, active: true, deleted_at: at === 12 ? new Date() : null,
    })));
  });
  afterAll(async () => {
    await db('customers').whereIn('id', ids).del();
    await db.destroy();
  });

  test('the pages together reach every match once, and total counts them all', async () => {
    const pages = [await search({ limit: '5' }), await search({ limit: '5', page: '2' }), await search({ limit: '5', page: '3' })];
    expect(pages.map((p) => [p.customers.length, p.total])).toEqual([[5, 12], [5, 12], [2, 12]]);
    expect(pages.flatMap((p) => p.customers.map((c) => c.id)).sort()).toEqual(ids.slice(0, 12).sort());
  });

  test('a misspelled name finds the names that sound like it, marked and never counted, and only when asked', async () => {
    expect(await search({ q: 'Richard Pagingfixcher' })).toEqual({ customers: [], total: 0 });
    const { customers, total } = await search({ q: 'Richard Pagingfixcher', suggest: '1' });
    expect(total).toBe(0);
    expect(customers.length).toBeGreaterThan(0);
    expect(customers.every((c) => c.approximate && c.last_name === FAMILY && c.phone)).toBe(true);
    expect(customers.map((c) => c.id)).not.toContain(ids[12]);
  });

  test('a caller that names no page still gets the first ten', async () => {
    const { customers, total } = await search({});
    expect([customers.length, total]).toEqual([10, 12]);
  });
});
