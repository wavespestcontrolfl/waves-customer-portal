/**
 * Bed bug prices of 2026-12-28 (owner, new quotes only): heat by the sq ft heated, $250 for spray with heat, $549 first chemical room.
 * A quote already made keeps its price. Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine');
const replay = require('../services/estimate-floor-signal-replay');
const { applyUnchangedRevisionPricingKnobs } = require('../services/estimate-tree-shrub-knob-replay');
const { sanitizeClientIdentityFields } = require('../services/estimate-client-identity-fields');
const { extractEngineInputs } = require('../routes/estimate-public');
const { buildEstimateSendSnapshot } = require('../routes/admin-estimates');
// The prices here were worked out with 20 minutes of driving. price-drive-time-12.test.js has the prices at today's 12.
require('../services/pricing-engine/constants').GLOBAL.DRIVE_TIME = 20;

const JOB = { rooms: 1, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily' };
const input = (bedBug, extra = {}) => ({ homeSqFt: 1500, stories: 1, lotSqFt: 7500, propertyType: 'single_family', ...extra, services: { bedBug: { ...JOB, ...bedBug } } });
const lineOf = (estimate) => estimate.lineItems.find((row) => row.service === 'bed_bug');
const line = (bedBug, extra) => lineOf(generateEstimate(input(bedBug, extra)));
const HEAT = { method: 'HEAT', equipment: 'INHOUSE', heatScope: 'ROOMS_ONLY' };
const CHEMICAL = { method: 'CHEMICAL' };

describe('new quotes', () => {
  test.each([
    [100, 1295], [200, 1295], [201, 1395], [300, 1395], [301, 1495], [400, 1495], [401, 1595], [500, 1595], [501, 1695], [600, 1695],
  ])('heat for %i sq ft is $%i, and $250 more with spray, for any number of rooms and any home size', (heatAreaSqFt, price) => {
    for (const rooms of [1, 3]) {
      for (const homeSqFt of [900, 1500, 3500]) {
        expect(line({ ...HEAT, rooms, heatAreaSqFt }, { homeSqFt })).toMatchObject({ price, quoteRequired: false, requiresManualReview: false });
        expect(line({ ...HEAT, method: 'HYBRID', rooms, heatAreaSqFt }, { homeSqFt }).price).toBe(price + 250);
      }
    }
  });

  test('over 600 sq ft and a missing size are custom quotes, never a price', () => {
    expect(line({ ...HEAT, heatAreaSqFt: 601 })).toMatchObject({ quoteRequired: true, reason: 'HEAT_OVER_600_SQ_FT' });
    expect(line(HEAT)).toMatchObject({ quoteRequired: true, reason: 'HEAT_AREA_REQUIRED' });
    expect(line({ ...HEAT, heatScope: 'WHOLE_HOME' })).toMatchObject({ quoteRequired: true, reason: 'HEAT_OVER_600_SQ_FT' });
    expect(line({ ...HEAT, heatScope: 'WHOLE_HOME' }, { homeSqFt: 550 }).price).toBe(1695);
  });

  test('heat done by a vendor is still their cost x 1.25', () => {
    expect(line({ ...HEAT, equipment: 'SUBCONTRACT', subcontractCost: 1200 }).price).toBe(1500);
  });

  test('the first chemical room starts at $549, added rooms stay $349, and a job already above it is unchanged', () => {
    expect([1, 2, 3].map((rooms) => line({ ...CHEMICAL, rooms }).price)).toEqual([549, 898, 1247]);
    expect(line({ ...CHEMICAL, severity: 'moderate' }).price).toBe(644);
    expect(line({ ...CHEMICAL, severity: 'heavy' }).price).toBe(729);
  });
});

describe('a quote already made', () => {
  const OLD = { legacyBedBugPrices1228: true };
  const unstamped = (value) => JSON.parse(JSON.stringify(value, (key, v) => (key === 'legacyBedBugPrices1228' ? undefined : v)));
  const reopened = (estData) => lineOf(generateEstimate(extractEngineInputs(estData)));
  const JOBS = [['chemical', CHEMICAL, 449], ['heat', HEAT, 1150], ['heat and spray', { ...HEAT, method: 'HYBRID' }, 1400]];

  test.each(JOBS)('%s keeps its price, stamped or not, whole, inputs only or sent', async (_name, job, price) => {
    const made = { engineInputs: input(job), engineResult: generateEstimate(input(job, OLD)) };
    expect(lineOf(made.engineResult)).toMatchObject({ price, legacyBedBugPrices1228: true });
    for (const estData of [made, unstamped(made), { engineInputs: input(job) }]) {
      expect(reopened(estData).price).toBe(price);
      const sent = await buildEstimateSendSnapshot({ id: 'est-1', status: 'sending', estimate_data: estData }, () => new Date('2026-12-29T12:00:00Z'), { delivered: false });
      expect(sent.sendSnapshot.legacyBedBugPrices1228).toBe(true);
      expect(reopened({ engineInputs: input(job), sendSnapshot: sent.sendSnapshot }).price).toBe(price);
    }
  });

  test('a new quote reopens at its new price', () => {
    const job = { ...HEAT, heatAreaSqFt: 250 };
    const made = { engineInputs: input(job), engineResult: generateEstimate(input(job)) };
    expect(made.engineResult.pricingMetadata.legacyBedBugPrices1228).toBe(false);
    expect(reopened(made).price).toBe(1395);
  });

  test('a staff revision stays on the old prices; bed bug work added to a quote that never had it is new', () => {
    const revise = (saved, extra = {}) => {
      const next = applyUnchangedRevisionPricingKnobs(input(CHEMICAL, extra), saved, saved && { status: 'sent', pricing_authority: 'SERVER' });
      return lineOf(generateEstimate(next)).price;
    };
    const old = unstamped({ engineInputs: input(CHEMICAL), engineResult: generateEstimate(input(CHEMICAL, OLD)) });
    const fresh = { engineInputs: input(CHEMICAL), engineResult: generateEstimate(input(CHEMICAL)) };
    const pestOnly = { engineInputs: { homeSqFt: 1500, services: { pest: { frequency: 'quarterly' } } }, engineResult: { lineItems: [{ service: 'pest_control', price: 117 }] } };
    expect(revise(old)).toBe(449);
    expect(revise(fresh)).toBe(549);
    expect(revise(pestOnly)).toBe(549);
    expect(revise(null)).toBe(549);
    expect(line(CHEMICAL, { ...OLD, addedServiceKeys: ['bed_bug'] }).price).toBe(549);
  });

  test('a posted stamp is dropped', () => {
    expect(sanitizeClientIdentityFields({ ...OLD, homeSqFt: 1500 })).not.toHaveProperty('legacyBedBugPrices1228');
  });

  test('a quote with no bed bug work has no signal', () => {
    expect(replay.savedFloorReplaySignals({ engineInputs: { services: { pest: {} } } }).legacyBedBugPrices1228).toBeUndefined();
    expect(replay.quotedBedBugRule({ engineInputs: { services: { pest: {} } } })).toEqual({});
  });
});
