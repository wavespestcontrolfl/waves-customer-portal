// July on the 12-visit lawn plan is a whole-lawn potassium feeding (owner 2026-12-30): LESCO Elite 0-0-50 at 1.0 lb per 1,000 sq ft, never
// its catalog default of 2.0. The 9-visit plan does not change. The staged rows are in lawn-v13-july-potassium.db.test.js.
const v13 = require('../config/lawn-protocol-v13.json');
const engine = require('../services/waveguard-plan-engine');
const { visitForCadence, unknownCadenceWarning, roundStepForPlan } = require('../services/lawn-program');
const { lawnVisitMethod } = require('../services/scheduling/lawn-visit-method');
const { spreaderSetting } = require('../services/spreader-settings');
const { PRODUCT, ROW } = require('../models/migrations/20261230223000_lawn_v13_july_potassium');

const TRACKS = ['st_augustine', 'bermuda', 'zoysia'];
const SCOUT = 'Scout visit: inspect the whole lawn and treat spots only, no whole-lawn tool';
const julyOf = (track) => v13[track].visits.find((visit) => visit.month === 'Jul');
function planVisit(track, date, recurring_pattern, perYear) {
  const service = { id: 's', customer_id: 'c', scheduled_date: date, recurring_pattern };
  const step = roundStepForPlan(service);
  const selected = engine.selectProtocolVisit({ track_key: track }, new Date(`${date}T16:00:00Z`), null, step ? { month: step.month } : {});
  return engine.visitForPlan(null, selected.visit, service, perYear, { track: selected.track, trackKey: selected.trackKey });
}

const saved = process.env.GATE_LAWN_V13;
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; });
afterEach(() => { if (saved === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = saved; });

describe.each(TRACKS)('%s', (track) => {
  test('the 12-visit July step is one line: the 0-0-50 at 1.0 lb by spreader', async () => {
    const { visit } = await planVisit(track, '2027-07-14', 'monthly', 12);
    expect(visit.primary).toBe(`${PRODUCT} — 1.0 lb per 1,000 sq ft (0.5 lb K2O), spreader`);
    const targets = engine.parseVisitNutrientTargets(visit.notes);
    expect([targets.targetNPer1000, targets.targetKPer1000]).toEqual([0, 0.5]);
    for (const words of [/Spreader visit/, /no N or P/, /deflector on/, /10 ft water band kept/, /storm or tropical watch/, /swept back onto the lawn/, /water it in soon after/]) expect(visit.notes).toMatch(words);
  });

  test.each([9, 6, 4])('a %i-visit July visit keeps the scout step: no whole-lawn product and no potassium target', async (perYear) => {
    const { visit } = await planVisit(track, '2027-07-14', null, perYear);
    expect([visit.primary, visit.notes]).toEqual([SCOUT, 'N rate: 0 lb N. No whole-lawn tool this month. No N or P from June 1 through September 30.']);
    expect(visit.secondary).toBe(julyOf(track).secondary);
  });

  test('the nine-round plan\'s July 13 round runs the August step, not the 0-0-50', async () => {
    const { visit } = await planVisit(track, '2027-07-13', 'lawn_rounds_9', 9);
    expect(visit.primary).toBe(v13[track].visits.find(({ month }) => month === 'Aug').primary);
    expect(JSON.stringify([visit.primary, visit.notes])).not.toMatch(/0-0-50|K rate: 0\.5/);
  });
});

test('the July row\'s 1 lb beats the catalog\'s 2 lb, and the spreader is set for 1 lb (#7, not #9)', () => {
  const product = { id: 'sop', name: PRODUCT, default_rate_per_1000: 2, rate_unit: 'lb', analysis_n: 0, analysis_k: 50 };
  const amount = engine.calculateProductAmount({ product, lawnSqft: 10000, areaFactor: 1, protocolRate: { rate: ROW.rate_per_1000, unit: ROW.rate_unit } });
  expect(amount).toMatchObject({ amount: 10, amountUnit: 'lb' });
  expect(spreaderSetting({ names: [PRODUCT], lbPer1000: ROW.rate_per_1000 }).setting).toBe(7);
});

test('a visit whose plan is not on file is told the July of the shorter plans has no whole-lawn product, never to use the scout words as a product', () => {
  const { visit, unknownCadence } = visitForCadence(julyOf('bermuda'), null);
  expect(visit.primary).toContain(PRODUCT);
  expect(unknownCadenceWarning(unknownCadence).message).toBe("This visit's lawn plan (applications a year) is not on file, so the plan keeps the 12x step. On a 4x or 6x or 9x plan, this visit has no whole-lawn product.");
});

test('visit times: July is a spreader visit on the monthly plan and a sprayer visit on every other plan', () => {
  for (const recurring_pattern of ['monthly', 'monthly_nth_weekday']) expect(lawnVisitMethod({ recurring_pattern, scheduled_date: '2027-07-14' })).toBe('granular');
  expect(lawnVisitMethod({ recurring_pattern: 'lawn_rounds_9', scheduled_date: '2027-07-13' })).toBe('spray');
  for (const recurring_pattern of ['every_6_weeks', 'bimonthly', null]) expect(lawnVisitMethod({ recurring_pattern, scheduled_date: '2027-07-14' })).toBe('spray');
});
