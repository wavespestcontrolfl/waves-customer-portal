/** A website termite quote counted on county walls: the saved draft carries the length, so a revision keeps the count. Made-up data. */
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
const db = require('../models/db');
const { generateEstimate } = require('../services/pricing-engine');
const { setSavedBaitLength } = require('../services/termite-bait-length-source');
const { termiteKnobSignalForReplay } = require('../services/estimate-tree-shrub-knob-replay');

jest.setTimeout(30000);

const WALLS = { wallsFt: 250, aroundCageFt: 300, photoFt: 268, cageSeen: true, livingSqFt: 2000 };
const ADDRESS = '123 Sample St, Parrish, FL 34219';
const HOME = { homeSqFt: 2000, stories: 1, lotSqFt: 7500, propertyType: 'single_family' };
let server;
let base;
let mockFirstFloor;

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use('/api/public/quote', require('../routes/public-quote'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api/public/quote`; done(); });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => { db.__recorded.length = 0; });

async function savedDraft(walls, posted = {}) {
  mockServerLookup = { enriched: { ...HOME, storiesSource: 'verified', termiteBaitWalls: walls, ...(mockFirstFloor ? { firstFloor: mockFirstFloor } : {}) }, propertyRecord: null };
  const res = await fetch(`${base}/calculate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      firstName: 'Test', lastName: 'Quoter', email: 'bait@example.com', phone: '9415550143', address: ADDRESS, city: 'Parrish', zip: '34219',
      ...HOME, services: { termite: {} }, ...posted,
    }),
  });
  expect(res.status).toBeLessThan(300);
  const row = db.__recorded.filter((r) => r.table === 'estimates' && r.row.estimate_data).pop().row;
  return typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data;
}
const baitOf = (lines) => lines.find((line) => line.service === 'termite_bait');
const price = (extra) => baitOf(generateEstimate({ ...HOME, services: { termite: { system: 'trelona' } }, ...extra }).lineItems);

test('a revision and a replay of the saved draft count on the same length', async () => {
  const draft = await savedDraft(WALLS);
  expect(baitOf(draft.engineResult.lineItems).pricingKnobs.baitLength).toMatchObject({ source: 'county_walls', feet: 300 });
  const revision = { termiteBaitWalls: { ...WALLS, aroundCageFt: 450 } };
  await setSavedBaitLength({ engineInputs: revision }, { address: ADDRESS, storedEstimateData: draft, storedEstimateRow: { address: ADDRESS } });
  expect(price(revision)).toMatchObject({ perimeter: 300, stations: 16 });
  expect(price({ termitePricingKnobs: termiteKnobSignalForReplay(draft) })).toMatchObject({ perimeter: 300, stations: 16 });
});

test('a draft with no county length keeps none, and a posted length is ignored', async () => {
  const draft = await savedDraft(undefined, { termiteBaitWalls: WALLS, enriched: { termiteBaitWalls: WALLS } });
  expect(baitOf(draft.engineResult.lineItems).pricingKnobs.baitLength).toBeUndefined();
});

test('the saved draft keeps the county first floor from our own lookup, and a posted one is ignored', async () => {
  const firstFloor = { sqFt: 1400, livingSqFt: 2000, stories: 2 };
  const posted = { firstFloor: { ...firstFloor, sqFt: 300 }, enriched: { firstFloor: { ...firstFloor, sqFt: 300 } } };
  expect((await savedDraft(WALLS, posted)).engineInput).not.toHaveProperty('firstFloor');
  mockFirstFloor = firstFloor;
  const draft = await savedDraft(WALLS, posted);
  mockFirstFloor = undefined;
  expect(draft.engineInput.firstFloor).toEqual(firstFloor);
});
