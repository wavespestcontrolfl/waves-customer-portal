/**
 * The public calculator and pest above 5,500 sq ft (owner 2026-11-26, new quotes only). The route clamps a residential home size at
 * 20,000 sq ft; before the rule a clamp changed nothing for pest (flat top), now it would price a 24,000 sq ft two-story home as a
 * 10,000 sq ft footprint. A posted size above the ceiling parks the quote for a hand price instead.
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
// The route allows 10 quotes an hour per address; this suite sends more.
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: false })) }));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => false), sendOne: jest.fn(async () => ({})), newsletterGroupId: () => null, serviceGroupId: () => null,
}));
jest.mock('../services/newsletter-subscribers', () => ({ subscribeOrResubscribe: jest.fn(async () => ({ action: 'noop' })) }));
jest.mock('../services/automation-runner', () => ({ enrollCustomer: jest.fn(async () => ({ enrolled: false })) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (u) => u) }));
// The route re-reads its own cached lookup for the address. null = no record (a direct caller, or an address nobody looked up).
let mockServerLookup = null;
jest.mock('../routes/property-lookup-v2', () => ({
  ...jest.requireActual('../routes/property-lookup-v2'),
  performPropertyLookup: jest.fn(async () => mockServerLookup),
}));

const express = require('express');
const db = require('../models/db');



describe('POST /api/public/quote/calculate: pest above the 5,500 sq ft table (new quotes only, owner 2026-11-26)', () => {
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
  beforeEach(() => { mockServerLookup = null; });
  // The server's own record of the home's story count (a staff-verified count unless the test names another source).
  const recordSays = (stories, extra = {}) => { mockServerLookup = { enriched: { stories, storiesSource: 'verified', ...extra }, propertyRecord: null }; };
  const storedEngineInput = () => {
    const row = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const data = typeof row.row.estimate_data === 'string' ? JSON.parse(row.row.estimate_data) : row.row.estimate_data;
    return data.engineInput;
  };

  const calculate = async (homeSqFt, stories, services = { pest: { frequency: 'quarterly' } }, lotSqFt = 9000, unit = undefined, extra = {}) => {
    db.__recorded.length = 0;
    const res = await fetch(`${base}/calculate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        firstName: 'Casey', lastName: 'Sample', email: 'casey.sample@example.com', phone: '9415550142',
        address: '123 Sample St, Parrish, FL 34219', city: 'Parrish', zip: '34219',
        unit, homeSqFt, ...(lotSqFt === null ? {} : { lotSqFt }), stories, services, ...extra,
      }),
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  test('a quote for one unit never reads the county wall lengths of the building: the lookup itself is asked without the unit', async () => {
    const { performPropertyLookup } = require('../routes/property-lookup-v2');
    for (const [unit, asks] of [[undefined, true], ['Unit 2', undefined]]) {
      performPropertyLookup.mockClear();
      await calculate(2000, 1, undefined, 9000, unit);
      const [address, options] = performPropertyLookup.mock.calls[0];
      expect(address).not.toMatch(/unit/i);
      expect(options.termiteBaitWalls).toBe(asks);
    }
  });

  test('a 12,000 sq ft one-story home prices its full footprint: $128 + $8 x 6.5 = $180 a visit, never the flat $128', async () => {
    recordSays(1);
    const { status, json } = await calculate(12000, 1);
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBeFalsy();
    const stored = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    expect(JSON.stringify(stored.row)).toMatch(/"legacyPestAboveTable":false/);
    expect(json.per_application).toBe(180);
  });

  test('a 24,000 sq ft two-story home is not priced as a truncated 10,000 sq ft footprint: the quote goes to the team', async () => {
    const { status, json } = await calculate(24000, 2);
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBe(true);
    expect(json.reason).toBe('home_size_above_public_limit');
    expect(json.per_application).toBeUndefined();
    expect(JSON.stringify(json)).not.toMatch(/164|10,?000/);
    // The stored draft keeps the real size, so a later staff re-price never reads the clamped one.
    const stored = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    expect(JSON.stringify(stored.row)).toContain('24000');
  });

  test('a 24,000 sq ft pest + exclusion draft stores ONE real size everywhere: the engine input, the exclusion line and the lead data', async () => {
    const { json } = await calculate(24000, 2, { pest: { frequency: 'quarterly' }, exclusion: { stories: 2 } });
    expect(json.quote_required).toBe(true);
    expect(json.reason).toBe('home_size_above_public_limit');
    const estimateRow = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const estimateData = typeof estimateRow.row.estimate_data === 'string' ? JSON.parse(estimateRow.row.estimate_data) : estimateRow.row.estimate_data;
    const inputs = estimateData.engineInput;
    expect(inputs.homeSqFt).toBe(24000);
    expect(inputs.services.exclusion.homeSqFt).toBe(24000);
    const leadRows = db.__recorded.filter((w) => w.table === 'leads' && w.row && w.row.extracted_data);
    expect(leadRows.length).toBeGreaterThan(0);
    const sizes = leadRows.map((w) => (typeof w.row.extracted_data === 'string' ? JSON.parse(w.row.extracted_data) : w.row.extracted_data).homeSqFt)
      .filter((v) => v !== undefined);
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((v) => v === 24000)).toBe(true);
    expect(JSON.stringify(db.__recorded)).not.toMatch(/"homeSqFt":20000/);
  });

  test.each([
    ['top dressing', { topDressing: {} }, {}],
    ['dethatching', { dethatching: {} }, {}],
    ['both', { topDressing: {}, dethatching: {} }, {}],
    ['dethatching by its catalog key', {}, { serviceKey: 'dethatching' }],
    ['top dressing by its catalog key, with no services', undefined, { service_key: 'top_dressing', services: undefined }],
  ])('a request for %s, which we do not offer, is saved as one unpriced lawn question for the office', async (_label, services, extra) => {
    const { status, json } = await calculate(2000, 1, services, 9000, undefined, extra);
    expect(status).toBeLessThan(300);
    expect(json).toMatchObject({ quote_required: true, reason: 'quote_on_request' });
    expect(JSON.stringify(json)).not.toMatch(/dethatch|top dress/i);
    const saved = JSON.stringify(db.__recorded.filter((w) => w.op === 'insert').map((w) => w.row));
    expect(saved).toContain('Lawn Care Consultation');
    expect(saved).not.toContain('Lawn Care Consultation + Lawn Care Consultation');
  });

  test('a manual-review line beside pest keeps its own service, reason and message: a lawn question wins over the home-size hold', async () => {
    const { status, json } = await calculate(24000, 2, { pest: { frequency: 'quarterly' }, topDressing: {} });
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBe(true);
    // The manual line's own answer (here a request for work we do not offer) is kept whole.
    expect(json.reason).toBe('quote_on_request');
    expect(json.reason).not.toBe('home_size_above_public_limit');
    expect(json.message).not.toMatch(/A home this size is priced by our team/);
  });

  test('a junk finite home size (1e300) is parked and bounded at 200,000 sq ft: it never reaches the price arithmetic or a size column', async () => {
    const { status, json } = await calculate(1e300, 1, { pest: { frequency: 'quarterly' }, exclusion: { stories: 1 } });
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBe(true);
    expect(json.reason).toBe('home_size_above_public_limit');
    const estimateRow = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const estimateData = typeof estimateRow.row.estimate_data === 'string' ? JSON.parse(estimateRow.row.estimate_data) : estimateRow.row.estimate_data;
    expect(estimateData.engineInput.homeSqFt).toBe(200000);
    expect(estimateData.engineInput.services.exclusion.homeSqFt).toBe(200000);
    // Nothing the request wrote holds the junk number, and no stored price overflowed to null (JSON has no Infinity).
    const written = JSON.stringify(db.__recorded);
    expect(written).not.toMatch(/1e\+?300/i);
    const prices = (estimateData.result?.lineItems || estimateData.engineResult?.lineItems || []).flatMap((line) => [line.price, line.annual, line.monthly]);
    expect(prices.filter((value) => value !== undefined && value !== null).every((value) => Number.isFinite(value))).toBe(true);
    const sizes = db.__recorded.filter((w) => w.table === 'leads' && w.row && w.row.extracted_data)
      .map((w) => (typeof w.row.extracted_data === 'string' ? JSON.parse(w.row.extracted_data) : w.row.extracted_data).homeSqFt)
      .filter((v) => v !== undefined);
    expect(sizes.every((v) => v === 200000)).toBe(true);
  });

  test.each(['Infinity', '-Infinity', 'NaN', 'abc', '1,800', true, false, [24000], [12000], { value: 24000 }, null])('a home size that is no number (%p) takes the 2,000 sq ft default: never clamped, parked or stored as null', async (bad) => {
    const baseline = await calculate(2000, 1);
    const { status, json } = await calculate(bad, 1);
    expect(status).toBeLessThan(300);
    expect(json.quote_required).toBeFalsy();
    expect(json.per_application).toBe(baseline.json.per_application);
    const row = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const data = typeof row.row.estimate_data === 'string' ? JSON.parse(row.row.estimate_data) : row.row.estimate_data;
    expect(data.engineInput.homeSqFt).toBe(2000);
    const lead = db.__recorded.filter((w) => w.table === 'leads' && w.row && w.row.extracted_data)
      .map((w) => (typeof w.row.extracted_data === 'string' ? JSON.parse(w.row.extracted_data) : w.row.extracted_data).homeSqFt)
      .filter((v) => v !== undefined);
    expect(lead.every((v) => v === 2000)).toBe(true);
  });

  test('the synthetic-lot fallback follows the real size: a 24,000 sq ft pest + lawn quote with no lot stores 96,000, and the lot cap still holds', async () => {
    await calculate(24000, 2, { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine' } }, null);
    const stored = (n) => {
      const row = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
      const data = typeof row.row.estimate_data === 'string' ? JSON.parse(row.row.estimate_data) : row.row.estimate_data;
      return data.engineInput.lotSqFt;
    };
    expect(stored()).toBe(96000);
    await calculate(60000, 2, { pest: { frequency: 'quarterly' } }, null);
    expect(stored()).toBe(200000);
  });

  // With no lot the route prices on a stand-in lot of 4 x the home size (96,000 sq ft for 24,000). Lot size no longer pushes
  // very_large_lot into manualReviewReasons on the pest line, so standalone pest holds cleanly on home_size_above_public_limit,
  // a manual lawn line beside verified-story pest keeps its own turf-verification reason (same rule as top dressing above),
  // and unverified-story pest beside lawn still names home_size_above_public_limit (never commercial).
  test('above the ceiling with no lot size: the size hold names the quote, never the lot review on the pest line', async () => {
    const { notifyAdmin } = require('../services/notification-service');
    for (const services of [{ pest: { frequency: 'quarterly' } }, { oneTimePest: {} }]) {
      notifyAdmin.mockClear();
      const { status, json } = await calculate(24000, 2, services, null);
      expect(status).toBe(202);
      expect(json).toMatchObject({ quote_required: true, reason: 'home_size_above_public_limit' });
      expect(json.message).toMatch(/A home this size is priced by our team/);
      expect(json.per_application).toBeUndefined();
      expect(storedEngineInput().lotSqFt).toBe(96000);
      const bodies = notifyAdmin.mock.calls.map((call) => String(call[2]));
      expect(bodies.some((body) => /needs property confirmation \(home size above calculator limit\)/.test(body))).toBe(true);
      expect(bodies.some((body) => /commercial/i.test(body))).toBe(false);
    }
    // With no lot-size hold on pest, lawn's own manual-review reason wins (same rule as top dressing above; never commercial).
    notifyAdmin.mockClear();
    const withLawn = await calculate(24000, 2, { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine' } }, null);
    expect(withLawn.status).toBe(202);
    expect(withLawn.json).toMatchObject({
      quote_required: true,
      service: 'lawn_care',
      reason: 'low_confidence_turf_requires_field_verification',
    });
    expect(withLawn.json.per_application).toBeUndefined();
    expect(storedEngineInput().lotSqFt).toBe(96000);
    expect(notifyAdmin.mock.calls.map((c) => String(c[2])).some((b) => /commercial/i.test(b))).toBe(false);
    // Lot size no longer pushes very_large_lot into manualReviewReasons; the size hold stands alone.
    const { generateEstimate } = require('../services/pricing-engine');
    await calculate(24000, 2, { pest: { frequency: 'quarterly' } }, null);
    const pest = generateEstimate(storedEngineInput()).lineItems.find((line) => line.service === 'pest_control');
    expect(pest.manualReviewReasons).not.toContain('very_large_lot');
  });

  test('a size at the ceiling still prices (20,000 sq ft two-story = 10,000 footprint = $164)', async () => {
    recordSays(2);
    const atLimit = await calculate(20000, 2);
    expect(atLimit.json.quote_required).toBeFalsy();
    expect(atLimit.json.per_application).toBe(164);
    // A quote without pest at the ceiling is not parked by this rule either.
    const baitAtLimit = await calculate(20000, 2, { rodentBait: {} });
    expect(baitAtLimit.status).toBe(200);
    expect(baitAtLimit.json.quote_required).toBeFalsy();
  });

  test('a home at or below 5,500 sq ft with no posted lot (e.g. 5,200 sq ft -> 20,800 synthetic lot) returns 200 with prices for recurring and one-time pest', async () => {
    const recurring = await calculate(5200, 1, { pest: { frequency: 'quarterly' } }, null);
    expect(recurring.status).toBe(200);
    expect(recurring.json.quote_required).toBeFalsy();
    expect(recurring.json.per_application).toBeGreaterThan(0);
    expect(storedEngineInput().lotSqFt).toBe(20800);

    const oneTime = await calculate(5200, 1, { oneTimePest: {} }, null);
    expect(oneTime.status).toBe(200);
    expect(oneTime.json.quote_required).toBeFalsy();
    expect(oneTime.json.onetime_total || oneTime.json.one_time_total || oneTime.json.per_application).toBeGreaterThan(0);
  });

  test('a quote WITHOUT pest above the ceiling goes to the team too and stores the real size, so pest added later is priced from it', async () => {
    const baitOnly = await calculate(24000, 2, { rodentBait: {} });
    expect(baitOnly.status).toBe(202);
    expect(baitOnly.json.quote_required).toBe(true);
    expect(baitOnly.json.reason).toBe('home_size_above_public_limit');
    const row = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const data = typeof row.row.estimate_data === 'string' ? JSON.parse(row.row.estimate_data) : row.row.estimate_data;
    // The stored engine input holds the real size, never the 20,000 it would have been cut to.
    expect(data.engineInput.homeSqFt).toBe(24000);
    // Pest added to that estimate later prices the real 12,000 sq ft footprint ($128 + $8 x 6.5 = $180), not the cut 10,000 ($164).
    const { generateEstimate } = require('../services/pricing-engine');
    const later = generateEstimate({ ...data.engineInput, services: { ...data.engineInput.services, pest: { frequency: 'quarterly' } } });
    const pest = later.lineItems.find((line) => line.service === 'pest_control');
    expect(pest.footprintUsed).toBe(12000);
    expect(pest.basePrice).toBe(180);
    // A lawn line parked for its own reason keeps that reason; the size is stored whole all the same.
    const lawnOnly = await calculate(24000, 2, { lawn: { track: 'st_augustine' } });
    expect(lawnOnly.json.quote_required).toBe(true);
    const lawnRow = db.__recorded.find((w) => w.table === 'estimates' && w.op === 'insert');
    const lawnData = typeof lawnRow.row.estimate_data === 'string' ? JSON.parse(lawnRow.row.estimate_data) : lawnRow.row.estimate_data;
    expect(lawnData.engineInput.homeSqFt).toBe(24000);
  });

  // Above the table the story count sets the price (12,000 sq ft: one floor $180, two floors $132). The website form has no
  // story-count question: the count it posts is the lookup's echo, or anything a direct caller typed.
  describe('a home above the table whose story count no record confirms goes to the team', () => {
    const expectHeld = ({ status, json }) => {
      expect(status).toBe(202);
      expect(json.quote_required).toBe(true);
      expect(json.reason).toBe('stories_estimated');
      expect(json.service).toBe('pest_control');
      expect(json.message).toMatch(/A home this size is priced by our team/);
      expect(json.message).not.toMatch(/Commercial/);
      ['per_application', 'monthly_total', 'annual_total', 'variance_low', 'variance_high'].forEach((field) => expect(json[field]).toBeUndefined());
      expect(storedEngineInput().storiesSource).toBe('default');
    };

    test('no record of the address: a posted count of 1 or 2 prices nothing', async () => {
      expectHeld(await calculate(12000, 1));
      expectHeld(await calculate(12000, 2));
      // A missing count is the one-floor default, held the same way.
      expectHeld(await calculate(12000, undefined));
    });

    test.each([
      ['the lookup fell back to one floor (nobody knew)', 1, { enriched: { stories: 1, storiesSource: 'default' }, propertyRecord: null }],
      ['the record says two floors and the request says one', 1, { enriched: { stories: 2, storiesSource: 'verified' }, propertyRecord: null }],
      ['the record says one floor and the request says three', 3, { enriched: { stories: 1, storiesSource: 'verified' }, propertyRecord: null }],
      ['the lookup flagged its own story count for a check', 2, { enriched: { stories: 2, storiesSource: 'verified', fieldVerifyFlags: [{ field: 'stories', priority: 'HIGH' }] }, propertyRecord: null }],
      ['the lookup may describe another address', 2, { enriched: { stories: 2, storiesSource: 'verified', fieldVerifyFlags: [{ field: 'address', priority: 'HIGH' }] }, propertyRecord: null }],
      ['the count is an AI estimate with no direct source', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _storiesEvidence: { basis: 'inferred', confidence: 'medium', sourceUrl: 'https://example.com/listing', sourceType: 'listing' } } }],
      ['the AI count names no evidence at all (no record)', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: null }],
      ['the AI count names no evidence at all (a record without it)', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { stories: 2, _fieldEvidence: { squareFootage: { sourceType: 'county' } } } }],
      ['the AI count comes from an unknown source', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _fieldEvidence: { stories: { sourceType: 'unknown' } } } }],
      ['the AI count is a model inference', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _fieldEvidence: { stories: { sourceType: 'model_inference' } } } }],
      ['the record search marked its own count for a check', 2, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _fieldEvidence: { stories: { sourceType: 'county', fieldVerify: true } } } }],
    ])('%s', async (_name, posted, lookup) => {
      mockServerLookup = lookup;
      expectHeld(await calculate(12000, posted));
    });

    // With no lot the route prices on a stand-in lot of 4 x the home size: 48,000 sq ft here, above the engine's 40,000 sq ft lot
    // review. The engine lists that review BEFORE the story count on the pest line, and the route read reasons[0]: the homeowner
    // was told commercial properties need a manual quote, and the office notice said "commercial manual quote".
    test('no lot size either: the story-count hold still names the quote, never the lot review listed before it', async () => {
      const { notifyAdmin } = require('../services/notification-service');
      for (const size of [12000, 20000, 8000]) {
        notifyAdmin.mockClear();
        const held = await calculate(size, 1, { pest: { frequency: 'quarterly' } }, null);
        expectHeld(held);
        expect(storedEngineInput().lotSqFt).toBe(size * 4);
        const bodies = notifyAdmin.mock.calls.map((call) => String(call[2]));
        expect(bodies.some((body) => /needs property confirmation \(story count needs check\)/.test(body))).toBe(true);
        expect(bodies.some((body) => /commercial/i.test(body))).toBe(false);
      }
      // Lot size no longer pushes very_large_lot into manualReviewReasons; stories_estimated holds cleanly.
      const { generateEstimate } = require('../services/pricing-engine');
      await calculate(12000, 1, { pest: { frequency: 'quarterly' } }, null);
      const pest = generateEstimate(storedEngineInput()).lineItems.find((line) => line.service === 'pest_control');
      expect(pest.manualReviewReasons).not.toContain('very_large_lot');
      expect(pest.manualReviewReasons).toContain('stories_estimated');
      // One-time pest carries the same two reasons.
      const oneTime = await calculate(12000, 1, { oneTimePest: {} }, null);
      expect(oneTime.json).toMatchObject({ quote_required: true, service: 'one_time_pest', reason: 'stories_estimated' });
      expect(oneTime.json.message).toMatch(/A home this size is priced by our team/);
    });

    // The first held line names a multi-service quote, as on every website quote. One-time pest is listed after the recurring
    // lines, so a held lawn line beside it keeps its own service, reason and message.
    test('another service\'s held line listed before the pest line keeps its own reason', async () => {
      const both = await calculate(12000, 1, { oneTimePest: {}, lawn: { track: 'st_augustine' } }, null);
      expect(both.status).toBe(202);
      expect(both.json.service).toBe('lawn_care');
      expect(both.json.reason).not.toBe('stories_estimated');
      expect(both.json.message).not.toMatch(/Commercial/);
      // Recurring pest is the first line: with lawn beside it the story-count hold names the quote.
      const pestFirst = await calculate(12000, 1, { pest: { frequency: 'quarterly' }, lawn: { track: 'st_augustine' } }, null);
      expect(pestFirst.json).toMatchObject({ quote_required: true, service: 'pest_control', reason: 'stories_estimated' });
    });

    test('one-time pest is held the same way: its price is built from the same footprint', async () => {
      const held = await calculate(12000, 1, { oneTimePest: {} });
      expect(held.status).toBe(202);
      expect(held.json).toMatchObject({ quote_required: true, service: 'one_time_pest', reason: 'stories_estimated' });
      expect(held.json.message).toMatch(/A home this size is priced by our team/);
      expect(held.json.per_application).toBeUndefined();
      expect(held.json.onetime_total).toBeUndefined();
    });

    test('the office notice files it as a home to confirm, never as a commercial quote', async () => {
      const { notifyAdmin } = require('../services/notification-service');
      notifyAdmin.mockClear();
      await calculate(12000, 1);
      const bodies = notifyAdmin.mock.calls.map((call) => String(call[2]));
      expect(bodies.some((body) => /needs property confirmation \(story count needs check\)/.test(body))).toBe(true);
      expect(bodies.some((body) => /commercial/i.test(body))).toBe(false);
    });
  });

  describe('a home above the table prices when the server\'s own record confirms the posted story count', () => {
    test.each([
      ['a staff-verified count', 1, 180, { enriched: { stories: 1, storiesSource: 'verified' }, propertyRecord: null }],
      ['a staff-verified two-story count', 2, 132, { enriched: { stories: 2, storiesSource: 'verified' }, propertyRecord: null }],
      ['a building-permit count', 2, 132, { enriched: { stories: 2, storiesSource: 'permit' }, propertyRecord: null }],
      ['the AI stories fallback\'s direct answer', 2, 132, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _storiesEvidence: { basis: 'direct', confidence: 'high', sourceUrl: 'https://example.com/parcel/1', sourceType: 'county' } } }],
      ['a record-search count with county field evidence', 2, 132, { enriched: { stories: 2, storiesSource: 'ai' }, propertyRecord: { _fieldEvidence: { stories: { sourceType: 'county', fieldVerify: false } } } }],
      ['a record-search count with listing field evidence (list form)', 1, 180, { enriched: { stories: 1, storiesSource: 'ai' }, propertyRecord: { _fieldEvidence: { stories: [{ sourceType: 'listing' }] } } }],
    ])('%s', async (_name, posted, perVisit, lookup) => {
      mockServerLookup = lookup;
      const { status, json } = await calculate(12000, posted);
      expect(status).toBe(200);
      expect(json.quote_required).toBeFalsy();
      expect(json.per_application).toBe(perVisit);
      expect(storedEngineInput().storiesSource).toBeUndefined();
    });
  });

  test('at or under 5,500 sq ft nothing changes: the posted count prices with no record, and across the line the quote is held', async () => {
    const atTable = await calculate(5500, 1);
    expect(atTable.status).toBe(200);
    expect(atTable.json.per_application).toBe(128);
    expect(storedEngineInput().storiesSource).toBeUndefined();
    // Two floors at the same size is the lower footprint price, as on main.
    const twoFloors = await calculate(5500, 2);
    expect(twoFloors.status).toBe(200);
    expect(twoFloors.json.per_application).toBeLessThan(128);
    const over = await calculate(5501, 1);
    expect(over.status).toBe(202);
    expect(over.json.reason).toBe('stories_estimated');
  });

  test('a quote without pest for such a home prices now and carries the mark, so pest added to it later is held', async () => {
    const baitOnly = await calculate(12000, 1, { rodentBait: {} });
    expect(baitOnly.status).toBe(200);
    expect(baitOnly.json.quote_required).toBeFalsy();
    const input = storedEngineInput();
    expect(input.storiesSource).toBe('default');
    const { generateEstimate } = require('../services/pricing-engine');
    const later = generateEstimate({ ...input, services: { ...input.services, pest: { frequency: 'quarterly' } } });
    const pest = later.lineItems.find((line) => line.service === 'pest_control');
    expect(pest.requiresManualReview).toBe(true);
    expect(pest.manualReviewReasons).toContain('stories_estimated');
  });

  test('a home above the 20,000 sq ft ceiling keeps its own reason and takes no story-count mark', async () => {
    const { json } = await calculate(24000, 2);
    expect(json.reason).toBe('home_size_above_public_limit');
    expect(storedEngineInput().storiesSource).toBeUndefined();
  });
});
