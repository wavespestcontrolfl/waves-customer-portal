/**
 * Lawn score scale 2 (GATE_LAWN_SCORE_SCALE_V2, owner 2026-10-24). The photo read
 * gives no score since 2026-12-23; the stamp still says which history a row joins,
 * so visits before and after the change stay in one list. Synthetic ids only.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));

const history = require('../services/lawn-assessment-history');
const { lastVisitScores } = require('../services/lawn-last-visit-scores');
const { lawnScoreScaleV2Live } = require('../config/feature-gates');

const ENV = ['GATE_LAWN_SCORE_SCALE_V2', 'GATE_LAWN_VISIT_ASSESSMENT', 'GATE_LAWN_PROPERTY_HISTORY', 'GATE_LAWN_ASSESSMENT_REFEREE'];
const saved = {};
beforeEach(() => {
  ENV.forEach((name) => { saved[name] = process.env[name]; delete process.env[name]; });
});
afterEach(() => {
  ENV.forEach((name) => { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; });
  jest.restoreAllMocks();
});
const on = () => {
  process.env.GATE_LAWN_SCORE_SCALE_V2 = 'true';
  process.env.GATE_LAWN_VISIT_ASSESSMENT = 'true';
  process.env.GATE_LAWN_PROPERTY_HISTORY = 'true';
};

describe('the gate', () => {
  test('is on only for exactly "true" with the visit assessment and property history gates on, read at call time', () => {
    expect(lawnScoreScaleV2Live()).toBe(false);
    on();
    expect(lawnScoreScaleV2Live()).toBe(true);
    process.env.GATE_LAWN_SCORE_SCALE_V2 = '1';
    expect(lawnScoreScaleV2Live()).toBe(false);
    on();
    delete process.env.GATE_LAWN_VISIT_ASSESSMENT;
    expect(lawnScoreScaleV2Live()).toBe(false);
    on();
    delete process.env.GATE_LAWN_PROPERTY_HISTORY;
    expect(lawnScoreScaleV2Live()).toBe(false);
  });
});

describe('history holds one score scale', () => {
  const SCOPE = { customerId: 'customer-a', propertyId: 'property-a' };
  const row = (id, date, scale) => ({
    id, customer_id: 'customer-a', service_id: `visit-${id}`, property_id: 'property-a',
    history_visit_id: `visit-${id}`, history_visit_customer_id: 'customer-a', history_visit_property_id: 'property-a',
    history_visit_date: date, service_date: date, confirmed_by_tech: true, created_at: `${date}T12:00:00Z`,
    ...(scale === undefined ? {} : { score_scale: scale }),
  });
  const rows = [row('jun', '2026-06-10'), row('aug', '2026-08-10', null), row('nov', '2026-11-10', 2), row('dec', '2026-12-10', 2)];
  const ids = (list) => list.map((r) => r.id);

  test('no scale-2 row: the history is unchanged', async () => {
    const legacy = rows.slice(0, 2);
    expect(ids(history.sameScoreScale(legacy))).toEqual(['jun', 'aug']);
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows: legacy }))).toEqual(['jun', 'aug']);
  });

  test('the newest row decides without a current visit; a current visit decides for itself; a named scale wins', async () => {
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows }))).toEqual(['nov', 'dec']);
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows, current: rows[3] }))).toEqual(['nov', 'dec']);
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows, current: rows[1] }))).toEqual(['jun', 'aug']);
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows, scoreScale: 1 }))).toEqual(['jun', 'aug']);
    expect(ids(await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows: rows.slice(0, 2), scoreScale: 2 }))).toEqual([]);
  });

  test('progress at the first scale-2 visit has no previous and its own baseline', async () => {
    const current = rows[2];
    const list = await history.propertyHistory({ customerId: 'customer-a', scope: SCOPE, rows, current });
    expect(ids(list)).toEqual(['nov']);
    const scored = list.map((r) => ({ ...r, turf_density: 80, weed_suppression: 80, color_health: 80, stress_damage: 80 }));
    expect(history.progress(scored, scored[0])).toMatchObject({ previousScore: null, previousDelta: null, baselineDelta: 0 });
  });

  test('the Last visit row asks the history for the scale of the visit being read', async () => {
    process.env.GATE_LAWN_PROPERTY_HISTORY = 'true';
    const spy = jest.spyOn(history, 'historyBeforeVisit').mockResolvedValue({ previous: null });
    const visit = { id: 'visit-x', customer_id: 'customer-a', scheduled_date: '2026-12-20' };
    expect(await lastVisitScores(visit, {}, { scoreScale: 2 })).toBeNull();
    expect(spy).toHaveBeenCalledWith({ customerId: 'customer-a', scheduledService: visit, throughVisitDate: '2026-12-20', scoreScale: 2 }, {});
    await lastVisitScores(visit, {});
    expect(spy.mock.calls[1][0]).toMatchObject({ scoreScale: undefined });
  });
});
