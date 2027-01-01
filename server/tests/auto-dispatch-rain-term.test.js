// Rain term, shadow only (owner 2026-11-26, GATE_AUTO_DISPATCH_RAIN_TERM): the forecast read, the day wetness, the
// per-visit verdict with its two landing floors, and the proof that off mode reads nothing and shadow moves nothing.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/auto-dispatch/candidate-slots', () => ({
  DAY_OPEN: 8 * 60, DAY_CLOSE: 17 * 60, findValidCandidateSlots: jest.fn(),
  // The writer's own read-only occupancy probe: keeps the slots it is given unless a test says taken.
  _internals: { filterAndScoreSharedModelCandidates: jest.fn(async (_svc, _geo, slots) => slots) },
}));
// The visit's stored services read is faked (no database here); rainFitFor stays the real classifier.
let mockCurrentType = 'Pest Control Service';
jest.mock('../services/scheduling/rain-fit', () => ({
  ...jest.requireActual('../services/scheduling/rain-fit'),
  // The move screens' reader (strict option tested in booking-rain-rank.test.js): the visit's own service by default.
  bookingRainPlan: jest.fn(async () => ({ services: [mockCurrentType], rainSpan: null })),
}));
// A shadow never calls apply.js (its grouped-move guard writes): every export is a spy the tests expect untouched.
jest.mock('../services/auto-dispatch/apply', () => ({
  previewGroupMove: jest.fn(), applyAutoDispatchMove: jest.fn(), makeMemberGuard: jest.fn(), makeMoveGuard: jest.fn(),
  unitMoveSize: jest.fn(), revalidatePlacement: jest.fn(),
}));
// The closure days (strict read, once per run): none unless a test says so.
jest.mock('../services/scheduling/blackout-dates', () => ({ getBlackoutDates: jest.fn(async () => new Set()) }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => {}) }));

const candidateSlots = require('../services/auto-dispatch/candidate-slots');
const db = require('../models/db');
const flexTier = require('../services/auto-dispatch/flex-tier');
const apply = require('../services/auto-dispatch/apply');
const rainFit = require('../services/scheduling/rain-fit');
const blackout = require('../services/scheduling/blackout-dates');
const rainTerm = require('../services/auto-dispatch/rain-term');
const { ZONE_COORDS } = require('../services/scheduling/forecast-zones');
const { recordAuditEvent } = require('../services/audit-log');
const gates = require('../config/feature-gates');

const TODAY = '2026-11-26';
const NOW = new Date('2026-11-26T09:10:00Z'); // 4:10 AM ET
const VISIT_DATE = '2026-11-29'; // 3 days out
const ENV = 'GATE_AUTO_DISPATCH_RAIN_TERM';

