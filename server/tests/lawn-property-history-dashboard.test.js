jest.mock('../models/db', () => jest.fn());
jest.mock('../services/lawn-assessment-history', () => ({
  visitEligibility: jest.fn().mockResolvedValue({ propertyId: 'fixture-property' }),
  eligibleVisitIds: jest.fn().mockResolvedValue(['fixture-visit']),
  latestForCustomer: jest.fn(),
}));
jest.mock('../services/turf-height-service', () => ({
  getLatestTurfHeight: jest.fn().mockResolvedValue(null),
  getTurfHeightTrend: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/photos', () => ({ getViewUrl: jest.fn() }));
jest.mock('../services/fawn-weather', () => ({
  getSeasonalContext: jest.fn(() => ({})), getPressureSignals: jest.fn(() => []),
}));

const db = require('../models/db');
const history = require('../services/lawn-assessment-history');
const router = require('../routes/lawn-health');
const dashboard = router.stack.find((layer) => layer.route?.path === '/:customerId').route.stack[0].handle;

test('the scoped dashboard dates the latest visit by its visit date and carries no score', async () => {
  const original = process.env.GATE_LAWN_PROPERTY_HISTORY;
  process.env.GATE_LAWN_PROPERTY_HISTORY = 'true';
  const assessments = [
    { id: 'fixture-first', visit_date: '2026-01-01', service_date: '2026-03-05' },
    { id: 'fixture-last', visit_date: '2026-02-01', service_date: '2026-03-06' },
  ].map((row) => ({ ...row, turf_density: 70, weed_suppression: 60, color_health: 70, stress_damage: 50, overall_score: 64, fawn_temp_f: 75,
    ai_summary: 'Color is even. Weed suppression is the lowest score at 58%.',
    observations: 'Dollarweed by the walk. Turf density 70%.',
    recommendations: JSON.stringify({ customerTip: 'Mow at 4 inches. Your score is 64/100.', nextVisitFocus: 'Weeds' }) }));
  history.latestForCustomer.mockResolvedValue(assessments);
  db.mockImplementation((table) => {
    if (table !== 'lawn_assessment_photos') throw new Error(`Unexpected table ${table}`);
    // Thenable like a knex builder: the gallery ends in .limit(); the
    // before/after pairing query is awaited directly.
    const query = { where: () => query, orderByRaw: () => query, limit: async () => [], then: (resolve, reject) => Promise.resolve([]).then(resolve, reject) };
    return query;
  });
  const res = { json: jest.fn() };
  const next = jest.fn();
  try {
    await dashboard({ params: { customerId: 'fixture-customer' }, customerId: 'fixture-customer' }, res, next);
    expect(next).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload.latestVisit).toMatchObject({ assessmentDate: '2026-02-01', aiSummary: 'Color is even.', observations: 'Dollarweed by the walk.' });
    expect(payload.recommendations).toEqual({ customerTip: 'Mow at 4 inches.', nextVisitFocus: 'Weeds' });
    // Null, not absent: an app still open from before the change shows its "no assessment yet" state.
    expect(payload).toMatchObject({ scores: null, initialScores: null });
    for (const key of ['trend', 'beforeAfter', 'neighborBenchmark', 'nextMilestone']) expect(payload).not.toHaveProperty(key);
    expect(JSON.stringify({ ...payload, scores: undefined, initialScores: undefined })).not.toMatch(/score|density|suppression|%/i);
    expect(assessments[0].service_date).toBe('2026-03-05');
  } finally {
    if (original === undefined) delete process.env.GATE_LAWN_PROPERTY_HISTORY;
    else process.env.GATE_LAWN_PROPERTY_HISTORY = original;
  }
});

test('no season note promises or excuses a score', () => {
  const { getSeasonalContext } = jest.requireActual('../services/fawn-weather');
  for (let month = 1; month <= 12; month += 1) {
    const note = getSeasonalContext(month, {});
    expect(note.expectation).toBeTruthy();
    expect(JSON.stringify(note)).not.toMatch(/score/i);
  }
});
