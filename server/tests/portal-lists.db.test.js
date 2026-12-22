// The lists that missed rows, on real Postgres: the nitrogen list and the expenses pages. Synthetic rows only.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../middleware/admin-auth', () => ({
  requireAdmin: (_req, _res, next) => next(),
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('lists that missed rows (live Postgres)', () => {
  const express = require('express');
  let db;
  let server;
  const made = [];
  const insert = async (table, row) => {
    const [r] = await db(table).insert(row).returning('*');
    made.unshift([table, r.id]);
    return r;
  };
  beforeAll(() => { db = require('../models/db'); });
  afterEach(() => jest.useRealTimers());
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db.destroy();
  });

  const at = (iso) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
  let phone = 5557300;
  async function lawnCustomer({ city, zip, lawnType = null, grass, active = true, visit = {} }) {
    phone += 1;
    const c = await insert('customers', { first_name: 'List', last_name: `Example ${phone}`, phone: `+1555${phone}`, city, zip, lawn_type: lawnType, active });
    if (grass) await insert('customer_turf_profiles', { customer_id: c.id, grass_type: grass, active: true });
    if (visit) await insert('scheduled_services', { customer_id: c.id, scheduled_date: '2031-12-20', service_type: 'Lawn Care', status: 'pending', ...visit });
    return c.id;
  }

  test('nitrogen: open lawn visits decide the list, and every place with a ban counts', async () => {
    const { getNitrogenStatus } = require('../services/compliance');
    for (const [jurisdiction, start] of [['north_port', '2026-04-01'], ['sarasota_county', '2026-06-01'], ['manatee_county', '2026-06-01']]) {
      await insert('product_limits', { match_type: 'nitrogen', limit_type: 'seasonal_blackout', limit_value: 0, severity: 'warning', jurisdiction, season_start: start, season_end: '2026-09-30', description: 'Example ban' });
    }
    const northPort = await lawnCustomer({ city: 'North Port', zip: '34286', grass: 'st_augustine', active: false });
    const manatee = await lawnCustomer({ city: 'Bradenton', zip: '34205', lawnType: 'Zoysia' });
    const notSet = await lawnCustomer({ city: 'Bradenton', zip: '34205' });
    const turf = await lawnCustomer({ city: 'Bradenton', zip: '34205', visit: { service_type: 'Commercial Turf Treatment Program' } });
    const shrubs = await lawnCustomer({ city: 'Bradenton', zip: '34205', visit: { service_type: 'Tree & Shrub Fertilization' } });
    const noVisit = await lawnCustomer({ city: 'Bradenton', zip: '34205', lawnType: 'Zoysia', visit: null });
    const cancelled = await lawnCustomer({ city: 'Bradenton', zip: '34205', visit: { status: 'cancelled' } });
    const pest = await lawnCustomer({ city: 'Bradenton', zip: '34205', lawnType: 'Zoysia', visit: { service_type: 'Pest Control' } });
    await insert('scheduled_services', { customer_id: manatee, scheduled_date: '2031-12-27', service_type: 'Lawn Care', status: 'confirmed' });
    for (const category of ['lawn', 'lawn', 'herbicide']) {
      await insert('property_application_history', { customer_id: manatee, application_date: '2031-02-01', category });
    }

    const read = async (iso) => {
      at(iso);
      const { customers } = await getNitrogenStatus();
      return (id) => customers.filter((c) => c.customerId === id);
    };
    const april = await read('2031-04-15T16:00:00Z');
    expect(april(northPort)).toEqual([expect.objectContaining({ lawnType: 'St. Augustine', blackoutActive: true, jurisdictions: ['north_port', 'sarasota_county'] })]);
    expect(april(manatee)).toEqual([expect.objectContaining({ lawnType: 'Zoysia', blackoutActive: false, nitrogenAppsYTD: 2 })]);
    expect(april(notSet)).toEqual([expect.objectContaining({ lawnType: 'Not set', nitrogenAppsYTD: 0 })]);
    expect(april(turf)).toHaveLength(1);
    for (const id of [noVisit, cancelled, pest, shrubs]) expect(april(id)).toEqual([]);

    const july = await read('2031-07-01T16:00:00Z');
    expect([northPort, manatee].map((id) => july(id)[0].blackoutActive)).toEqual([true, true]);
    const december = await read('2031-12-01T17:00:00Z');
    expect([northPort, manatee].map((id) => december(id)[0].blackoutActive)).toEqual([false, false]);
  });

  test('expenses: the total covers the filters, and same-day rows neither repeat nor drop between pages', async () => {
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const e = await insert('expenses', { description: `Example ${i}`, amount: 10, expense_date: '2031-03-03', tax_year: '2031', quarter: 'Q1' });
      ids.push(e.id);
    }
    await insert('expenses', { description: 'Other quarter', amount: 10, expense_date: '2031-05-03', tax_year: '2031', quarter: 'Q2' });
    const app = express();
    app.use('/tax', require('../routes/admin-tax'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const page = async (query) => (await fetch(`http://127.0.0.1:${server.address().port}/tax/expenses?year=2031&quarter=Q1&${query}`)).json();

    const pages = [await page('limit=2&page=1'), await page('limit=2&page=2'), await page('limit=2&page=3')];
    expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
    expect(pages.flatMap((p) => p.expenses.map((e) => e.id)).sort()).toEqual([...ids].sort());
    const bad = await page('limit=-4&page=0');
    expect(bad.expenses).toHaveLength(1);
  });
});