// Every hour of the given days, with the chance of rain per day.
function hoursFor(popByDay) {
  const out = [];
  for (const [day, pop] of Object.entries(popByDay)) {
    for (let h = 0; h < 24; h++) {
      out.push({ startTime: `${day}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance: pop });
    }
  }
  return out;
}

const WET_DAYS = {
  '2026-11-29': 90, '2026-11-30': 10, '2026-12-01': 85, '2026-12-02': 10,
};

const run = {
  runId: 'run9', today: TODAY, nowDate: NOW, config: { guardMode: 'flex' }, lockBoundary: '2026-11-28',
};

function visit(over = {}) {
  mockCurrentType = over.service_type || 'Pest Control Service';
  return {
    id: 'v1', scheduled_date: VISIT_DATE, technician_id: 't1', zone: 'sarasota', service_type: 'Pest Control Service', ...over,
  };
}

function flexGuard(service) {
  const neighbors = {};
  const window = flexTier.flexTierMoveWindow({
    origDate: service.scheduled_date, anchorDate: service.scheduled_date, today: TODAY, neighbors, radiusDays: 5,
  });
  return { window, meta: { mode: 'flex', anchor: service.scheduled_date, neighbors, radius_days: 5, window } };
}

const cand = (date, technician_id = 't1', start_time = '09:00') => ({
  date, technician_id, start_time, end_time: '10:00',
});
const freshEval = () => ({ kind: 'no_change', audit: { constraints: { lock_boundary: '2026-11-28' } } });

async function stateWith(read, extra = {}) {
  process.env[ENV] = 'shadow';
  return rainTerm.start(run, { read, readBackup: async () => null, readAlerts: async () => [], ...extra });
}

let prevEnv;
beforeEach(() => {
  jest.clearAllMocks();
  prevEnv = process.env[ENV];
  delete process.env[ENV];
});
afterEach(() => {
  if (prevEnv === undefined) delete process.env[ENV]; else process.env[ENV] = prevEnv;
});

describe('mode', () => {
  test.each([[undefined], ['false'], ['on'], [' shadow'], ['SHADOW'], ['TRUE'], [' true']])('%p is off: no forecast call, no state', async (value) => {
    if (value !== undefined) process.env[ENV] = value;
    const read = jest.fn();
    expect(gates.autoDispatchRainTermMode()).toBe('off');
    expect(await rainTerm.start(run, { read })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  test('exactly shadow records and exactly true enables live mode', () => {
    process.env[ENV] = 'shadow';
    expect(gates.autoDispatchRainTermMode()).toBe('shadow');
    process.env[ENV] = 'true';
    expect(gates.autoDispatchRainTermMode()).toBe('true');
  });

  test('off: the hook touches nothing and finish writes nothing', async () => {
    const evalResult = freshEval();
    const before = JSON.stringify(evalResult);
    await rainTerm.note(null, { service: visit(), evalResult, run });
    expect(JSON.stringify(evalResult)).toBe(before);
    expect(await rainTerm.finish(null, run)).toBeNull();
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(rainTerm.kept(evalResult)).toEqual({});
  });
});

describe('forecast read', () => {
  test('one free read per area, 10 s wait, one retry, unread areas listed', async () => {
    const calls = [];
    const read = jest.fn(async (lat, lng, opts) => {
      calls.push({ lat, lng, opts });
      if (lat === ZONE_COORDS.palmetto.lat) return null;
      return hoursFor(WET_DAYS);
    });
    const state = await stateWith(read);
    expect(state.unread).toEqual(['palmetto']);
    expect([...state.forecast.keys()].sort()).toEqual(Object.keys(ZONE_COORDS).filter((z) => z !== 'palmetto').sort());
    // Six areas, one extra try for the area that did not answer.
    expect(read).toHaveBeenCalledTimes(Object.keys(ZONE_COORDS).length + 1);
    expect(calls.every((c) => c.opts.fetchTimeoutMs === 10000)).toBe(true);
    expect([...state.forecast.get('sarasota').keys()]).toEqual(['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  });

  test('a read that throws leaves the area unread and never throws', async () => {
    const state = await stateWith(async () => { throw new Error('nws down'); });
    expect(state.unread.length).toBe(Object.keys(ZONE_COORDS).length);
    expect(state.forecast.size).toBe(0);
  });

  test('day wetness: the work-hour mean of clamp((chance - 30) / 50)', () => {
    expect(rainTerm.dayWetness(hoursFor({ [VISIT_DATE]: 90 }), VISIT_DATE)).toBe(1);
    expect(rainTerm.dayWetness(hoursFor({ [VISIT_DATE]: 30 }), VISIT_DATE)).toBe(0);
    expect(rainTerm.dayWetness(hoursFor({ [VISIT_DATE]: 55 }), VISIT_DATE)).toBeCloseTo(0.5, 5);
    // A day with no hours is unread, not dry.
    expect(rainTerm.dayWetness(hoursFor({ '2026-11-30': 90 }), VISIT_DATE)).toBeNull();
    expect(rainTerm.dayWetness(null, VISIT_DATE)).toBeNull();
    // Hours outside the work day do not count: rain at night only is a dry day.
    const nightOnly = hoursFor({ [VISIT_DATE]: 0 }).map((h) => (Number(h.startTime.slice(11, 13)) < 8 ? { ...h, rainChance: 100 } : h));
    expect(rainTerm.dayWetness(nightOnly, VISIT_DATE)).toBe(0);
    // Thunderstorms (>=40% PoP) and active Tropical Storm warnings read full wetness (1.0).
    const thunderDay = hoursFor({ [VISIT_DATE]: 45 }).map((h) => ({ ...h, hasThunder: true }));
    expect(rainTerm.dayWetness(thunderDay, VISIT_DATE)).toBe(1);
    const tropical = rainTerm._test.dayReading(hoursFor({ [VISIT_DATE]: 10 }), VISIT_DATE, [{
      event: 'Tropical Storm Warning', category: 'tropical_storm', moveTrigger: true,
      onset: `${VISIT_DATE}T07:00:00-05:00`, expires: `${VISIT_DATE}T19:00:00-05:00`,
    }]);
    expect(tropical).toEqual({ wetness: 1, complete: true });
  });

  test('P1-9: active severe NWS alert still populates day wetness when hourly forecast is unavailable', async () => {
    process.env[ENV] = 'shadow';
    const tsAlert = {
      event: 'Tropical Storm Warning', category: 'tropical_storm', moveTrigger: true,
      onset: `${VISIT_DATE}T07:00:00-05:00`, expires: `${VISIT_DATE}T19:00:00-05:00`,
    };
    const state = await rainTerm.start(run, {
      read: jest.fn(async () => null),
      readBackup: jest.fn(async () => null),
      readAlerts: jest.fn(async () => [tsAlert]),
    });
    expect(state.unread).toEqual([]);
    expect(state.forecast.get('sarasota').get(VISIT_DATE)).toBe(1);
    expect(state.forecast.get('sarasota').get('2026-11-30')).toBeNull();
  });
});

describe('per-visit verdict', () => {
  const allWet = async () => stateWith(async () => hoursFor(WET_DAYS));

  test('a wet outdoor day with a drier free slot: both floors recorded, nothing else changes', async () => {
    const state = await allWet();
    const service = visit();
    const guard = flexGuard(service);
    // 11-30 lands under both floors and is the nearest dry day. A slot with another technician is ignored.
    candidateSlots.findValidCandidateSlots.mockResolvedValue({
      candidates: [cand('2026-11-30'), cand('2026-12-02'), cand('2026-11-30', 't2'), cand('2026-12-01')],
    });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: { tierMeta: guard.meta }, guard, evalResult, run,
    });
    const row = evalResult.audit.constraints.rain_term;
    expect(row).toMatchObject({
      mode: 'shadow', area: 'sarasota', lead_days: 3, would_move: true, would_move_73h: true, reason: 'drier_date_found',
    });
    expect(row.current).toMatchObject({ date: VISIT_DATE, wetness: 1, score: 1 });
    expect(row.best_5day).toMatchObject({ date: '2026-11-30', wetness: 0 });
    expect(row.best_73h).toMatchObject({ date: '2026-11-30', wetness: 0 });
    // The rest of the audit is as the run left it.
    expect(evalResult.audit.constraints.lock_boundary).toBe('2026-11-28');
    expect(evalResult.kind).toBe('no_change');
  });

  test('a date only the 73-hour floor allows: would_move stays false', async () => {
    const state = await stateWith(async () => hoursFor({ '2026-11-29': 10, '2026-11-30': 90, '2026-12-01': 85, '2026-12-02': 10 }));
    const service = visit({ scheduled_date: '2026-11-30' });
    const guard = flexGuard(service);
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29')] });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard, evalResult, run,
    });
    const row = evalResult.audit.constraints.rain_term;
    expect(row).toMatchObject({
      would_move: false, would_move_73h: true, best_5day: null, reason: 'drier_date_only_with_73h_floor',
    });
    expect(row.best_73h.date).toBe('2026-11-29');
    expect(state.counts.would_move_73h_only).toBe(1);
  });

  test('a date that is wet too is no answer', async () => {
    const state = await allWet();
    const service = visit();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-01')] });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run,
    });
    expect(evalResult.audit.constraints.rain_term).toMatchObject({ would_move: false, best_5day: null, best_73h: null, reason: 'no_drier_date' });
  });

  test('the drier-date search runs with the arrival search on, no road reader, and the run ctx untouched', async () => {
    const state = await stateWith(async () => hoursFor({ '2026-11-29': 10, '2026-11-30': 90, '2026-12-01': 85, '2026-12-02': 10 }));
    const service = visit({ scheduled_date: '2026-11-30' });
    const guard = flexGuard(service);
    const ctx = { arrivalSearch: false, roadTravel: { lookup: jest.fn() }, tierWindow: guard.window, tierMeta: guard.meta };
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [] });
    await rainTerm.note(state, {
      service, prefs: { p: 1 }, ctx, guard, evalResult: freshEval(), run,
    });
    expect(candidateSlots.findValidCandidateSlots).toHaveBeenCalledTimes(1);
    const [, prefsArg, searchCtx] = candidateSlots.findValidCandidateSlots.mock.calls[0];
    expect(prefsArg).toEqual({ p: 1 });
    expect(searchCtx.arrivalSearch).toBe(true);
    expect(searchCtx.roadTravel).toBeNull();
    // The 73-hour window starts before the run's own 4-day window does.
    expect(searchCtx.tierWindow.dateTo).toBe(guard.window.dateTo);
    expect(searchCtx.tierWindow.dateFrom).toBe('2026-11-29');
    expect(guard.window.dateFrom).toBe('2026-11-30');
    expect(ctx.arrivalSearch).toBe(false);
    expect(ctx.roadTravel).not.toBeNull();
    expect(ctx.tierWindow).toBe(guard.window);
  });

  test.each([
    ['out of range', { scheduled_date: '2026-12-05' }, null],
    ['too soon', { scheduled_date: '2026-11-28' }, null],
  ])('%s: no row, no search', async (_name, over) => {
    const state = await allWet();
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service: visit(over), prefs: {}, ctx: {}, guard: null, evalResult, run,
    });
    expect(evalResult.audit.constraints.rain_term).toBeUndefined();
    expect(candidateSlots.findValidCandidateSlots).not.toHaveBeenCalled();
    expect(state.counts.out_of_range).toBe(1);
  });

  test('a dry day, an indoor visit, an unread area and a visit with no band each say why and search nothing', async () => {
    const dry = await stateWith(async () => hoursFor({ ...WET_DAYS, [VISIT_DATE]: 20 }));
    const wet = await allWet();
    const unread = await stateWith(async () => null);
    const run1 = async (state, service, guard) => {
      const evalResult = freshEval();
      await rainTerm.note(state, {
        service, prefs: {}, ctx: {}, guard, evalResult, run,
      });
      return evalResult.audit.constraints.rain_term;
    };
    expect((await run1(dry, visit(), flexGuard(visit()))).reason).toBe('dry_enough');
    const assessment = visit({ service_type: 'WaveGuard Assessment' });
    expect((await run1(wet, assessment, flexGuard(assessment))).reason).toBe('not_outdoor');
    expect((await run1(unread, visit(), flexGuard(visit()))).reason).toBe('no_forecast');
    expect((await run1(wet, visit(), { window: null, meta: null })).reason).toBe('no_flex_band');
    // A stop no forecast rule places has no area (forecast-zones.js stopForecastZone).
    expect((await run1(wet, visit({ zone: null, customer_city: 'Nowhere', customer_zip: '00000' }), flexGuard(visit()))).reason).toBe('no_forecast_area');
    expect(candidateSlots.findValidCandidateSlots).not.toHaveBeenCalled();
  });

  test('a day 6 visit never triggers: the lead trust keeps its score under the bar', async () => {
    const state = await stateWith(async () => hoursFor({ '2026-12-02': 100 }));
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service: visit({ scheduled_date: '2026-12-02' }), prefs: {}, ctx: {}, guard: flexGuard(visit({ scheduled_date: '2026-12-02' })), evalResult, run,
    });
    expect(evalResult.audit.constraints.rain_term).toMatchObject({ reason: 'dry_enough', lead_days: 6, current: { wetness: 1, score: 0.25 } });
  });

  test('the search budget stops the searches, and a search error is recorded without throwing', async () => {
    const state = await allWet();
    state.searches = rainTerm.MAX_SEARCHES_PER_RUN;
    const service = visit();
    const capped = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: capped, run,
    });
    expect(capped.audit.constraints.rain_term.reason).toBe('search_budget');
    state.searches = 0;
    candidateSlots.findValidCandidateSlots.mockRejectedValue(Object.assign(new Error('boom'), { code: 'X1' }));
    const broke = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: broke, run,
    });
    expect(broke.audit.constraints.rain_term).toMatchObject({ reason: 'error', error: 'X1', would_move: false });
    expect(state.counts.errors).toBe(1);
  });

  test('the run summary lists counts and unread areas; carry keeps the pass-1 row on the pass-2 re-evaluation', async () => {
    const state = await stateWith(async (lat) => (lat === ZONE_COORDS.palmetto.lat ? null : hoursFor(WET_DAYS)));
    const service = visit();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    const pass1 = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: pass1, run,
    });
    const pass2 = { kind: 'move', audit: { constraints: { threshold: 15 } } };
    rainTerm.carry({ audit: pass1.audit }, pass2);
    expect(pass2.audit.constraints).toMatchObject({ threshold: 15, rain_term: { would_move: true } });
    expect(rainTerm.kept(pass2)).toEqual({ rain_term: pass1.audit.constraints.rain_term });
    const summary = await rainTerm.finish(state, run);
    expect(summary).toMatchObject({
      mode: 'shadow', in_range: 1, searches: 1, unread_areas: ['palmetto'], drier_date_found: 1,
    });
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auto_dispatch.rain_term_shadow', resource_id: 'run9', metadata: expect.objectContaining({ in_range: 1 }),
    }));
  });
});

describe('review fixes (Codex pre-push)', () => {
  const allWet = async () => stateWith(async () => hoursFor(WET_DAYS));
  const noteVisit = async (state, service, over = {}) => {
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: { p: 1 }, ctx: {}, guard: flexGuard(service), evalResult, run, ...over,
    });
    return evalResult.audit.constraints.rain_term;
  };

  test('the whole visit is classified by the move screens\' reader, strictly', async () => {
    const state = await allWet();
    // The visit's own service is rain-OK, a sibling on the same stop is a spray: the stop is outdoor.
    rainFit.bookingRainPlan.mockResolvedValueOnce({ services: ['WaveGuard Assessment', 'Exterior Pest Spray'], rainSpan: null });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    const row = await noteVisit(state, visit({ service_type: 'WaveGuard Assessment' }));
    expect(row.reason).toBe('drier_date_found');
    expect(rainFit.bookingRainPlan).toHaveBeenCalledWith(expect.objectContaining({
      bestRows: true, serviceId: 'v1', serviceTypes: [], moveAlone: false, strict: true,
    }), expect.anything());
    // Every service rain-OK: not outdoor.
    rainFit.bookingRainPlan.mockResolvedValueOnce({ services: ['WaveGuard Assessment', 'Interior Inspection'], rainSpan: null });
    expect((await noteVisit(state, visit({ service_type: 'WaveGuard Assessment' }))).reason).toBe('not_outdoor');
  });

  test('a service list that cannot be read in full is an error, never not_outdoor', async () => {
    const state = await allWet();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    rainFit.bookingRainPlan.mockRejectedValueOnce(Object.assign(new Error('visit services unreadable'), { code: 'SERVICES_UNREAD' }));
    expect(await noteVisit(state, visit({ service_type: 'WaveGuard Assessment' }))).toMatchObject({ reason: 'error', would_move: false, error: 'SERVICES_UNREAD' });
    expect(candidateSlots.findValidCandidateSlots).not.toHaveBeenCalled();
  });

  test('the writer\'s occupancy probe vets the slot: a taken slot is skipped, an unreadable probe leaves a candidate only', async () => {
    const state = await stateWith(async () => hoursFor({ '2026-11-29': 10, '2026-11-30': 90, '2026-12-01': 85, '2026-12-02': 10 }));
    const probe = candidateSlots._internals.filterAndScoreSharedModelCandidates;
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29'), cand('2026-12-02')] });
    // 12-02 is taken: the 4-day answer is none, and the 73-hour answer is the 11-29 slot.
    probe.mockImplementation(async (_svc, _geo, slots) => slots.filter((slot) => slot.date !== '2026-12-02'));
    const taken = await noteVisit(state, visit({ scheduled_date: '2026-11-30' }));
    expect(taken.best_5day).toBeNull();
    expect(taken.best_73h).toMatchObject({ date: '2026-11-29' });
    const [asked, , slotsAsked, , drops] = probe.mock.calls[0];
    expect(asked.id).toBe('v1');
    expect(slotsAsked).toEqual([expect.objectContaining({ date: '2026-12-02' })]);
    expect(drops).toBeNull();
    // An unreadable probe: unverified, nothing would move, the slot is kept as a candidate.
    probe.mockRejectedValue(new Error('probe read failed'));
    const unread = await noteVisit(state, visit({ scheduled_date: '2026-11-30' }));
    expect(unread).toMatchObject({
      would_move: false, would_move_73h: false, best_5day: null, best_73h: null, reason: 'occupancy_unverified', candidate: { floor: '5day', date: '2026-12-02' },
    });
    // With the shared model on, the search already ran the probe on every slot: it is not asked again.
    probe.mockClear();
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    try {
      expect(gates.autoDispatchSharedModelLive()).toBe(true);
      expect((await noteVisit(state, visit({ scheduled_date: '2026-11-30' }))).would_move).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    }
    probe.mockReset().mockImplementation(async (_svc, _geo, slots) => slots);
  });

  test('options compare and sort on full-precision values; only the audit fields are rounded', () => {
    const wetByDate = new Map([['2026-11-30', 0.186286], ['2026-12-01', 0.099]]);
    const slots = [cand('2026-11-30'), cand('2026-12-01')];
    const band = { dateFrom: '2026-11-29', dateTo: '2026-12-04' };
    const options = rainTerm._test.drierOptions(slots, {
      service: visit(), band, run, currentWet: 1, wetByDate,
    });
    // Both read 0.22 once rounded, and 11-30 is nearer the visit's date; at full precision 12-01 is drier.
    expect(options.map((o) => o.date)).toEqual(['2026-12-01', '2026-11-30']);
    expect(options[0].expected).toBeLessThan(options[1].expected);
  });

  // The row is for a visit whose stop has another live member.
  const groupedDb = (other) => db.mockImplementation(() => {
    const chain = {
      where: (arg) => { if (typeof arg === 'function') arg({ whereNull: () => ({ orWhereNotIn: () => {} }) }); return chain; },
      whereNot: () => chain,
      first: async () => other,
    };
    return chain;
  });

  test('a visit that moves with others records its best slot as a candidate only: nothing would move, apply.js is never called', async () => {
    const state = await allWet();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-30'), cand('2026-12-02')] });
    groupedDb({ id: 'sibling' });
    const row = await noteVisit(state, visit({ visit_id: 'vis1' }));
    expect(row).toMatchObject({
      would_move: false, would_move_73h: false, best_5day: null, best_73h: null, reason: 'grouped_unverified',
      candidate: { floor: '5day', date: '2026-11-30', start_time: '09:00' },
    });
    // A visit with a visit_id and no other live member is ungrouped: answered as before.
    groupedDb(undefined);
    expect(await noteVisit(state, visit({ visit_id: 'vis1' }))).toMatchObject({ would_move: true, reason: 'drier_date_found' });
    // An unreadable group fails closed to grouped.
    db.mockImplementation(() => { throw new Error('read failed'); });
    expect((await noteVisit(state, visit({ visit_id: 'vis1' }))).reason).toBe('grouped_unverified');
    db.mockReset();
    // Whatever happened, rain-term never touched apply.js (its group guard writes).
    for (const fn of Object.values(apply)) expect(fn).not.toHaveBeenCalled();
    expect(require('fs').readFileSync(require.resolve('../services/auto-dispatch/rain-term'), 'utf8')).not.toMatch(/previewGroupMove\(|require\('\.\/apply'\)/);
  });

  test('the 73-hour answer falls back to the verified 5-day slot when it starts 73 hours out', async () => {
    const state = await allWet();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    const row = await noteVisit(state, visit());
    expect(row.best_5day).toMatchObject({ date: '2026-12-02' });
    expect(row.best_73h).toMatchObject({ date: '2026-12-02' });
    expect(row.would_move_73h).toBe(true);
  });

  test('the search keeps the visit\'s technician at generation and lifts the legacy cap; a full list is uncertain, not "none"', async () => {
    const state = await allWet();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [] });
    await noteVisit(state, visit());
    const searchCtx = candidateSlots.findValidCandidateSlots.mock.calls[0][2];
    expect(searchCtx.keepTech).toBe(true);
    expect(searchCtx.scoreCap).toBeGreaterThan(80);
    // An unassigned visit searches every technician.
    candidateSlots.findValidCandidateSlots.mockClear();
    await noteVisit(state, visit({ technician_id: null }));
    expect(candidateSlots.findValidCandidateSlots.mock.calls[0][2].keepTech).toBeUndefined();
    // A list as long as the cap may have been cut: no answer is not "no drier date".
    candidateSlots.findValidCandidateSlots.mockResolvedValue({
      candidates: Array.from({ length: searchCtx.scoreCap }, () => cand('2026-11-29', 't1')),
    });
    expect((await noteVisit(state, visit())).reason).toBe('uncertain_capped');
  });

  test('73-hour floor: the boundary date stays, and each slot starts 73 hours or more from now', async () => {
    // 10:00 AM ET Nov 26: 73 hours out is 11:00 AM Nov 29. The visit is on Nov 30 and Nov 29 is dry.
    const later = { ...run, nowDate: new Date('2026-11-26T15:00:00Z') };
    const state = await stateWith(async () => hoursFor({
      '2026-11-29': 10, '2026-11-30': 90, '2026-12-01': 90, '2026-12-02': 90,
    }));
    const service = visit({ scheduled_date: '2026-11-30' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29', 't1', '08:00'), cand('2026-11-29', 't1', '12:00')] });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run: later,
    });
    const row = evalResult.audit.constraints.rain_term;
    expect(row.best_73h).toMatchObject({ date: '2026-11-29', start_time: '12:00' });
    expect(row.best_5day).toBeNull();
    // Only an early slot on the boundary date: it starts before the floor, so no 73-hour answer.
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29', 't1', '08:00')] });
    const early = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: early, run: later,
    });
    expect(early.audit.constraints.rain_term).toMatchObject({ best_73h: null, reason: 'no_drier_date' });
  });
});

describe('per-floor uncertainty and Sunday last', () => {
  const noteVisit = async (state, service = visit()) => {
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run,
    });
    return evalResult.audit.constraints.rain_term;
  };

  test('the 73-hour-only count needs a verified "no slot" on the 4-day floor; any doubt is uncertain', async () => {
    const state = await stateWith(async () => hoursFor({ '2026-11-29': 10, '2026-11-30': 90, '2026-12-01': 85, '2026-12-02': 10 }));
    const probe = candidateSlots._internals.filterAndScoreSharedModelCandidates;
    // Verified none: only an 11-29 slot exists (it lands under 73 hours only).
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29')] });
    const clean = await noteVisit(state, visit({ scheduled_date: '2026-11-30' }));
    expect(clean).toMatchObject({ status_5day: 'none', status_73h: 'found', reason: 'drier_date_only_with_73h_floor' });
    expect(state.counts.would_move_73h_only).toBe(1);
    expect(state.counts.uncertain).toBeUndefined();
    // The weekday slot both floors rank first cannot be vetted (probe unreadable): neither floor has an answer.
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02'), cand('2026-11-29')] });
    probe.mockImplementation(async (_svc, _geo, slots) => {
      if (slots[0].date === '2026-12-02') throw new Error('probe read failed');
      return slots;
    });
    const unsure = await noteVisit(state, visit({ scheduled_date: '2026-11-30' }));
    expect(unsure).toMatchObject({ status_5day: 'unverified', would_move: false, would_move_73h: false, reason: 'occupancy_unverified' });
    expect(state.counts.uncertain).toBeUndefined();
    expect(state.counts.would_move_73h_only).toBe(1);
    probe.mockReset().mockImplementation(async (_svc, _geo, slots) => slots);
    // A capped list with only a 73-hour slot is uncertain too.
    candidateSlots.findValidCandidateSlots.mockResolvedValue({
      candidates: [cand('2026-11-29'), ...Array.from({ length: 999 }, () => cand('2026-11-29', 't1'))],
    });
    expect(await noteVisit(state, visit({ scheduled_date: '2026-11-30' }))).toMatchObject({
      status_5day: 'uncertain_capped', status_73h: 'found', would_move: false, reason: 'drier_date_with_73h_floor_5day_uncertain',
    });
    expect(state.counts.uncertain).toBe(1);
  });

  test('Sunday is last under each floor: a Monday-Saturday slot that clears the margin always ranks first', async () => {
    // Nov 29 is a Sunday. The visit is on Tue Dec 1 (lead 5); Sunday Nov 29 is the driest and the nearest-in-wetness slot.
    expect(new Date('2026-11-29T12:00:00Z').getUTCDay()).toBe(0);
    const service = visit({ scheduled_date: '2026-12-01' });
    const options = rainTerm._test.drierOptions([cand('2026-11-29'), cand('2026-12-02'), cand('2026-11-30')], {
      service, band: { dateFrom: '2026-11-29', dateTo: '2026-12-04' }, run, currentWet: 1,
      wetByDate: new Map([['2026-11-29', 0], ['2026-11-30', 0.2], ['2026-12-02', 0.2]]),
    });
    expect(options.map((o) => o.date)).toEqual(['2026-11-30', '2026-12-02', '2026-11-29']);
    expect(options[2].sunday).toBe(true);
    // With no weekday slot, the Sunday is the answer (under the 73-hour floor, the only one that reaches Nov 29).
    const state = await stateWith(async () => hoursFor({
      '2026-11-29': 10, '2026-11-30': 10, '2026-12-01': 90, '2026-12-02': 10,
    }));
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29')] });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run,
    });
    expect(evalResult.audit.constraints.rain_term.best_73h).toMatchObject({ date: '2026-11-29' });
  });
});

describe('unread inputs never read as verified', () => {
  const allWet = async (read = async () => hoursFor(WET_DAYS)) => stateWith(read);
  const noteVisit = async (state, service = visit()) => {
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run,
    });
    return evalResult.audit.constraints.rain_term;
  };

  test('closure days: read strictly once per run; an unreadable list is an error row, a closed day is not an answer', async () => {
    const state = await allWet();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    blackout.getBlackoutDates.mockClear();
    expect((await noteVisit(state)).reason).toBe('drier_date_found');
    await noteVisit(state);
    expect(blackout.getBlackoutDates).toHaveBeenCalledTimes(1);
    expect(blackout.getBlackoutDates).toHaveBeenCalledWith('2026-11-29', expect.any(String), expect.anything(), { strict: true });
    // A closed day drops its slots.
    const closedState = await allWet();
    blackout.getBlackoutDates.mockResolvedValueOnce(new Set(['2026-12-02']));
    expect(await noteVisit(closedState)).toMatchObject({ best_5day: null, status_5day: 'none' });
    // An unreadable list is an error for every searched row, never verified.
    const brokenState = await allWet();
    blackout.getBlackoutDates.mockRejectedValue(new Error('settings read failed'));
    try {
      expect(await noteVisit(brokenState)).toMatchObject({ reason: 'error', error: 'CLOSURES_UNREAD', would_move: false });
      expect((await noteVisit(brokenState)).reason).toBe('error');
    } finally {
      blackout.getBlackoutDates.mockReset().mockResolvedValue(new Set());
    }
  });

  test('a free slot on a day the forecast did not cover in full makes that floor uncertain, never none', async () => {
    // 12-02 has only 3 of 9 work hours read (below half): no wetness, so a slot there cannot be judged.
    const thin = async () => [...hoursFor({ '2026-11-29': 90, '2026-11-30': 10, '2026-12-01': 85 }),
      ...hoursFor({ '2026-12-02': 10 }).filter((h) => Number(h.startTime.slice(11, 13)) < 11)];
    const state = await allWet(thin);
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    const row = await noteVisit(state);
    expect(row).toMatchObject({ would_move: false, status_5day: 'uncertain_forecast', status_73h: 'uncertain_forecast', reason: 'uncertain_forecast' });
    // A day read in part (5 of 9 hours: enough to judge) is a usable answer elsewhere, but a floor
    // that finds nothing on it is still uncertain.
    const partial = async () => [...hoursFor({ '2026-11-29': 90, '2026-11-30': 10, '2026-12-01': 85 }),
      ...hoursFor({ '2026-12-02': 90 }).filter((h) => Number(h.startTime.slice(11, 13)) < 13)];
    const partialState = await allWet(partial);
    expect(partialState.partial.has('sarasota|2026-12-02')).toBe(true);
    expect(await noteVisit(partialState)).toMatchObject({ status_5day: 'uncertain_forecast' });
    // A day read in full with no slot on it is a verified none.
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [] });
    expect(await noteVisit(await allWet())).toMatchObject({ status_5day: 'none', status_73h: 'none', reason: 'no_drier_date' });
    // A partly read current day is flagged on the row.
    expect(rainTerm._test.dayReading(hoursFor({ '2026-12-02': 10 }).slice(0, 12), '2026-12-02').complete).toBe(false);
  });

  test('the 73-hour gap check honours the start time: an early slot on the boundary date is not a slot of that floor', async () => {
    const later = { ...run, nowDate: new Date('2026-11-26T15:00:00Z') };
    const thin = await stateWith(async () => hoursFor({ '2026-11-30': 90, '2026-12-01': 90, '2026-12-02': 90 }));
    const service = visit({ scheduled_date: '2026-11-30' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29', 't1', '08:00')] });
    const evalResult = freshEval();
    await rainTerm.note(thin, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult, run: later,
    });
    // 11-29 has no forecast; its 8:00 slot starts before 11:00 (now + 73 h), so the 73-hour floor has no gap to doubt.
    expect(evalResult.audit.constraints.rain_term).toMatchObject({ status_73h: 'none' });
  });

  test('a visit in range is counted before any read that can fail', async () => {
    const state = await allWet();
    rainFit.bookingRainPlan.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'SERVICES_UNREAD' }));
    const row = await noteVisit(state);
    expect(row).toMatchObject({ reason: 'error', lead_days: 3 });
    expect(state.counts).toMatchObject({ in_range: 1, errors: 1 });
    await noteVisit(state, visit({ scheduled_date: '2026-12-20' }));
    expect(state.counts.out_of_range).toBe(1);
  });

  test('every searched row carries both floors\' statuses, whatever path built it', async () => {
    const state = await allWet();
    const probe = candidateSlots._internals.filterAndScoreSharedModelCandidates;
    const rows = {};
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    rows.found = await noteVisit(state);
    probe.mockRejectedValue(new Error('probe read failed'));
    rows.occupancy = await noteVisit(state);
    probe.mockReset().mockImplementation(async (_svc, _geo, slots) => slots);
    rows.grouped = await noteVisit(state, visit({ visit_id: 'vis1' }));
    rows.none = await (async () => { candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [] }); return noteVisit(state); })();
    rows.noBand = await (async () => { const svc = visit(); const evalResult = freshEval(); await rainTerm.note(state, { service: svc, prefs: {}, ctx: {}, guard: { window: null, meta: null }, evalResult, run }); return evalResult.audit.constraints.rain_term; })();
    candidateSlots.findValidCandidateSlots.mockRejectedValue(new Error('boom'));
    rows.error = await noteVisit(state);
    for (const [name, row] of Object.entries(rows)) {
      expect([name, typeof row.status_5day, typeof row.status_73h]).toEqual([name, 'string', 'string']);
    }
    expect(rows.occupancy).toMatchObject({ reason: 'occupancy_unverified', status_5day: 'unverified' });
  });
});

describe('live mode (true)', () => {
  function liveRun(over = {}) {
    return {
      runId: 'run-live-1',
      today: TODAY,
      nowDate: NOW,
      lockBoundary: '2026-11-28',
      config: { mode: 'apply', guardMode: 'flex', maxChangesPerRun: 5, maxSundayMovesPerRun: 1 },
      totals: { evaluated: 0, skipped: 0, recommended: 0, changed: 0, failed: 0 },
      claimedPairIds: new Set(),
      quarantinedIds: new Set(),
      sundays: { holds: jest.fn(() => false), note: jest.fn() },
      ...over,
    };
  }

  function liveHelpers(over = {}) {
    return {
      revalidatePlacement: jest.fn(async () => ({ ok: true })),
      recheckPlannedMove: jest.fn(async () => null),
      recheckMoveLimit: jest.fn(async () => null),
      unitMoveSize: jest.fn(async () => 1),
      checkProofreader: jest.fn(async () => ({ ok: true, checked: { allowed: true, audit: { verdict: 'allow' } } })),
      applyMove: jest.fn(async () => ({ ok: true, movedCount: 1, pre_status: 'confirmed', post_status: 'confirmed' })),
      rainRefusal: jest.fn((_checked, err) => (err && err.code === 'SLOT_TAKEN'
        ? { reason_code: 'SLOT_TAKEN', reason_description: err.message }
        : null)),
      logDecision: jest.fn(async () => {}),
      ...over,
    };
  }

  async function liveStateWith(read = async () => hoursFor(WET_DAYS)) {
    process.env[ENV] = 'true';
    const readBackup = jest.fn(async () => null);
    const state = await rainTerm.start(run, { read, readBackup, readAlerts: async () => [] });
    return { state, readBackup };
  }

  test('shadow mode moves nothing in applyLiveMoves', async () => {
    const state = await stateWith(async () => hoursFor(WET_DAYS));
    const service = visit();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: freshEval(), run,
    });
    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers();
    expect(rainTerm.hasLiveCandidate(state, service)).toBe(false);
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).not.toHaveBeenCalled();
    expect(helpers.checkProofreader).not.toHaveBeenCalled();
    expect(helpers.logDecision).not.toHaveBeenCalled();
  });

  test('dry_run moves nothing even when GATE_AUTO_DISPATCH_RAIN_TERM=true', async () => {
    const { state } = await liveStateWith();
    const service = visit();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: freshEval(), run,
    });
    const r = liveRun({ rainTerm: state, config: { mode: 'dry_run', guardMode: 'flex', maxChangesPerRun: 5 } });
    const helpers = liveHelpers();
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).not.toHaveBeenCalled();
  });

  test('applies verified 5-day drier-date move silently, never calls paid weather/road APIs, and logs live summary', async () => {
    const { state, readBackup } = await liveStateWith();
    const service = visit({ window_start: '09:00:00', window_end: '11:00:00', status: 'confirmed' });
    const guard = flexGuard(service);
    const roadTravel = { lookup: jest.fn() };
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02', 't1', '10:00')] });
    const evalResult = freshEval();
    await rainTerm.note(state, {
      service, prefs: { raw_snapshot: { pref: 1 } }, ctx: { roadTravel, tierWindow: guard.window, tierMeta: guard.meta }, guard, evalResult, run,
    });
    expect(readBackup).not.toHaveBeenCalled();
    expect(roadTravel.lookup).not.toHaveBeenCalled();
    expect(candidateSlots.findValidCandidateSlots.mock.calls[0][2].roadTravel).toBeNull();
    expect(rainTerm.hasLiveCandidate(state, service)).toBe(true);

    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers();
    await rainTerm.applyLiveMoves(r, helpers);

    expect(helpers.checkProofreader).toHaveBeenCalledTimes(1);
    expect(helpers.applyMove).toHaveBeenCalledTimes(1);
    expect(helpers.applyMove.mock.calls[0][1]).toMatchObject({ date: '2026-12-02', start_time: '10:00', technician_id: 't1' });
    expect(r.totals.changed).toBe(1);
    expect(r.claimedPairIds.has('v1')).toBe(true);
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'changed',
      reason_code: 'RAIN_TERM_MOVED',
      newPlacement: expect.objectContaining({ date: '2026-12-02', window_start: '10:00', technician_id: 't1' }),
      constraints: expect.objectContaining({
        rain_term: expect.objectContaining({ mode: 'true', applied: true, apply_status: 'applied' }),
        proofreader: { verdict: 'allow' },
      }),
    }));

    const summary = await rainTerm.finish(state, r);
    expect(summary).toMatchObject({ mode: 'true', applied: 1 });
    expect(recordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'auto_dispatch.rain_term_live', resource_id: 'run-live-1',
    }));
  });

  test('respects proofreader block: does not apply move and logs no_change', async () => {
    const { state } = await liveStateWith();
    const service = visit();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    await rainTerm.note(state, {
      service, prefs: {}, ctx: {}, guard: flexGuard(service), evalResult: freshEval(), run,
    });
    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers({
      checkProofreader: jest.fn(async () => ({
        ok: false,
        checked: { allowed: false, audit: { verdict: 'hold' } },
        reason_code: 'PROOFREADER_HOLD',
        reason_description: 'Proofreader held the move',
        apply_status: 'proofreader_blocked',
      })),
    });
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).not.toHaveBeenCalled();
    expect(r.totals.changed).toBe(0);
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'no_change',
      reason_code: 'PROOFREADER_HOLD',
      constraints: expect.objectContaining({
        rain_term: expect.objectContaining({ mode: 'true', applied: false, apply_status: 'proofreader_blocked' }),
        proofreader: { verdict: 'hold' },
      }),
    }));
  });

  test('respects maxChangesPerRun shared budget', async () => {
    const { state } = await liveStateWith();
    const v1 = visit({ id: 'v1' });
    const v2 = visit({ id: 'v2' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    await rainTerm.note(state, { service: v1, prefs: {}, ctx: {}, guard: flexGuard(v1), evalResult: freshEval(), run });
    await rainTerm.note(state, { service: v2, prefs: {}, ctx: {}, guard: flexGuard(v2), evalResult: freshEval(), run });
    const r = liveRun({
      rainTerm: state,
      config: { mode: 'apply', guardMode: 'flex', maxChangesPerRun: 2, maxSundayMovesPerRun: 1 },
      totals: { evaluated: 2, skipped: 0, recommended: 0, changed: 1, failed: 0 },
    });
    const helpers = liveHelpers();
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).toHaveBeenCalledTimes(1);
    expect(r.totals.changed).toBe(2);
    expect(r.totals.recommended).toBe(1);
    const capCall = helpers.logDecision.mock.calls.find((c) => c[1].reason_code === 'MAX_CHANGES_REACHED')[1];
    expect(capCall).toMatchObject({
      action: 'recommended',
      reason_code: 'MAX_CHANGES_REACHED',
      newPlacement: { date: '2026-12-02', window_start: '09:00', window_end: '10:00', technician_id: 't1' },
      constraints: expect.objectContaining({
        rain_term: expect.objectContaining({ mode: 'true', applied: false, apply_status: 'cap_held' }),
      }),
    });
    expect(capCall.scores).toBeUndefined();
    expect(capCall.routeMetrics).toBeUndefined();
  });

  test('skips grouped, unverified, drive-time-moved, and already-claimed visits', async () => {
    const { state } = await liveStateWith();
    const probe = candidateSlots._internals.filterAndScoreSharedModelCandidates;
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });

    // 1. Grouped visit -> never queued
    db.mockImplementation(() => {
      const chain = {
        where: (arg) => { if (typeof arg === 'function') arg({ whereNull: () => ({ orWhereNotIn: () => {} }) }); return chain; },
        whereNot: () => chain,
        first: async () => ({ id: 'sib' }),
      };
      return chain;
    });
    const groupedSvc = visit({ id: 'v-grouped', visit_id: 'vis-g' });
    await rainTerm.note(state, { service: groupedSvc, prefs: {}, ctx: {}, guard: flexGuard(groupedSvc), evalResult: freshEval(), run });
    expect(rainTerm.hasLiveCandidate(state, groupedSvc)).toBe(false);
    db.mockReset();

    // 2. Unverified occupancy -> never queued
    probe.mockRejectedValueOnce(new Error('probe down'));
    const unvSvc = visit({ id: 'v-unv' });
    await rainTerm.note(state, { service: unvSvc, prefs: {}, ctx: {}, guard: flexGuard(unvSvc), evalResult: freshEval(), run });
    expect(rainTerm.hasLiveCandidate(state, unvSvc)).toBe(false);

    // 3. Already qualified for drive-time move -> never queued
    const dtSvc = visit({ id: 'v-dt' });
    await rainTerm.note(state, {
      service: dtSvc, prefs: {}, ctx: {}, guard: flexGuard(dtSvc),
      evalResult: { kind: 'move', audit: { constraints: {} } }, run,
    });
    expect(rainTerm.hasLiveCandidate(state, dtSvc)).toBe(false);

    // 4. Claimed by two-stop-clear -> skipped during applyLiveMoves
    const claimedSvc = visit({ id: 'v-claimed' });
    await rainTerm.note(state, { service: claimedSvc, prefs: {}, ctx: {}, guard: flexGuard(claimedSvc), evalResult: freshEval(), run });
    expect(rainTerm.hasLiveCandidate(state, claimedSvc)).toBe(true);
    const r = liveRun({ rainTerm: state, claimedPairIds: new Set(['v-claimed']) });
    const helpers = liveHelpers();
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).not.toHaveBeenCalled();
  });

  test('never throws on apply error: records refusal or failure on audit row and continues', async () => {
    const { state } = await liveStateWith();
    const v1 = visit({ id: 'v1' });
    const v2 = visit({ id: 'v2' });
    const v3 = visit({ id: 'v3' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    for (const s of [v1, v2, v3]) {
      await rainTerm.note(state, { service: s, prefs: {}, ctx: {}, guard: flexGuard(s), evalResult: freshEval(), run });
    }
    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers({
      applyMove: jest.fn()
        .mockRejectedValueOnce(Object.assign(new Error('taken'), { code: 'SLOT_TAKEN' }))
        .mockRejectedValueOnce(new Error('db timeout'))
        .mockResolvedValueOnce({ ok: true, movedCount: 1, pre_status: 'confirmed', post_status: 'confirmed' }),
    });
    await expect(rainTerm.applyLiveMoves(r, helpers)).resolves.toBeUndefined();
    expect(r.totals.changed).toBe(1);
    expect(r.totals.failed).toBe(1);
    expect(state.counts).toMatchObject({ applied: 1, apply_skipped: 1, apply_errors: 1 });
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'no_change', reason_code: 'SLOT_TAKEN',
    }));
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'failed', reason_code: 'RAIN_TERM_ERROR',
    }));
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'changed', reason_code: 'RAIN_TERM_MOVED',
    }));
  });
  test('partial commit failure counts movedCount and quarantines failedMembers', async () => {
    const { state } = await liveStateWith();
    const s1 = visit({ id: 'v-partial' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });
    await rainTerm.note(state, { service: s1, prefs: {}, ctx: {}, guard: flexGuard(s1), evalResult: freshEval(), run });
    const r = liveRun({ rainTerm: state, strandedIds: new Set() });
    const helpers = liveHelpers({
      applyMove: jest.fn().mockRejectedValueOnce(Object.assign(new Error('partial'), { movedCount: 1, failedMembers: ['sib-9'] })),
    });
    await rainTerm.applyLiveMoves(r, helpers);
    expect(r.totals.changed).toBe(1);
    expect(r.totals.failed).toBe(1);
    expect(r.sundays.note).toHaveBeenCalledTimes(1);
    expect(r.quarantinedIds.has('sib-9')).toBe(true);
    expect(r.strandedIds.has('sib-9')).toBe(true);
  });

  test('scatters multiple wet stops across distinct dry slots instead of piling onto one slot', async () => {
    const { state } = await liveStateWith();
    const s1 = visit({ id: 'v-scatter-1' });
    const s2 = visit({ id: 'v-scatter-2' });
    const s3 = visit({ id: 'v-scatter-3' });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({
      candidates: [
        cand('2026-12-02', 't1', '09:00'),
        cand('2026-12-02', 't1', '10:00'),
        cand('2026-12-02', 't1', '11:00'),
      ],
    });
    for (const s of [s1, s2, s3]) {
      await rainTerm.note(state, { service: s, prefs: {}, ctx: {}, guard: flexGuard(s), evalResult: freshEval(), run });
    }
    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers();
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).toHaveBeenCalledTimes(3);
    const chosenStarts = helpers.applyMove.mock.calls.map((c) => c[1].start_time);
    expect(chosenStarts).toEqual(['09:00', '10:00', '11:00']);
    // Proofreader was only called on each stop's actual non-claimed slot
    expect(helpers.checkProofreader.mock.calls.map((c) => c[1].start_time)).toEqual(['09:00', '10:00', '11:00']);
  });

  test('claims result.applied fallback slot so subsequent stops never collide with an alternate landing', async () => {
    const { state } = await liveStateWith();
    const s1 = visit({ id: 'v-alt-1' });
    const s2 = visit({ id: 'v-alt-2' });
    const slot09 = cand('2026-12-02', 't1', '09:00');
    const slot10 = cand('2026-12-02', 't1', '10:00');
    const slot11 = cand('2026-12-02', 't1', '11:00');
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [slot09, slot10, slot11] });
    for (const s of [s1, s2]) {
      await rainTerm.note(state, { service: s, prefs: {}, ctx: {}, guard: flexGuard(s), evalResult: freshEval(), run });
    }
    const r = liveRun({ rainTerm: state });
    // First move requested 09:00 but writer fell back and landed on 10:00 via result.applied
    const helpers = liveHelpers({
      applyMove: jest.fn()
        .mockResolvedValueOnce({ ok: true, movedCount: 1, pre_status: 'confirmed', post_status: 'confirmed', applied: slot10 })
        .mockResolvedValueOnce({ ok: true, movedCount: 1, pre_status: 'confirmed', post_status: 'confirmed', applied: slot09 }),
    });
    await rainTerm.applyLiveMoves(r, helpers);
    // First call logs the actual landed 10:00 slot and claims 10:00 (not 09:00)
    expect(helpers.logDecision.mock.calls[0][1].newPlacement).toMatchObject({ window_start: '10:00' });
    // Second stop cannot land on already-claimed 10:00 (uses 09:00 which remained open)
    expect(helpers.applyMove.mock.calls[1][1].start_time).toBe('09:00');
  });

  test('GATE_AUTO_DISPATCH_RAIN_TERM_73H enables landing on dry day 3 while default off keeps the 4-day floor', async () => {
    // TODAY is 2026-11-26 04:10 ET -> 2026-11-29 is 3 days out (inside 4-day floor, outside 73h floor)
    const dryDay3Only = { ...WET_DAYS, '2026-11-30': 90, '2026-12-02': 85, '2026-11-29': 10 };
    process.env[ENV] = 'true';
    const state3 = await rainTerm.start(run, { read: async () => hoursFor(dryDay3Only), readBackup: async () => null, readAlerts: async () => [] });
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-11-29', 't1', '10:00')] });

    // Gate OFF: 4-day floor rejects day 3
    delete process.env.GATE_AUTO_DISPATCH_RAIN_TERM_73H;
    const vOff = visit({ id: 'v-73-off', scheduled_date: '2026-11-30' });
    await rainTerm.note(state3, { service: vOff, prefs: {}, ctx: {}, guard: flexGuard(vOff), evalResult: freshEval(), run });
    expect(rainTerm.hasLiveCandidate(state3, vOff)).toBe(false);

    // Gate ON: 73h floor queues dry day 3 (73+ hours ahead)
    process.env.GATE_AUTO_DISPATCH_RAIN_TERM_73H = 'true';
    try {
      const vOn = visit({ id: 'v-73-on', scheduled_date: '2026-11-30' });
      const ev = freshEval();
      await rainTerm.note(state3, { service: vOn, prefs: {}, ctx: {}, guard: flexGuard(vOn), evalResult: ev, run });
      expect(rainTerm.hasLiveCandidate(state3, vOn)).toBe(true);
      expect(ev.audit.constraints.rain_term.used_73h_floor).toBe(true);
      const r = liveRun({ rainTerm: state3 });
      const helpers = liveHelpers();
      await rainTerm.applyLiveMoves(r, helpers);
      expect(helpers.applyMove).toHaveBeenCalledTimes(1);
      expect(helpers.applyMove.mock.calls[0][0].use73h).toBe(true);
      expect(helpers.applyMove.mock.calls[0][1].date).toBe('2026-11-29');
      expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
        reason_code: 'RAIN_TERM_MOVED',
        constraints: expect.objectContaining({
          rain_term: expect.objectContaining({ wet_date: '2026-11-30', dry_date: '2026-11-29' }),
        }),
      }));
      expect(helpers.logDecision.mock.calls[0][1].routeMetrics).toBeUndefined();
    } finally {
      delete process.env.GATE_AUTO_DISPATCH_RAIN_TERM_73H;
    }
  });

  test('never queues ungrouped same-house co-visits (even cross-tech) while keeping different-property visits movable', async () => {
    const { state } = await liveStateWith();
    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02')] });

    const mockSameDayRows = (rows) => {
      db.mockImplementation(() => {
        const chain = {
          where: (arg) => {
            if (typeof arg === 'function') arg({ whereNull: () => ({ orWhereNotIn: () => {}, orWhere: () => {} }) });
            return chain;
          },
          whereNot: () => chain,
          whereNull: () => chain,
          select: async () => rows,
        };
        return chain;
      });
    };

    // 1. Ungrouped same-house sibling on same date (even assigned to another tech) -> grouped_unverified, not queued
    mockSameDayRows([{
      id: 'v-sib-house', customer_id: 'cust-1', property_id: 'prop-A', status: 'pending', held_at: null,
      lat: 27.45, lng: -82.40, technician_id: 't2',
    }]);
    const coVisit = visit({
      id: 'v-co-1', customer_id: 'cust-1', property_id: 'prop-A', visit_id: null, lat: 27.45, lng: -82.40,
    });
    const evCo = freshEval();
    await rainTerm.note(state, { service: coVisit, prefs: {}, ctx: {}, guard: flexGuard(coVisit), evalResult: evCo, run });
    expect(evCo.audit.constraints.rain_term).toMatchObject({ reason: 'grouped_unverified', would_move: false });
    expect(rainTerm.hasLiveCandidate(state, coVisit)).toBe(false);

    // 2. Multi-property customer with sibling at a DIFFERENT property on same date -> still eligible
    mockSameDayRows([{
      id: 'v-other-prop', customer_id: 'cust-1', property_id: 'prop-B', status: 'pending',
      lat: 27.30, lng: -82.50,
    }]);
    const multiProp = visit({
      id: 'v-multi-1', customer_id: 'cust-1', property_id: 'prop-A', visit_id: null, lat: 27.45, lng: -82.40,
    });
    const evMulti = freshEval();
    await rainTerm.note(state, { service: multiProp, prefs: {}, ctx: {}, guard: flexGuard(multiProp), evalResult: evMulti, run });
    expect(evMulti.audit.constraints.rain_term).toMatchObject({ reason: 'drier_date_found', would_move: true });
    expect(rainTerm.hasLiveCandidate(state, multiProp)).toBe(true);

    // 2b. Legacy primary-address sibling lacking property_id and visit coords uses customer coords
    // so a moving visit at a distinct stamped property stays movable instead of false-positive grouping.
    mockSameDayRows([{
      id: 'v-legacy-primary', customer_id: 'cust-1', property_id: null, status: 'pending',
      lat: null, lng: null, service_address_line1: null,
    }]);
    const stampedSecondProp = visit({
      id: 'v-second-prop', customer_id: 'cust-1', property_id: null, visit_id: null,
      lat: 27.30, lng: -82.50, service_address_line1: '900 Second St',
      customer_address_line1: '100 Primary St', customer_latitude: 27.45, customer_longitude: -82.40,
    });
    const evLegacy = freshEval();
    await rainTerm.note(state, { service: stampedSecondProp, prefs: {}, ctx: {}, guard: flexGuard(stampedSecondProp), evalResult: evLegacy, run });
    expect(evLegacy.audit.constraints.rain_term).toMatchObject({ reason: 'drier_date_found', would_move: true });
    expect(rainTerm.hasLiveCandidate(state, stampedSecondProp)).toBe(true);

    // 2c. GATE_VISIT_HOLD=off honors excludeHeld (no whereNull('held_at') filter; held_at omitted from select)
    const prevHoldGate = process.env.GATE_VISIT_HOLD;
    process.env.GATE_VISIT_HOLD = 'false';
    const seenWhereNull = [];
    const seenSelects = [];
    try {
      db.mockImplementation(() => {
        const chain = {
          where: (arg) => {
            if (typeof arg === 'function') arg({ whereNull: () => ({ orWhereNotIn: () => {}, orWhere: () => {} }) });
            return chain;
          },
          whereNot: () => chain,
          whereNull: (col) => { seenWhereNull.push(col); return chain; },
          select: async (...cols) => {
            seenSelects.push(cols);
            return [{ id: 'v-unheld-gate-off', customer_id: 'cust-1', property_id: 'prop-A', status: 'pending', lat: 27.45, lng: -82.40 }];
          },
        };
        return chain;
      });
      const gateOffSvc = visit({ id: 'v-hold-off', customer_id: 'cust-1', property_id: 'prop-A', visit_id: null, lat: 27.45, lng: -82.40 });
      const evHoldOff = freshEval();
      await rainTerm.note(state, { service: gateOffSvc, prefs: {}, ctx: {}, guard: flexGuard(gateOffSvc), evalResult: evHoldOff, run });
      expect(seenWhereNull).not.toContain('scheduled_services.held_at');
      expect(seenWhereNull).not.toContain('held_at');
      expect(seenSelects[0]).not.toContain('held_at');
      expect(evHoldOff.audit.constraints.rain_term).toMatchObject({ reason: 'grouped_unverified', would_move: false });
    } finally {
      if (prevHoldGate === undefined) delete process.env.GATE_VISIT_HOLD;
      else process.env.GATE_VISIT_HOLD = prevHoldGate;
    }

    // 3. DB read error on same-house check -> fails closed (never queued)
    db.mockImplementation(() => { throw new Error('db read timeout'); });
    const errSvc = visit({ id: 'v-err-1', customer_id: 'cust-1', property_id: 'prop-A', visit_id: null });
    const evErr = freshEval();
    await rainTerm.note(state, { service: errSvc, prefs: {}, ctx: {}, guard: flexGuard(errSvc), evalResult: evErr, run });
    expect(evErr.audit.constraints.rain_term.reason).toBe('grouped_unverified');
    expect(rainTerm.hasLiveCandidate(state, errSvc)).toBe(false);

    // 4. Pass-1 paired keep reasons short-circuit before slot search, record grouped_unverified, and never queue
    mockSameDayRows([]);
    candidateSlots.findValidCandidateSlots.mockClear();
    const searchesBefore = state.searches;
    const keptSvc = visit({ id: 'v-kept-1', customer_id: 'cust-2', property_id: 'prop-C', visit_id: null });
    const evKept = { ...freshEval(), reason_code: 'NEARBY_MULTI_PROPERTY_PAIR_KEPT' };
    await rainTerm.note(state, { service: keptSvc, prefs: {}, ctx: {}, guard: flexGuard(keptSvc), evalResult: evKept, run });
    expect(evKept.audit.constraints.rain_term).toMatchObject({ reason: 'grouped_unverified', would_move: false });
    expect(candidateSlots.findValidCandidateSlots).not.toHaveBeenCalled();
    expect(state.searches).toBe(searchesBefore);
    expect(rainTerm.hasLiveCandidate(state, keptSvc)).toBe(false);
    db.mockReset();
  });

  test('refreshes destination route_order_ids between moves so multiple wet stops land on the same dry day', async () => {
    const { state } = await liveStateWith();
    const s1 = visit({ id: 'v-chain-1' });
    const s2 = visit({ id: 'v-chain-2' });
    // Simulated live DB route on dry day 2026-12-02: starts with ['stop-0'].
    const liveTail = ['stop-0'];
    const callOrder = [];
    candidateSlots.findValidCandidateSlots.mockImplementation(async () => {
      callOrder.push('findSlots');
      const tailCopy = [...liveTail];
      const nextHour = liveTail.length === 1 ? '15:00' : '16:00';
      return {
        candidates: [
          {
            ...cand('2026-12-02', 't1', nextHour),
            route_order_ids: [...tailCopy, '__candidate__'],
          },
        ],
      };
    });
    for (const s of [s1, s2]) {
      await rainTerm.note(state, { service: s, prefs: {}, ctx: {}, guard: flexGuard(s), evalResult: freshEval(), run });
    }
    callOrder.length = 0;

    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers({
      revalidatePlacement: jest.fn(async () => {
        callOrder.push('revalidate');
        return { ok: true };
      }),
      applyMove: jest.fn(async (entry, slot) => {
        const expectedPrev = slot.route_order_ids[slot.route_order_ids.length - 2];
        const actualPrev = liveTail[liveTail.length - 1];
        if (expectedPrev !== actualPrev) {
          throw Object.assign(new Error(`Expected neighbors (${expectedPrev}, home), got (${actualPrev}, home)`), { code: 'ROUTE_ORDER_CHANGED' });
        }
        liveTail.push(entry.service.id);
        return { ok: true, movedCount: 1, pre_status: 'confirmed', post_status: 'confirmed', applied: slot };
      }),
    });

    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.applyMove).toHaveBeenCalledTimes(2);
    expect(r.totals.changed).toBe(2);
    expect(state.counts.applied).toBe(2);
    expect(state.counts.apply_skipped || 0).toBe(0);
    // Second stop received the refreshed route_order_ids naming v-chain-1 as neighbor and proofreader saw 16:00.
    expect(helpers.checkProofreader.mock.calls.map((c) => c[1].start_time)).toEqual(['15:00', '16:00']);
    expect(helpers.applyMove.mock.calls[1][1].route_order_ids).toEqual(['stop-0', 'v-chain-1', '__candidate__']);
    // revalidatePlacement ran BEFORE refreshing slots for each move.
    expect(callOrder.slice(0, 4)).toEqual(['revalidate', 'findSlots', 'revalidate', 'findSlots']);
  });

  test('logs the actual refreshed slot (not stale Pass-1 slot) when applyMove refuses', async () => {
    const { state } = await liveStateWith();
    const s1 = visit({ id: 'v-refuse-1' });
    candidateSlots.findValidCandidateSlots
      .mockResolvedValueOnce({ candidates: [cand('2026-12-02', 't1', '15:00')] })
      .mockResolvedValueOnce({ candidates: [cand('2026-12-02', 't1', '16:00')] });
    await rainTerm.note(state, { service: s1, prefs: {}, ctx: {}, guard: flexGuard(s1), evalResult: freshEval(), run });

    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers({
      applyMove: jest.fn().mockRejectedValueOnce(Object.assign(new Error('route changed'), { code: 'ROUTE_ORDER_CHANGED' })),
      rainRefusal: jest.fn((_c, err) => (err.code === 'ROUTE_ORDER_CHANGED'
        ? { reason_code: 'ROUTE_ORDER_CHANGED', reason_description: err.message }
        : null)),
    });
    await rainTerm.applyLiveMoves(r, helpers);
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'no_change',
      reason_code: 'ROUTE_ORDER_CHANGED',
      newPlacement: expect.objectContaining({ date: '2026-12-02', window_start: '16:00' }),
    }));
  });

  test('drierOptions rejects forecast-wet destinations (wet >= WET_SCORE), missing wetness, and accepts dry (< WET_SCORE)', () => {
    const band = { dateFrom: '2026-11-29', dateTo: '2026-12-04' };
    const wetByDate = new Map([
      ['2026-11-30', 0.56], // wet day (lead 4, gap 0.44 >= 0.25) -> MUST reject
      ['2026-12-01', 0.35], // exact WET_SCORE boundary -> MUST reject
      ['2026-12-02', 0.34], // just below WET_SCORE -> accept
      ['2026-12-03', Number.NaN], // malformed -> reject
    ]);
    const slots = [
      cand('2026-11-30'),
      cand('2026-12-01'),
      cand('2026-12-02'),
      cand('2026-12-03'),
      cand('2026-12-04'), // missing from map -> reject
    ];
    const options = rainTerm._test.drierOptions(slots, {
      service: visit(), band, run, currentWet: 1, wetByDate,
    });
    expect(options.map((o) => o.date)).toEqual(['2026-12-02']);
  });

  test('uses revalidated ctx.tierWindow/tierMeta for live refresh, preserves block reasons, and reserves budget for apply runs only', async () => {
    const { state } = await liveStateWith();
    const applyRun = { ...run, config: { ...run.config, mode: 'apply' } };
    const dryRun = { ...run, config: { ...run.config, mode: 'dry_run' } };
    // Pass 1 reserves LIVE_REFRESH_RESERVE only in apply mode; dry_run keeps all MAX_SEARCHES_PER_RUN searches.
    state.searches = rainTerm.MAX_SEARCHES_PER_RUN - rainTerm.LIVE_REFRESH_RESERVE;
    const cappedSvc = visit({ id: 'v-pass1-cap' });
    const cappedEval = freshEval();
    await rainTerm.note(state, { service: cappedSvc, prefs: {}, ctx: {}, guard: flexGuard(cappedSvc), evalResult: cappedEval, run: applyRun });
    expect(cappedEval.audit.constraints.rain_term.reason).toBe('search_budget');
    expect(rainTerm.hasLiveCandidate(state, cappedSvc)).toBe(false);

    candidateSlots.findValidCandidateSlots.mockResolvedValue({ candidates: [cand('2026-12-02', 't1', '10:00')] });
    const drySvc = visit({ id: 'v-dry-budget' });
    const dryEval = freshEval();
    await rainTerm.note(state, { service: drySvc, prefs: {}, ctx: {}, guard: flexGuard(drySvc), evalResult: dryEval, run: dryRun });
    expect(dryEval.audit.constraints.rain_term.reason).toBe('drier_date_found');

    // Reset searches/candidates and verify narrowed revalidated ctx.tierWindow logs RAIN_TERM_WINDOW_CHANGED (not SLOT_TAKEN).
    state.liveCandidates.clear();
    state.searches = 0;
    const s1 = visit({ id: 'v-reval-1' });
    const guard = flexGuard(s1);
    const ctx = { tierWindow: guard.window, tierMeta: guard.meta };
    await rainTerm.note(state, { service: s1, prefs: {}, ctx, guard, evalResult: freshEval(), run: applyRun });
    const searchesAfterPass1 = state.searches;

    const narrowed = { dateFrom: '2026-12-01', dateTo: '2026-12-01' };
    const r = liveRun({ rainTerm: state });
    const helpers = liveHelpers({
      recheckPlannedMove: jest.fn(async (entry) => {
        entry.ctx.tierWindow = narrowed;
        entry.ctx.tierMeta = { ...entry.guard.meta, window: narrowed, neighbors: { next: '2026-12-01' } };
        return null;
      }),
    });
    await rainTerm.applyLiveMoves(r, helpers);
    expect(state.searches).toBe(searchesAfterPass1 + 1);
    expect(helpers.applyMove).not.toHaveBeenCalled();
    expect(helpers.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'no_change',
      reason_code: 'RAIN_TERM_WINDOW_CHANGED',
      constraints: expect.objectContaining({
        rain_term: expect.objectContaining({ apply_status: 'window_changed' }),
      }),
    }));

    // Unreadable occupancy probe during refresh logs RAIN_TERM_OCCUPANCY_UNVERIFIED (not SLOT_TAKEN).
    const prevSharedGate = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    const probe = candidateSlots._internals.filterAndScoreSharedModelCandidates;
    try {
      const sProbe = visit({ id: 'v-probe-unv' });
      state.searches = 0;
      await rainTerm.note(state, { service: sProbe, prefs: {}, ctx: {}, guard: flexGuard(sProbe), evalResult: freshEval(), run: applyRun });
      probe.mockRejectedValueOnce(new Error('probe down'));
      const rProbe = liveRun({ rainTerm: state });
      const helpersProbe = liveHelpers();
      await rainTerm.applyLiveMoves(rProbe, helpersProbe);
      expect(helpersProbe.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
        action: 'no_change',
        reason_code: 'RAIN_TERM_OCCUPANCY_UNVERIFIED',
        constraints: expect.objectContaining({
          rain_term: expect.objectContaining({ apply_status: 'occupancy_unverified' }),
        }),
      }));
    } finally {
      probe.mockReset().mockImplementation(async (_svc, _geo, slots) => slots);
      if (prevSharedGate !== undefined) process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = prevSharedGate;
    }

    // Exhausting MAX_SEARCHES_PER_RUN before refresh records RAIN_TERM_SEARCH_BUDGET separately from SLOT_TAKEN.
    const s2 = visit({ id: 'v-budget-2' });
    state.searches = 0;
    await rainTerm.note(state, { service: s2, prefs: {}, ctx: {}, guard: flexGuard(s2), evalResult: freshEval(), run: applyRun });
    state.searches = rainTerm.MAX_SEARCHES_PER_RUN;
    const r2 = liveRun({ rainTerm: state });
    const helpers2 = liveHelpers();
    await rainTerm.applyLiveMoves(r2, helpers2);
    expect(helpers2.applyMove).not.toHaveBeenCalled();
    expect(helpers2.logDecision).toHaveBeenCalledWith('run-live-1', expect.objectContaining({
      action: 'no_change',
      reason_code: 'RAIN_TERM_SEARCH_BUDGET',
      constraints: expect.objectContaining({
        rain_term: expect.objectContaining({ apply_status: 'search_budget' }),
      }),
    }));
  });
});

describe('no paid road call', () => {
  // The slot finder's travel source with the allowance find-time gives providerTravel:false (maxRequests 0).
  test('createSchedulingTravel({ maxRequests: 0 }).preload never sends a request', async () => {
    const prev = process.env.GOOGLE_API_KEY;
    process.env.GOOGLE_API_KEY = 'test-key';
    try {
      const fetchImpl = jest.fn();
      const travel = require('../services/route-optimizer').createSchedulingTravel({ maxRequests: 0, fetchImpl });
      const leg = {
        from: { lat: 27.5, lng: -82.5 }, to: { lat: 27.4, lng: -82.4 }, date: '2099-01-05', departureMin: 600,
      };
      await travel.preload([leg]);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(travel.lookup(leg).source).toBe('conservative_model');
    } finally {
      if (prev === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = prev;
    }
  });
});
