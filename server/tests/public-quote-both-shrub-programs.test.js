/**
 * A tree & shrub quote made on the website saves 4 and 6 visits a year, and the customer picks on
 * the estimate page (owner 2026-12-29). Drives POST /api/public/quote/calculate.
 */
jest.mock('../models/db', () => {
  const recorded = [];
  let seq = 0;
  const makeBuilder = (table) => {
    const state = { table };
    const builder = new Proxy(function builderTarget() {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve, reject) => Promise.resolve(state.result !== undefined ? state.result : []).then(resolve, reject);
        }
        if (prop === 'catch') return (reject) => Promise.resolve(state.result !== undefined ? state.result : []).catch(reject);
        if (prop === 'first') return async () => null;
        if (prop === 'insert') {
          return (data) => {
            const rows = Array.isArray(data) ? data : [data];
            rows.forEach((row) => recorded.push({ op: 'insert', table, row }));
            state.result = rows.map(() => ({ id: `id-${seq += 1}` }));
            return builder;
          };
        }
        if (prop === 'update') {
          return (data) => { recorded.push({ op: 'update', table, row: data }); state.result = 1; return builder; };
        }
        if (prop === 'del' || prop === 'delete') return async () => 0;
        if (prop === 'count') return () => { state.result = [{ count: '0' }]; return builder; };
        if (prop === 'returning') return () => builder;
        return () => builder;
      },
      apply() { return builder; },
    });
    return builder;
  };
  const db = jest.fn((table) => makeBuilder(table));
  db.raw = jest.fn((sql) => ({ toSQL: () => sql, sql }));
  db.fn = { now: () => new Date(), uuid: () => 'uuid' };
  db.transaction = jest.fn(async (cb) => cb(db));
  db.schema = { hasTable: async () => true, hasColumn: async () => true };
  db.__recorded = recorded;
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: false })) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => false), sendOne: jest.fn(async () => ({})), newsletterGroupId: () => null, serviceGroupId: () => null,
}));
jest.mock('../services/newsletter-subscribers', () => ({ subscribeOrResubscribe: jest.fn(async () => ({ action: 'noop' })) }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn(async () => ({ enrolled: false })) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (u) => u) }));

// The route allows 10 quotes an hour per address; this suite sends more.
jest.mock('express-rate-limit', () => () => (req, res, next) => next());

// The route's own cache-only server re-read. A test sets what it answers.
let mockServerLookup = null;
jest.mock('../routes/property-lookup-v2', () => ({
  ...jest.requireActual('../routes/property-lookup-v2'),
  performPropertyLookup: jest.fn(async () => mockServerLookup),
}));

const express = require('express');
const { generateEstimate } = require('../services/pricing-engine');
const { buildPricingBundle } = require('../routes/estimate-public');

jest.setTimeout(30000);

describe('POST /api/public/quote/calculate: tree & shrub', () => {
  const db = require('../models/db');
  let server;
  let base;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/public/quote', require('../routes/public-quote'));
    server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api/public/quote`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });

  const quote = async (services, footprint = 2000) => {
    mockServerLookup = { enriched: { storiesSource: 'verified', stories: 1, footprint, homeSqFt: footprint }, propertyRecord: null };
    db.__recorded.length = 0;
    const res = await fetch(`${base}/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Test', lastName: 'Quoter', email: 'shrub.choice@example.com', phone: '9415550144',
        address: '123 Sample St, Parrish, FL 34219', city: 'Parrish', zip: '34219', homeSqFt: 2000, lotSqFt: 9000, stories: 1, services,
      }),
    });
    expect(res.status).toBeLessThan(300);
    const { row } = db.__recorded.filter((entry) => entry.row?.estimate_data).at(-1);
    return { row, data: typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data };
  };

  test.each([['alone', {}], ['with pest', { pest: { frequency: 'quarterly' } }]])('%s: the 6-visit price is the quote, and the page adds 4 visits at its own price', async (_name, others) => {
    const { row, data } = await quote({ ...others, treeShrub: { access: 'easy', treeCount: 2 } });
    const line = (tier) => generateEstimate({
      ...data.engineInput, services: { ...data.engineInput.services, treeShrub: { ...data.engineInput.services.treeShrub, offerFourAndSix: undefined, tier } },
    });
    expect(row.annual_total).toBe(line('standard').summary.recurringAnnualAfterDiscount);
    const page = await buildPricingBundle({ ...row, id: `web-${_name}`, token: `web-${_name}`, estimate_data: data });
    const section = page.services.find((entry) => entry.key === 'tree_shrub');
    expect(section.defaultFrequencyKey).toBe('standard');
    for (const program of section.frequencies) {
      const alone = line(program.key).lineItems.find((item) => item.service === 'tree_shrub');
      expect(program.perTreatment).toBeCloseTo(alone.annualAfterDiscount / alone.visitsPerYear, 1);
    }
    expect(section.frequencies.map((program) => program.key)).toEqual(['four_x', 'standard']);
  });

  test('a quote the office must check first is saved with no choice to accept', async () => {
    const { data } = await quote({ treeShrub: { access: 'easy', treeCount: 40 } });
    expect(data.quoteRequired).toBe(true);
    expect(data.result?.results?.ts).toBeUndefined();
  });
});
