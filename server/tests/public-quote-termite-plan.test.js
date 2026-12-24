/**
 * The website quote form's own route: a home termite bait request answers with the yearly plan (owner 2026-12-23),
 * whatever else an outside caller puts on it, and the saved draft carries the plan.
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

jest.setTimeout(30000);
const express = require('express');
const db = require('../models/db');

describe('POST /api/public/quote/calculate for termite bait', () => {
  let server;
  let base;

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use('/api/public/quote', require('../routes/public-quote'));
     
    app.use((err, req, res, next) => res.status(500).json({ error: 'boom' }));
    server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api/public/quote`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });

  const quote = async (services, email) => {
    db.__recorded.length = 0;
    const res = await fetch(`${base}/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Test', lastName: 'Person', email, phone: '9415550142', address: '123 Sample St, Parrish, FL 34219', city: 'Parrish', zip: '34219',
        homeSqFt: 2000, lotSqFt: 8000, stories: 1, propertyType: 'Single Family', services,
      }),
    });
    const saved = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert')?.row;
    return { status: res.status, body: await res.json(), saved, data: saved?.estimate_data };
  };

  test('one yearly price, one visit, and the station setup named and counted as upfront money', async () => {
    const { status, body, saved, data } = await quote({ termite: { enabled: true } }, 'one@example.com');
    expect(status).toBe(200);
    expect(body).toMatchObject({ per_application: 299, visits_per_year: 1, annual_total: 299, one_time_total: 360, termite_setup_amount: 360 });
    expect(Number(saved.onetime_total)).toBe(360);
    expect(data.engineInput.services.termite).toEqual({ system: 'trelona', monitoringTier: 'basic', plan: 'annual_monitoring' });
    expect(data.engineResult.lineItems.find((l) => l.service === 'termite_bait')).toMatchObject({ plan: 'annual_monitoring', stationsOwnedBy: 'waves', annualFee: 299 });
  });

  test('a caller who asks for a rental, a bond or the old plan still gets a 200 and the yearly plan', async () => {
    const { status, body, data } = await quote({ termite: { ownership: 'rent', bondTerm: '5yr', plan: 'quarterly', system: 'advance' } }, 'two@example.com');
    expect({ status, setup: body.termite_setup_amount, fee: body.per_application }).toEqual({ status: 200, setup: 360, fee: 299 });
    expect(data.engineResult.lineItems.map((l) => l.service)).toEqual(['termite_bait']);
  });

  test('beside pest: both lines, one setup, and a quote without termite never names a setup', async () => {
    const both = await quote({ pest: { frequency: 'quarterly' }, termite: { enabled: true } }, 'three@example.com');
    expect(both.body.recurring_lines).toEqual(expect.arrayContaining([expect.objectContaining({ per_application: 299, visits_per_year: 1 })]));
    expect(both.body.termite_setup_amount).toBe(360);
    expect((await quote({ pest: { frequency: 'quarterly' } }, 'four@example.com')).body).not.toHaveProperty('termite_setup_amount');
  });
});
