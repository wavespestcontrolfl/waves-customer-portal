// Prices plan 12 minutes of driving a visit, the same number as the margins (owner 2027-01-01).
const { GLOBAL } = require('../services/pricing-engine/constants');
const { priceBedBugTreatment, pricePreSlabTermiticide } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine');
const migration = require('../models/migrations/20270101140000_price_drive_time_12');

const at = (minutes, price) => {
  const saved = GLOBAL.DRIVE_TIME;
  GLOBAL.DRIVE_TIME = minutes;
  try { return price(); } finally { GLOBAL.DRIVE_TIME = saved; }
};

test('prices and margins plan the same drive', () => {
  expect(GLOBAL.DRIVE_TIME).toBe(12);
  expect(GLOBAL.DRIVE_TIME).toBe(GLOBAL.REPORTING_DRIVE_MINUTES);
});

describe('what the change moves', () => {
  const bedBug = (severity) => priceBedBugTreatment({ footprint: 2000, stories: 1 },
    { rooms: 1, method: 'CHEMICAL', severity, prepStatus: 'ready', occupancyType: 'singleFamily' }).price;
  test.each([['light', 576, 576], ['moderate', 677, 663], ['heavy', 765, 749]])('bed bugs, one room, %s', (severity, before, now) => {
    expect(at(20, () => bedBug(severity))).toBe(before);
    expect(bedBug(severity)).toBe(now);
  });

  const slab = (slabSqFt, jobContext) => pricePreSlabTermiticide({ slabSqFt }, { jobContext }).price;
  test.each([[200, 231, 223], [1000, 513, 504], [5000, 2044, 2035]])('pre-slab alone, %i sq ft; none on a shared trip', (sqFt, before, now) => {
    expect(at(20, () => slab(sqFt, 'standalone'))).toBe(before);
    expect(slab(sqFt, 'standalone')).toBe(now);
    expect(slab(sqFt, 'sameTripAddOn')).toBe(at(20, () => slab(sqFt, 'sameTripAddOn')));
  });

  test('no recurring plan price moves', () => {
    const totals = () => generateEstimate({
      homeSqFt: 2200, stories: 1, lotSqFt: 10000, propertyType: 'single_family', bedArea: 1400,
      services: { lawn: { track: 'st_augustine', tier: 'enhanced' }, pest: { frequency: 'quarterly' }, treeShrub: { tier: 'standard' }, mosquito: { tier: 'seasonal9' }, termite: {}, rodentBait: {} },
    }).lineItems.map(({ service, annual, price }) => [service, annual, price]);
    expect(totals()).toEqual(at(20, totals));
    expect(totals().length).toBeGreaterThanOrEqual(6);
  });
});

describe('the Settings row', () => {
  const fakeKnex = (value) => {
    const state = { data: { value, unit: 'min' }, audits: [] };
    const knex = (table) => {
      const query = {
        where: () => query,
        orderBy: () => query,
        first: async () => (table === 'pricing_config' ? { data: state.data } : state.audits.at(-1)),
        update: async ({ data }) => { state.data = JSON.parse(data); },
        insert: async (row) => { state.audits.push(row); },
      };
      return query;
    };
    knex.fn = { now: () => 'now' };
    return { knex, state };
  };

  test('20 becomes 12 with an audit row, and down puts it back', async () => {
    const { knex, state } = fakeKnex(20);
    await migration.up(knex);
    expect(state.data).toEqual({ value: 12, unit: 'min' });
    expect(state.audits).toHaveLength(1);
    await migration.down(knex);
    expect(state.data.value).toBe(20);
  });

  test('a value set in Settings since then stays, both ways', async () => {
    const { knex, state } = fakeKnex(15);
    await migration.up(knex);
    await migration.down(knex);
    expect(state.data.value).toBe(15);
    expect(state.audits).toHaveLength(0);
  });
});
