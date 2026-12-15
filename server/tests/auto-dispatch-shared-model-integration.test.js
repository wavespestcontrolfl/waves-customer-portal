// End-to-end current-vs-candidate comparison on the ONE shared model
// (GATE_AUTO_DISPATCH_SHARED_MODEL, owner-approved 2026-09-26 dispatch
// backlog item 3): wires the REAL candidate-slots.js + scoring.js +
// route-model.js together through index.js's evaluatePlacement, with only
// find-time's slot search mocked. Uses REAL geo (route-optimizer is NOT
// mocked here) so "near" and "far" placements produce genuinely different
// drive/cluster numbers.
jest.mock('../services/scheduling/find-time', () => ({ findAvailableSlots: jest.fn() }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
// The SLOT_TAKEN pre-filter now calls the writer's OWN read-only conflict
// probe directly (Codex pre-push structural fix) rather than going through
// ctx.db — mocked to report no conflicts so these tests exercise the SCORE
// comparison, not occupancy. visit-groups' predictMemberWindows stays real
// (pure); these services carry no visit_id, so it is never reached anyway.
jest.mock('../services/rebooker', () => ({
  probeMoveConflicts: jest.fn().mockResolvedValue({ rows: [], snapshot: [] }),
  occupancyProbeEnd: jest.requireActual('../services/rebooker').occupancyProbeEnd,
}));
jest.mock('../services/visit-groups', () => ({
  openMembers: jest.fn(),
  predictMemberWindows: jest.requireActual('../services/visit-groups').predictMemberWindows,
}));

const { findAvailableSlots } = require('../services/scheduling/find-time');
const { _internals: { evaluatePlacement } } = require('../services/auto-dispatch');

const ORIGINAL_SHARED_GATE = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
beforeEach(() => {
  process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
  jest.clearAllMocks();
});
afterAll(() => {
  if (ORIGINAL_SHARED_GATE === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL; else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = ORIGINAL_SHARED_GATE;
});

const PREFS = {
  preferred_day_indexes: [], preferred_time_window: null, effective_time_window: null,
  blackout: null, service_category: 'general', raw_snapshot: null,
};
const CONFIG = { minScoreImprovement: 15, removeStabilityFloor: 35 };

function stopRow(id, windowStart, windowEnd, lat, lng, { date = '2026-08-11', tech = 't2' } = {}) {
  return {
    id, window_start: windowStart, window_end: windowEnd, status: 'confirmed',
    estimated_duration_minutes: 60, svc_lat: lat, svc_lng: lng, scheduled_date: date, technician_id: tech,
  };
}

// Sequenced db mock: call 1 = sibling-date query, call 2 = the current day's
// OTHER stops (the shared model's loadDayStops; the current placement is read
// before the candidates are filtered so a visit in overlap can be given its
// same-day hours), call 3+ = the candidate tech-days' OTHER stops (one batched read).
function sequencedDb(candidateStops, currentStops) {
  let call = 0;
  return (table) => {
    const c = {};
    ['where', 'whereNot', 'whereNotIn', 'whereNotNull', 'whereIn', 'whereBetween', 'orWhere', 'leftJoin', 'orderBy', 'first']
      .forEach((m) => { c[m] = () => c; });
    if (table !== 'scheduled_services') {
      c.select = async () => [];
      return c;
    }
    call += 1;
    const n = call;
    c.select = async () => {
      if (n === 1) return [];
      if (n === 2) return currentStops;
      return candidateStops;
    };
    return c;
  };
}

function ctxWith(db) {
  return {
    db,
    nowDate: new Date('2026-06-19T16:00:00Z'),
    lockWindowDays: 14,
    lookaheadDays: 90,
    dateToleranceDays: 30,
    topN: 60,
    capabilityFor: () => 'qualified',
  };
}

test('a visit already well placed (tight, clustered current day) does NOT move to a far, empty candidate day', async () => {
  const SVC = { id: 's1', customer_id: 'c1', scheduled_date: '2026-08-04', technician_id: 't1',
    window_start: '09:00', estimated_duration_minutes: 60, lat: 27.40, lng: -82.50,
    auto_dispatch_change_count: 0 };
  // Current day: two neighbors immediately around the visit, close by (same
  // small neighborhood) — low detour, high cluster share.
  const currentStops = [
    stopRow('n1', '08:00', '09:00', 27.401, -82.501, { date: '2026-08-04', tech: 't1' }),
    stopRow('n2', '10:00', '11:00', 27.399, -82.499, { date: '2026-08-04', tech: 't1' }),
  ];
  findAvailableSlots.mockResolvedValue({
    slots: [
      // A far-away, empty day for a DIFFERENT technician — nothing to
      // cluster with, and a long trip out from HQ.
      { date: '2026-08-11', technician: { id: 't2', name: 'B' }, start_time: '09:00', end_time: '10:00', detour_minutes: 0, total_drive_minutes: 0, stops_that_day: 0, score: 0 },
    ],
  });
  const db = sequencedDb([], currentStops); // candidate day has NO other stops
  const result = await evaluatePlacement(SVC, PREFS, ctxWith(db), CONFIG, '2026-06-20');

  expect(result.kind).toBe('no_change');
  expect(result.reason_code).toBe('NO_SCORE_IMPROVEMENT');
  expect(result.audit.routeMetrics.model).toBe('shared_v1');
});

test('a clearly better clustered day wins over a poorly-placed current day', async () => {
  const SVC = { id: 's1', customer_id: 'c1', scheduled_date: '2026-08-04', technician_id: 't1',
    window_start: '12:00', estimated_duration_minutes: 60, lat: 27.50, lng: -82.50,
    auto_dispatch_change_count: 0 };
  // Current day: the visit's only neighbor is far away (different part of
  // the county) — a big detour, and nothing nearby to cluster with.
  const currentStops = [stopRow('far', '07:00', '08:00', 27.10, -82.10, { date: '2026-08-04', tech: 't1' })];
  // Candidate day: two neighbors immediately around the candidate window,
  // right next to the visit's own location — tight insertion, full cluster
  // credit.
  const candidateStops = [
    stopRow('near1', '08:00', '09:00', 27.501, -82.501),
    stopRow('near2', '10:00', '11:00', 27.499, -82.499),
  ];
  findAvailableSlots.mockResolvedValue({
    slots: [
      { date: '2026-08-11', technician: { id: 't2', name: 'B' }, start_time: '09:00', end_time: '10:00', detour_minutes: 0, total_drive_minutes: 0, stops_that_day: 2, score: 0 },
    ],
  });
  const db = sequencedDb(candidateStops, currentStops);
  const result = await evaluatePlacement(SVC, PREFS, ctxWith(db), CONFIG, '2026-06-20');

  expect(result.kind).toBe('move');
  expect(result.best.date).toBe('2026-08-11');
  expect(result.best.model).toBe('shared_v1');
  expect(result.audit.routeMetrics.model).toBe('shared_v1');
  // The clustered candidate's detour is genuinely lower than the current
  // placement's (both computed by the SAME route-model.js function).
  expect(result.audit.routeMetrics.candidate_detour_minutes).toBeLessThan(result.audit.routeMetrics.current_detour_minutes);
});

// Codex pre-push P1: an eligible recurring visit can carry technician_id
// NULL. Its current placement must read the same single-tech day candidates
// are scored on (the one active tech's stops + unassigned stops), not an
// empty day — otherwise a well-clustered unassigned visit scores as a lone
// HQ round trip and any comparable candidate falsely clears the threshold.
test('an UNASSIGNED visit on a clustered day scores that day, so an equally clustered candidate does not move it', async () => {
  const SVC = { id: 's1', customer_id: 'c1', scheduled_date: '2026-08-04', technician_id: null,
    window_start: '09:00', estimated_duration_minutes: 60, lat: 27.40, lng: -82.50,
    auto_dispatch_change_count: 0 };
  const near = (id, start, end, date, tech) => stopRow(id, start, end, 27.401, -82.501, { date, tech });
  const currentStops = [near('n1', '08:00', '09:00', '2026-08-04', 't1'), near('n2', '10:00', '11:00', '2026-08-04', null)];
  const candidateStops = [near('c1', '08:00', '09:00', '2026-08-11', 't1'), near('c2', '10:00', '11:00', '2026-08-11', null)];
  findAvailableSlots.mockResolvedValue({
    slots: [{ date: '2026-08-11', technician: { id: 't1', name: 'A' }, start_time: '09:00', end_time: '10:00', detour_minutes: 0, total_drive_minutes: 0, stops_that_day: 2, score: 0 }],
  });
  // scheduled_services: call 1 = sibling-date query, call 2 = candidate
  // tech-days, call 3 = the current day. technicians = the one active tech.
  let ssCall = 0;
  const db = (table) => {
    const c = {};
    ['where', 'whereNot', 'whereNotIn', 'whereNotNull', 'whereIn', 'whereBetween', 'orWhere', 'leftJoin', 'orderBy', 'first']
      .forEach((m) => { c[m] = () => c; });
    if (table !== 'technicians' && table !== 'scheduled_services') {
      c.select = async () => [];
      return c;
    }
    const n = table === 'technicians' ? 0 : (ssCall += 1);
    c.select = async () => {
      if (n === 0) return [{ id: 't1' }];
      if (n === 1) return [];
      return n === 2 ? candidateStops : currentStops;
    };
    return c;
  };
  const result = await evaluatePlacement(SVC, PREFS, ctxWith(db), CONFIG, '2026-06-20');

  expect(result.kind).toBe('no_change');
  expect(result.reason_code).toBe('NO_SCORE_IMPROVEMENT');
  expect(result.audit.routeMetrics.current_score_breakdown.density_score).toBe(10); // clustered, not an empty day
});

test('scoreOnSharedModel classifies the complete moving sibling unit so mixed lawn+pest units stay neutral', () => {
  const { _internals: { scoreOnSharedModel } } = require('../services/auto-dispatch/candidate-slots');
  const service = {
    id: 'svc-lawn', customer_id: 'c1', property_id: 'prop-1', service_type: 'Lawn Care',
    window_start: '09:00', estimated_duration_minutes: 60, lat: 27.43, lng: -82.40,
  };
  const geo = { lat: 27.43, lng: -82.40 };
  const cand = { date: '2026-08-11', technician_id: 't1', start_time: '09:00', end_time: '10:00' };
  const lawnDayStops = [
    { id: 'other-lawn', customer_id: 'c2', service_type: 'Lawn Care', startMin: 480, endMin: 540, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40 },
  ];
  const placement = { targets: [{ id: 'sib-1', start: '09:00', end: '10:00' }] };

  // Mixed Lawn Care + Pest Control moving together stays neutral (no service_family_tie).
  const mixed = scoreOnSharedModel(
    service, geo, cand, lawnDayStops,
    [{ id: 'sib-1', customer_id: 'c1', service_type: 'Pest Control', window_start: '09:00', estimated_duration_minutes: 60 }],
    placement,
  );
  expect(mixed.service_family_tie).toBeUndefined();

  // Same-family Lawn Care + Tree & Shrub moving together gets +1.5 on an all-lawn day.
  const sameFamily = scoreOnSharedModel(
    service, geo, cand, lawnDayStops,
    [{ id: 'sib-1', customer_id: 'c1', service_type: 'Tree & Shrub', window_start: '09:00', estimated_duration_minutes: 60 }],
    placement,
  );
  expect(sameFamily.service_family_tie).toBe(1.5);

  // Lawn Care visit carrying a stored Pest Control add-on stays neutral (no service_family_tie).
  const withPestAddon = scoreOnSharedModel(
    service, geo, cand, lawnDayStops, [], { targets: [] }, undefined, 0,
    [{ service_type: 'Pest Control' }],
  );
  expect(withPestAddon.service_family_tie).toBeUndefined();

  // Same-house co-visit on an opposite-family day never takes a negative penalty.
  const pestDayStops = [
    { id: 'same-house-pest', technician_id: 't1', customer_id: 'c1', property_id: 'prop-1', service_type: 'Pest Control', startMin: 480, endMin: 540, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40 },
  ];
  const coVisit = scoreOnSharedModel(service, geo, cand, pestDayStops, [], { targets: [] });
  expect(coVisit.same_tech_co_visit).toBe(true);
  expect(coVisit.service_family_tie).toBeUndefined();
});

test('loadGroupContext selects sibling service_id and service_key_snapshot for catalog-based family resolution', async () => {
  const { _internals: { loadGroupContext } } = require('../services/auto-dispatch/candidate-slots');
  const visitGroups = require('../services/visit-groups');
  const openSpy = jest.spyOn(visitGroups, 'openMembers').mockResolvedValue([{ id: 's-pest' }, { id: 's-topdress' }]);
  let selectedCols = [];
  const fakeDb = (table) => {
    const chain = {
      whereIn() { return chain; },
      where() { return chain; },
      first: async () => ({ window_start: '09:00' }),
      select: async (...cols) => {
        if (table === 'scheduled_services') {
          selectedCols = cols.flat();
          return [{ id: 's-topdress', service_type: 'Top Dress', service_id: 'cat-td', service_key_snapshot: 'top_dress' }];
        }
        return [];
      },
    };
    return chain;
  };
  try {
    const ctx = await loadGroupContext(fakeDb, { id: 's-pest', visit_id: 'v1', service_type: 'Pest Control' });
    expect(selectedCols).toEqual(expect.arrayContaining(['service_id', 'service_key_snapshot']));
    expect(ctx.siblings[0]).toMatchObject({ service_id: 'cat-td', service_key_snapshot: 'top_dress' });
  } finally {
    openSpy.mockRestore();
  }
});

test('filterAndScoreSharedModelCandidates preserves catalog identity on day stops (e.g., Top Dress)', async () => {
  const { _internals: { filterAndScoreSharedModelCandidates } } = require('../services/auto-dispatch/candidate-slots');
  const topDressId = '11111111-1111-4111-8111-111111111111';
  let dayStopCols = [];
  const fakeDb = (table) => {
    const chain = {};
    ['where', 'whereNot', 'whereNotIn', 'whereNotNull', 'whereIn', 'orWhereIn', 'orWhereNull', 'leftJoin', 'orderBy', 'first']
      .forEach((m) => { chain[m] = () => chain; });
    chain.select = async (...cols) => {
      const flat = cols.flat();
      if (table === 'scheduled_services' && flat.includes('scheduled_services.service_type')) {
        dayStopCols = flat;
        return [{
          id: 'td-stop', customer_id: 'c2', technician_id: 't1', scheduled_date: '2026-08-11',
          window_start: '08:00', window_end: '09:00', estimated_duration_minutes: 60, status: 'confirmed',
          service_type: 'Top Dress', service_id: topDressId, service_key_snapshot: 'top_dress',
          svc_lat: 27.43, svc_lng: -82.40,
        }];
      }
      if (table === 'services') {
        return [{ id: topDressId, service_key: 'top_dress', category: 'lawn_care', name: 'Top Dress' }];
      }
      return [];
    };
    return chain;
  };
  const service = {
    id: 'svc-lawn', customer_id: 'c1', property_id: 'prop-1', service_type: 'Lawn Care',
    window_start: '09:00', estimated_duration_minutes: 60, lat: 27.43, lng: -82.40,
  };
  const kept = await filterAndScoreSharedModelCandidates(
    service,
    { lat: 27.43, lng: -82.40 },
    [{ date: '2026-08-11', technician_id: 't1', start_time: '09:00', end_time: '10:00' }],
    { db: fakeDb },
    {},
  );
  expect(dayStopCols).toEqual(expect.arrayContaining(['scheduled_services.service_id', 'scheduled_services.service_key_snapshot']));
  expect(kept).toHaveLength(1);
  expect(kept[0].service_family_tie).toBe(1.5);
});

test('scoreOnSharedModel passes route neighbors so mixed-day slots penalize avoidable switches', () => {
  const { _internals: { scoreOnSharedModel } } = require('../services/auto-dispatch/candidate-slots');
  const service = {
    id: 'svc-lawn', customer_id: 'c1', property_id: 'prop-1', service_type: 'Lawn Care',
    window_start: '09:00', estimated_duration_minutes: 60, lat: 27.43, lng: -82.40,
  };
  const geo = { lat: 27.43, lng: -82.40 };
  // Balanced day (120m Pest + 120m Lawn -> dominance = 0) isolates neighbor switches.
  const balancedDayStops = [
    { id: 'p1', customer_id: 'c2', service_type: 'Pest Control', startMin: 480, endMin: 540, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
    { id: 'p2', customer_id: 'c3', service_type: 'Pest Control', startMin: 600, endMin: 660, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
    { id: 'l1', customer_id: 'c4', service_type: 'Lawn Care', startMin: 780, endMin: 840, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
    { id: 'l2', customer_id: 'c5', service_type: 'Lawn Care', startMin: 900, endMin: 960, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
  ];

  // Inserting Lawn at 09:00 between two Pest stops incurs a neighbor switch penalty (-0.5 min).
  const betweenPest = scoreOnSharedModel(
    service, geo,
    { date: '2026-08-11', technician_id: 't1', start_time: '09:00', end_time: '10:00' },
    balancedDayStops, [], { targets: [] },
  );
  // Inserting Lawn at 14:00 between two Lawn stops incurs no neighbor switch penalty (0 min).
  const betweenLawn = scoreOnSharedModel(
    service, geo,
    { date: '2026-08-11', technician_id: 't1', start_time: '14:00', end_time: '15:00' },
    balancedDayStops, [], { targets: [] },
  );
  expect(betweenPest.service_family_tie).toBe(-0.5);
  expect(betweenLawn.service_family_tie).toBeUndefined();

  // Mixed-family physical neighbor stop (Lawn + Pest sharing visit_id) stays neutral.
  const mixedNeighborStops = [
    { id: 'm1', visit_id: 'v-mix', customer_id: 'c2', service_type: 'Pest Control', startMin: 480, endMin: 540, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
    { id: 'm2', visit_id: 'v-mix', customer_id: 'c2', service_type: 'Lawn Care', startMin: 480, endMin: 540, estimated_duration_minutes: 60, lat: 27.43, lng: -82.40, geo },
  ];
  const besideMixed = scoreOnSharedModel(
    service, geo,
    { date: '2026-08-11', technician_id: 't1', start_time: '09:00', end_time: '10:00' },
    mixedNeighborStops, [], { targets: [] },
  );
  expect(besideMixed.service_family_tie).toBeUndefined();
});
