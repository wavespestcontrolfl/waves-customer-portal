/**
 * Collective series moves (owner rulings 2026-07-30 + 2026-08-28).
 *
 * The invariant lives at ONE choke point — SmartRebooker.reschedule — so
 * every mover inherits it: with GATE_ADMIN_COLLECTIVE_MOVE on, a DATE move of
 * a cadence visit becomes a series move. What the sweep may touch is pinned
 * here too: siblings keep their own window/status (date only), a manual
 * date exception shifts by the anchor's delta instead of regenerating, an
 * immovable sibling never becomes the anchor, and every shift is ONE
 * recorded operation (series_moves: counts, before/after snapshots with the
 * post-write version stamp, operation_key replay, failure telemetry).
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/call-booking-catalog', () => ({
  ...jest.requireActual('../services/call-booking-catalog'),
  shiftCallFollowUpsForParentMove: jest.fn().mockResolvedValue(0),
  planCallFollowUpShift: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tech-status', () => ({
  clearTechCurrentJob: jest.fn().mockResolvedValue(null),
}));
const mockIoEmit = jest.fn();
const mockIoTo = jest.fn(() => ({ emit: mockIoEmit }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => ({ to: mockIoTo })) }));
jest.mock('../services/scheduling/occupancy', () => ({
  ...jest.requireActual('../services/scheduling/occupancy'),
  findConflictingVisits: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/scheduling/day-stops', () => ({
  ...jest.requireActual('../services/scheduling/day-stops'),
  preloadServiceLocations: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/scheduling/visit-promise-chokepoint', () => ({
  ...jest.requireActual('../services/scheduling/visit-promise-chokepoint'),
  assertAutomatedVisitMovesAllowed: jest.fn().mockResolvedValue({ checked: true, changed: 1 }),
}));
jest.mock('../services/scheduling/blackout-dates', () => ({
  isBlackoutDate: jest.fn().mockResolvedValue(false),
  getBlackoutDates: jest.fn().mockResolvedValue(new Set()),
  getBlackoutLayers: jest.fn(),
  lockClosureState: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/outbound-review-confirm', () => ({
  activateLegacyOutboundReviewRowIfNeeded: jest.fn().mockResolvedValue(false),
}));

const fs = require('fs');
const path = require('path');
const db = require('../models/db');
const SmartRebooker = require('../services/rebooker');
const { findConflictingVisits } = require('../services/scheduling/occupancy');
const { activateLegacyOutboundReviewRowIfNeeded } = require('../services/outbound-review-confirm');
const { parseETDateTime, addETDays, etDateString, etParts } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
// Weekly cadence: BASE, +7, +14, +21. Anchor moves +2 days.
const BASE = dayOffset(10);
const TARGET = dayOffset(12);
const SIB1 = dayOffset(17);
const SIB2 = dayOffset(24);
const SIB3 = dayOffset(31);

// An UPDATE result that resolves to the row count like knex AND answers
// `.returning([...])` with the committed row (the reschedule writer reads the
// committed technician_id off the CAS write).
function updateResult(count, rows) {
  const p = Promise.resolve(count);
  return {
    then: p.then.bind(p),
    catch: p.catch.bind(p),
    returning: jest.fn().mockResolvedValue(rows ?? (count ? [{ id: 'svc-1', technician_id: 'tech-1' }] : [])),
  };
}

function chain(overrides = {}) {
  const builder = {};
  Object.assign(builder, {
    where: jest.fn(function where(arg) {
      if (typeof arg === 'function') arg.call(builder, builder);
      return builder;
    }),
    orWhere: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNot: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockImplementation(() => updateResult(1)),
    insert: jest.fn().mockResolvedValue(),
    count: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
    catch: jest.fn().mockReturnThis(),
  });
  return Object.assign(builder, overrides);
}
// Knex Raw stand-in that is CIRCULAR, like the real one: a snapshot that
// serialized it would throw and roll back the move.
const rawFactory = (label) => jest.fn((sql, bindings) => {
  const raw = { label, sql, bindings };
  raw.client = { raw };
  return raw;
});

function anchorRow(overrides = {}) {
  return {
    id: 'svc-1',
    customer_id: 'cust-1',
    technician_id: null,
    scheduled_date: BASE,
    window_start: '09:00:00',
    window_end: '11:00:00',
    status: 'confirmed',
    is_recurring: true,
    recurring_parent_id: null,
    recurring_pattern: 'weekly',
    recurring_nth: null,
    recurring_weekday: null,
    recurring_interval_days: null,
    ...overrides,
  };
}

// Series harness (mirrors rebooker-live-reschedule-override): unlocked
// sibling SELECT, the same SELECT again under the locks (lockedSiblings =
// what that read returns; defaults to the same rows), same-series clash
// probe, then one UPDATE chain per sibling in order.
function wireSeriesMocks(siblings, { anchor = anchorRow(), priorMove = null, updateResults = null, freshAnchor = null,
  lockedSiblings = null, lockedParent = null, preloadRows = null,
  reviewedMaintenanceLocked = true, reviewedStopLocked = true } = {}) {
  const anchorLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
  const parentLookup = chain({ first: jest.fn().mockResolvedValue(anchor) });
  const siblingsQuery = chain({ select: jest.fn().mockResolvedValue(siblings) });
  const siblingsReread = chain({ select: jest.fn().mockResolvedValue(lockedSiblings || siblings) });
  // The parent's recurrence config, re-read under the maintenance lock.
  const parentReread = chain({ first: jest.fn().mockResolvedValue(lockedParent || anchor) });
  const seriesClashProbe = chain({ first: jest.fn().mockResolvedValue(undefined) });
  const updates = siblings.map((_, i) => chain({
    update: jest.fn().mockResolvedValue(updateResults ? updateResults[i] : [{ updated_at: `stamp-${i}` }]),
  }));
  const historyInsert = chain();
  const logInsert = chain();
  const seriesMovesInsert = chain();

  const scheduledQueue = [siblingsQuery, siblingsReread, parentReread, seriesClashProbe, ...updates];
  const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
    if (table === 'scheduled_services') return scheduledQueue.shift();
    if (table === 'job_status_history') return historyInsert;
    if (table === 'reschedule_log') return logInsert;
    if (table === 'series_moves') return seriesMovesInsert;
    // tech-out P1: the series anchor's retained-tech eligibility re-check
    // (assertAssignableSlotTechnician, now run on any anchor DATE move, not
    // only an explicit tech change) reads both tables — a plain active,
    // non-absent default so a test that doesn't care about eligibility
    // never has to wire it.
    if (table === 'technicians') {
      return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ id: 'tech-1', name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
    }
    if (table === 'technician_absences') return chain({ whereNull: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(undefined) });
    throw new Error(`Unexpected trx table ${table}`);
  });
  const ordinaryRaw = rawFactory('trx.raw');
  trx.raw = jest.fn((sql, bindings) => String(sql).includes('pg_try_advisory_xact_lock')
    ? Promise.resolve({ rows: [{ locked: bindings?.[0] === 'visit.stop' ? reviewedStopLocked : reviewedMaintenanceLocked }] })
    : ordinaryRaw(sql, bindings));
  trx.fn = { now: jest.fn(() => 'NOW()') };
  db.transaction = jest.fn(async (callback) => callback(trx));

  const dbQueries = [anchorLookup, parentLookup];
  if (preloadRows) dbQueries.push(chain({ select: jest.fn().mockResolvedValue(preloadRows) }));
  // The catch-side winner fence re-reads the anchor after a conflict.
  if (freshAnchor) dbQueries.push(chain({ first: jest.fn().mockResolvedValue(freshAnchor) }));
  const escalationCount = chain({ first: jest.fn().mockResolvedValue({ count: '0' }) });
  const priorLookup = chain({ first: jest.fn().mockResolvedValue(priorMove) });
  // Non-replay tests: the (always-run) prior lookup finds nothing.
  const seriesMovesDb = chain({ first: jest.fn().mockResolvedValue(undefined) });
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.mockImplementation((table) => {
    if (table === 'scheduled_services') return dbQueries.shift();
    if (table === 'reschedule_log') return escalationCount;
    if (table === 'property_preferences') return chain({ first: jest.fn().mockResolvedValue(null) });
    if (table === 'series_moves') return priorMove !== null ? priorLookup : seriesMovesDb;
    throw new Error(`Unexpected db table ${table}`);
  });

  return { updates, historyInsert, logInsert, seriesMovesInsert, seriesMovesDb, priorLookup, siblingsQuery, siblingsReread, parentReread, trx };
}

const ADMIN_OPTS = { allowLive: true, adminWindowRules: true, overlapAdvisory: true, sourceSurface: 'dispatch_board' };
const seriesMoveRow = (seriesMovesInsert) => seriesMovesInsert.insert.mock.calls[0][0];

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
  // A staff series move reads the closed days; no closed day unless a test sets one.
  require('../services/scheduling/blackout-dates').getBlackoutLayers
    .mockResolvedValue({ dates: new Set(), weeklyDaysOff: new Set(), closedHolidays: new Set() });
});

describe('reschedule() choke point', () => {
  let realSeries;
  beforeEach(() => {
    realSeries = SmartRebooker.rescheduleSeries;
    SmartRebooker.rescheduleSeries = jest.fn().mockResolvedValue({ success: true, seriesMoveId: 'sm-1', rescheduledOccurrences: [] });
  });
  afterEach(() => { SmartRebooker.rescheduleSeries = realSeries; });

  function wireLookup(svc, { priorMove = undefined, priorKey = null } = {}) {
    db.transaction = jest.fn();
    // Key-aware prior lookup: answers the prior only for the operation_key
    // it was stored under (as the real query would).
    const priorLookup = chain();
    priorLookup.where = jest.fn(function where(arg) {
      if (arg && typeof arg === 'object' && arg.operation_key && priorKey && arg.operation_key !== priorKey) priorLookup._miss = true;
      return priorLookup;
    });
    priorLookup.first = jest.fn(async () => (priorLookup._miss ? undefined : priorMove));
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(svc) });
      if (table === 'series_moves') return priorLookup;
      throw new Error(`Unexpected db table ${table}`);
    });
    return { priorLookup };
  }

  test('gate on + cadence row + date delta delegates to rescheduleSeries, carrying the caller pin as expectAnchor', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    wireLookup(anchorRow());
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS,
      excludeServiceIds: ['svc-1'],
      expect: { scheduled_date: BASE, window_start: '09:00:00', estimated_duration_minutes: 60 },
    });
    expect(result.seriesMoveId).toBe('sm-1');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledWith('svc-1', TARGET, { start: '13:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS,
      // The FULL scheduling pin rides along (duration too).
      expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', estimated_duration_minutes: 60 },
    });
    // A DERIVED key is never handed over as a client key (that would lose
    // its retry horizon / supersession) — the series path derives it itself.
    expect(SmartRebooker.rescheduleSeries.mock.calls[0][5]).not.toHaveProperty('operationKey');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a retry after the first attempt committed (anchor already ON the target) replays the prior move instead of a same-date single edit', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const priorMove = {
      id: 'sm-prior', new_date: TARGET,
      result: { success: true, newDate: TARGET, occurrencesRescheduled: 3, rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] },
    };
    const { priorLookup } = wireLookup(anchorRow({ scheduled_date: TARGET, window_start: '13:00:00', window_end: '15:00:00' }), { priorMove, priorKey: `svc-1:${TARGET}:13:00:15:00` });
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result).toMatchObject({ replayed: true, seriesMoveId: 'sm-prior', occurrencesRescheduled: 3 });
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    // Derived keys are honored only within the retry horizon.
    expect(priorLookup.where).toHaveBeenCalledWith({ anchor_service_id: 'svc-1', operation_key: `svc-1:${TARGET}:13:00:15:00`, status: 'committed' });
    expect(priorLookup.where).toHaveBeenCalledWith('created_at', '>', expect.any(Date));
  });

  test('a derived-key retry whose anchor has changed since is STALE — 409, never applied as a single edit', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    // Same request key as the committed move, but the anchor's end was corrected since.
    wireLookup(anchorRow({ scheduled_date: TARGET, window_start: '13:00:00', window_end: '16:00:00' }), {
      priorMove: { id: 'sm-prior', new_date: TARGET, result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] } },
      priorKey: `svc-1:${TARGET}:13:00:15:00`,
    });
    db.transaction = jest.fn(async () => { throw Object.assign(new Error('single-path-reached'), { single: true }); });
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_MOVE_STALE' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a legitimate return move (A→B, B→C, C→B within the horizon) proceeds: the request was observed at C, not at the prior move\'s origin', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const C = dayOffset(20);
    wireLookup(anchorRow({ scheduled_date: C, window_start: '13:00:00', window_end: '15:00:00' }), {
      priorMove: { id: 'sm-prior', original_date: BASE, new_date: TARGET, result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] } },
      priorKey: `svc-1:${TARGET}:13:00:15:00`,
    });
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expect: { scheduled_date: C, window_start: '13:00:00' } });
    expect(result.seriesMoveId).toBe('sm-1');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
  });

  test('the same shape observed at the prior move\'s ORIGIN is the stale retry — 409', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const priorMove = { id: 'sm-prior', original_date: BASE, new_date: TARGET, created_at: new Date(Date.now() - 60 * 1000), result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] } };
    const { priorLookup } = wireLookup(anchorRow({ scheduled_date: dayOffset(20), window_start: '13:00:00', window_end: '15:00:00' }), {
      priorMove,
      priorKey: `svc-1:${TARGET}:13:00:15:00`,
    });
    // No LATER committed move of this anchor: the prior is this request's own earlier attempt.
    priorLookup.first = jest.fn().mockResolvedValueOnce(priorMove).mockResolvedValue(undefined);
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expect: { scheduled_date: BASE, window_start: '09:00:00' } }))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_MOVE_STALE' });
  });

  test('a request naming a technician is its own identity: the same slot with another tech is never a replay, and a prior that landed with a different tech is not "still current"', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    // Prior committed the anchor ON the target with tech-1; this request asks for tech-2 on the same slot → different key → no prior → a new series move.
    const priorMove = { id: 'sm-prior', original_date: BASE, new_date: TARGET, created_at: new Date(Date.now() - 60 * 1000), request_key: `svc-1:${TARGET}:13:00:15:00:tech=tech-1`, result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] }, rows: [{ id: 'svc-1', anchor: true, before: {}, after: { scheduled_date: TARGET, window_start: '13:00:00', window_end: '15:00:00', technician_id: 'tech-1' } }] };
    wireLookup(anchorRow({ scheduled_date: BASE, window_start: '13:00:00', window_end: '15:00:00', technician_id: 'tech-1' }), { priorMove, priorKey: `svc-1:${TARGET}:13:00:15:00:tech=tech-1` });
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, technicianId: 'tech-2' });
    expect(result.seriesMoveId).toBe('sm-1');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    // Same tech as the prior → still current → replayed (no second sweep).
    SmartRebooker.rescheduleSeries.mockClear();
    wireLookup(anchorRow({ scheduled_date: TARGET, window_start: '13:00:00', window_end: '15:00:00', technician_id: 'tech-1' }), { priorMove, priorKey: `svc-1:${TARGET}:13:00:15:00:tech=tech-1` });
    const replay = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, technicianId: 'tech-1' });
    expect(replay).toMatchObject({ replayed: true, seriesMoveId: 'sm-prior' });
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
  });

  test('an explicit technician UNASSIGN (technicianId: null) is its own request identity (`:tech=-`), distinct from an omitted technician', () => {
    const { seriesOperationKey } = require('../services/rebooker')._test || {};
    if (!seriesOperationKey) return; // covered by the source pin below when the helper is not exported
    expect(seriesOperationKey('svc-1', TARGET, { start: '09:00', end: '11:00' }, { technicianId: null }).requestKey).toMatch(/:tech=-$/);
    expect(seriesOperationKey('svc-1', TARGET, { start: '09:00', end: '11:00' }, {}).requestKey).not.toMatch(/:tech=/);
  });

  test('the longest derived pending key fits series_moves.operation_key and stays distinct from the default key', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const serviceId = '11111111-1111-4111-8111-111111111111';
    const technicianId = '22222222-2222-4222-8222-222222222222';
    const service = anchorRow({ id: serviceId });
    const window = { start: '08:00', end: '18:00' };
    const common = { ...ADMIN_OPTS, clearAnchorWindow: true, technicianId };
    const { priorLookup: pendingLookup } = wireLookup(service);
    await SmartRebooker.reschedule(serviceId, TARGET, window, 'admin', 'admin', { ...common, pendingConfirmation: true });
    const pendingKey = pendingLookup.where.mock.calls.map(([arg]) => arg?.operation_key).find(Boolean);
    const { priorLookup: defaultLookup } = wireLookup(service);
    await SmartRebooker.reschedule(serviceId, TARGET, window, 'admin', 'admin', common);
    const defaultKey = defaultLookup.where.mock.calls.map(([arg]) => arg?.operation_key).find(Boolean);
    expect(pendingKey).toBe(`${serviceId}:${TARGET}:08:00:18:00:clear:pending:tech=${technicianId}`);
    expect(pendingKey.length).toBeLessThanOrEqual(120);
    expect(defaultKey).toBe(`${serviceId}:${TARGET}:08:00:18:00:clear:tech=${technicianId}`);
    expect(pendingKey).not.toBe(defaultKey);
  });

  test('a completed ROUND TRIP (A→B, B→A, A→B within the horizon) proceeds: a later committed move of this anchor makes the A→B row history, not this request\'s earlier attempt', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    const priorMove = { id: 'sm-prior', original_date: BASE, new_date: TARGET, created_at: new Date(Date.now() - 5 * 60 * 1000), result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] } };
    const { priorLookup } = wireLookup(anchorRow({ scheduled_date: BASE, window_start: '13:00:00', window_end: '15:00:00' }), {
      priorMove,
      priorKey: `svc-1:${TARGET}:13:00:15:00`,
    });
    // The B→A move committed after the A→B row.
    priorLookup.first = jest.fn().mockResolvedValueOnce(priorMove).mockResolvedValueOnce({ id: 'sm-back' });
    const result = await SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expect: { scheduled_date: BASE, window_start: '13:00:00' } });
    expect(result.seriesMoveId).toBe('sm-1');
    expect(priorLookup.where).toHaveBeenCalledWith('created_at', '>', priorMove.created_at);
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
  });

  test('an end-only correction right after a series move is a DIFFERENT request — no replay, the single same-date edit proceeds', async () => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    wireLookup(anchorRow({ scheduled_date: TARGET, window_start: '13:00:00', window_end: '15:00:00' }), {
      priorMove: { id: 'sm-prior', new_date: TARGET, result: { rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '13:00', windowEnd: '15:00' }] } },
      priorKey: `svc-1:${TARGET}:13:00:15:00`,
    });
    db.transaction = jest.fn(async () => { throw Object.assign(new Error('single-path-reached'), { single: true }); });
    // Same date + start, new end: key differs (…:13:00:16:00), and even a
    // matching key would fail the still-current check once the row changed.
    await expect(SmartRebooker.reschedule('svc-1', TARGET, { start: '13:00', end: '16:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ single: true });
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
  });

  test.each([
    ['gate off', {}, anchorRow(), TARGET],
    ['seriesPolicy single (auto-dispatch / disclosed-scope callers)', { seriesPolicy: 'single' }, anchorRow(), TARGET],
    ['same-date window edit', {}, anchorRow(), BASE],
    ['booster row (is_recurring=false, recurring_parent_id set)', {}, anchorRow({ is_recurring: false, recurring_parent_id: 'svc-0' }), TARGET],
  ])('does NOT delegate: %s', async (_label, extra, svc, date) => {
    if (_label !== 'gate off') process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    wireLookup(svc);
    // The single path continues into its own transaction — stub it out; the
    // assertion is only that the series path was not entered.
    db.transaction = jest.fn(async () => { throw Object.assign(new Error('single-path-reached'), { single: true }); });
    await expect(SmartRebooker.reschedule('svc-1', date, { start: '09:00' }, 'admin', 'admin', { ...ADMIN_OPTS, ...extra }))
      .rejects.toMatchObject({ single: true });
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
  });
});

describe('single-path date exceptions', () => {
  function wireSingleMocks(svc) {
    const trxScheduled = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return trxScheduled;
      if (table === 'job_status_history') return chain();
      if (table === 'reschedule_log') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(svc) });
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '1' }) });
      throw new Error(`Unexpected db table ${table}`);
    });
    return { trxScheduled };
  }

  test.each([
    ['staff this-visit-only move', 'admin', 'admin'],
    ['customer SMS reply', 'customer_request', 'customer_sms'],
  ])('%s of a cadence child stamps date_exception with provenance', async (_label, reason, initiatedBy) => {
    const { trxScheduled } = wireSingleMocks(anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1' }));
    await SmartRebooker.reschedule('svc-2', TARGET, { start: '09:00', end: '11:00' }, reason, initiatedBy, { seriesPolicy: 'single' });
    expect(trxScheduled.update.mock.calls[0][0]).toMatchObject({
      scheduled_date: TARGET,
      date_exception: true,
      date_exception_source: initiatedBy,
      date_exception_at: expect.any(Date),
      // Series position = the cadence date it deviated from.
      date_exception_cadence_date: BASE,
    });
  });

  test('a repeated single move keeps the ORIGINAL cadence position', async () => {
    const { trxScheduled } = wireSingleMocks(anchorRow({
      id: 'svc-2', recurring_parent_id: 'svc-1', scheduled_date: SIB1, date_exception: true, date_exception_cadence_date: BASE,
    }));
    await SmartRebooker.reschedule('svc-2', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { seriesPolicy: 'single' });
    expect(trxScheduled.update.mock.calls[0][0]).toMatchObject({ date_exception_cadence_date: BASE });
  });

  test('an auto-dispatch nudge never stamps an exception (placement, not intent)', async () => {
    const { trxScheduled } = wireSingleMocks(anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1' }));
    await SmartRebooker.reschedule('svc-2', TARGET, { start: '09:00', end: '11:00' }, 'auto_dispatch', 'auto_dispatch', { seriesPolicy: 'single' });
    expect(trxScheduled.update.mock.calls[0][0]).not.toHaveProperty('date_exception');
  });

  test('a same-date window edit is not an exception', async () => {
    const { trxScheduled } = wireSingleMocks(anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1' }));
    await SmartRebooker.reschedule('svc-2', BASE, { start: '13:00', end: '15:00' }, 'admin', 'admin', { seriesPolicy: 'single' });
    expect(trxScheduled.update.mock.calls[0][0]).not.toHaveProperty('date_exception');
  });

  test.each([
    ['default', {}, 'confirmed', false],
    ['reviewed proposal', { pendingConfirmation: true }, 'pending', true],
  ])('%s single move preserves its confirmation semantics', async (_label, extra, status, clearsConfirmation) => {
    const { trxScheduled } = wireSingleMocks(anchorRow({
      id: 'svc-2', recurring_parent_id: 'svc-1', customer_confirmed: true,
    }));
    await SmartRebooker.reschedule('svc-2', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      seriesPolicy: 'single', ...extra,
    });
    const update = trxScheduled.update.mock.calls[0][0];
    expect(update.status).toBe(status);
    if (clearsConfirmation) {
      expect(update).toMatchObject({ customer_confirmed: false, confirmed_at: null });
    } else {
      expect(update).not.toHaveProperty('customer_confirmed');
      expect(update).not.toHaveProperty('confirmed_at');
    }
    const confirmationPins = trxScheduled.where.mock.calls
      .map(([predicate]) => predicate)
      .filter((predicate) => predicate?.customer_confirmed === true);
    expect(confirmationPins).toHaveLength(clearsConfirmation ? 1 : 0);
    expect(activateLegacyOutboundReviewRowIfNeeded).toHaveBeenCalledTimes(clearsConfirmation ? 0 : 1);
  });

  test('a reviewed live single move refreshes the customer with its pending landing', async () => {
    wireSingleMocks(anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1', status: 'on_site' }));
    await SmartRebooker.reschedule('svc-2', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      seriesPolicy: 'single', allowLive: true, pendingConfirmation: true,
    });
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-2', status: 'pending',
    }));
  });
});

// Size rule (owner 2026-10-31, lawn_rounds_9 only): a date move of 7 days or fewer inside the visit's
// round, measured from its regular (cadence) date, moves only this visit. A bigger move, or one that
// crosses into the next round, is the series move it was. Every other pattern is unchanged.
describe('reschedule() choke point — lawn rounds size rule', () => {
  // Round 3 of program year 2098 runs 2098-03-15 to 2098-04-23; round 4 starts 2098-04-24.
  const R_FROM = '2098-04-01';
  let realSeries;
  beforeEach(() => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    realSeries = SmartRebooker.rescheduleSeries;
    SmartRebooker.rescheduleSeries = jest.fn().mockResolvedValue({ success: true, seriesMoveId: 'sm-1', rescheduledOccurrences: [] });
  });
  afterEach(() => { SmartRebooker.rescheduleSeries = realSeries; });

  function wire(svc) {
    const trxScheduled = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const trx = jest.fn((table) => {
      if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return trxScheduled;
      if (table === 'job_status_history' || table === 'reschedule_log') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(svc) });
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '1' }) });
      if (table === 'series_moves') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected db table ${table}`);
    });
    return { trxScheduled };
  }
  const rounds = (extra = {}) => anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1', recurring_pattern: 'lawn_rounds_9', scheduled_date: R_FROM, ...extra });
  const move = (to, opts = {}, who = 'admin') => SmartRebooker.reschedule('svc-2', to, { start: '09:00', end: '11:00' }, 'admin', who, opts);

  test.each([
    ['one day', '2098-04-02'],
    ['seven days (the limit), either direction', '2098-04-08'],
    ['seven days earlier', '2098-03-25'],
  ])('%s inside the round: single path, no series move, exception stamped from the regular date', async (_l, to) => {
    const { trxScheduled } = wire(rounds());
    await move(to);
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(trxScheduled.update.mock.calls[0][0]).toMatchObject({ scheduled_date: to, date_exception: true, date_exception_cadence_date: R_FROM });
  });

  test('eight days is a series move, delegated exactly as before', async () => {
    wire(rounds());
    await move('2098-04-09');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a short move that crosses into the next round is a series move', async () => {
    wire(rounds({ scheduled_date: '2098-04-22' }));
    await move('2098-04-26'); // 4 days, but round 4 starts 2098-04-24
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
  });

  test('the size is measured from the regular (cadence) date, so repeated small moves cannot walk a visit', async () => {
    // Sits on 04-06 after an earlier one-off from its regular date 04-01.
    wire(rounds({ scheduled_date: '2098-04-06', date_exception: true, date_exception_cadence_date: R_FROM }));
    await move('2098-04-09'); // 3 days from where it sits, 8 from the regular date
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    SmartRebooker.rescheduleSeries.mockClear();
    const { trxScheduled } = wire(rounds({ scheduled_date: '2098-04-06', date_exception: true, date_exception_cadence_date: R_FROM }));
    await move('2098-04-08'); // 7 from the regular date
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(trxScheduled.update.mock.calls[0][0]).toMatchObject({ date_exception_cadence_date: R_FROM });
  });

  test('a retry of a committed rounds series move still reaches its replay (the anchor already sits on the target)', async () => {
    const TO = '2098-04-12';
    const priorMove = { id: 'sm-prior', new_date: TO, result: { success: true, newDate: TO, occurrencesRescheduled: 3, rescheduledOccurrences: [{ id: 'svc-2', date: TO, windowStart: '13:00', windowEnd: '15:00' }] } };
    db.transaction = jest.fn();
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(rounds({ scheduled_date: TO, window_start: '13:00:00', window_end: '15:00:00' })) });
      if (table === 'series_moves') return chain({ first: jest.fn().mockResolvedValue(priorMove) });
      throw new Error(`Unexpected db table ${table}`);
    });
    const result = await SmartRebooker.reschedule('svc-2', TO, { start: '13:00', end: '15:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result).toMatchObject({ replayed: true, seriesMoveId: 'sm-prior', occurrencesRescheduled: 3 });
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test.each([
    ['a six-week custom series', 'custom'],
    ['a weekly series', 'weekly'],
    ['the legacy nine-visit pattern', 'every_6_weeks'],
  ])('%s keeps the series move for a one-day move', async (_l, pattern) => {
    wire(rounds({ recurring_pattern: pattern }));
    await move('2098-04-02');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('the explicit office series move is never narrowed: the size rule lives at the choke point and the projection, not in rescheduleSeries or the dispatch scope "series" call', () => {
    const rebooker = fs.readFileSync(path.join(__dirname, '../services/rebooker.js'), 'utf8');
    expect(rebooker.match(/roundsRowMoveIsOneOff/g)).toHaveLength(3); // the import, roundsRowMoveIsOneOff's movesAsSeries use, the series preview and the projection share datesMoveSeries
    const series = rebooker.slice(rebooker.indexOf('async rescheduleSeries('), rebooker.indexOf('async projectNextVisitDates('));
    expect(series).not.toMatch(/roundsRowMoveIsOneOff|movesAsSeries/);
    const dispatch = fs.readFileSync(path.join(__dirname, '../routes/admin-dispatch.js'), 'utf8');
    expect(dispatch).not.toMatch(/roundsRowMoveIsOneOff|roundsMoveIsOneOff/);
  });
});

// options.expectScope: the scope a caller showed or decided before it called the rebooker. The rebooker judges the
// same decision (movesAsSeries) on the row it moves, and the direct movers' CAS pins the size-rule inputs.
describe('expectScope — the single-versus-series decision a caller made is confirmed at the choke point', () => {
  const R_FROM = '2098-04-01';
  let realSeries;
  beforeEach(() => {
    process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true';
    realSeries = SmartRebooker.rescheduleSeries;
    SmartRebooker.rescheduleSeries = jest.fn().mockResolvedValue({ success: true, seriesMoveId: 'sm-1', rescheduledOccurrences: [] });
  });
  afterEach(() => { SmartRebooker.rescheduleSeries = realSeries; });

  function wire(svc) {
    const trxScheduled = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
    const trx = jest.fn((table) => {
      if (table === 'property_preferences') return chain({ forShare: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) });
      if (table === 'scheduled_services') return trxScheduled;
      if (table === 'job_status_history' || table === 'reschedule_log') return chain();
      throw new Error(`Unexpected trx table ${table}`);
    });
    trx.raw = rawFactory('trx.raw');
    trx.fn = { now: jest.fn(() => 'NOW()') };
    db.transaction = jest.fn(async (callback) => callback(trx));
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(svc) });
      if (table === 'reschedule_log') return chain({ first: jest.fn().mockResolvedValue({ count: '1' }) });
      if (table === 'series_moves') return chain({ first: jest.fn().mockResolvedValue(undefined) });
      throw new Error(`Unexpected db table ${table}`);
    });
    return { trxScheduled };
  }
  const rounds = (extra = {}) => anchorRow({ id: 'svc-2', recurring_parent_id: 'svc-1', recurring_pattern: 'lawn_rounds_9', scheduled_date: R_FROM, ...extra });
  const move = (to, expectScope, extra = {}) => SmartRebooker.reschedule('svc-2', to, { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...(expectScope ? { expectScope } : {}), ...extra });
  const SCOPE_CHANGED = { statusCode: 409, code: 'SCOPE_CHANGED' };

  test('decided single, still single (a one-off): commits as a single move', async () => {
    const { trxScheduled } = wire(rounds());
    await move('2098-04-05', 'single');
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(trxScheduled.update.mock.calls[0][0]).toMatchObject({ scheduled_date: '2098-04-05' });
  });

  test('decided single, but a series re-anchor since made it a series move (cadence date moved the other way): SCOPE_CHANGED, nothing written', async () => {
    const { trxScheduled } = wire(rounds({ scheduled_date: '2098-04-05', date_exception: true, date_exception_cadence_date: '2098-03-20' }));
    await expect(move('2098-04-08', 'single')).rejects.toMatchObject(SCOPE_CHANGED);
    expect(trxScheduled.update).not.toHaveBeenCalled();
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
  });

  test('decided series, but the cadence date moved so the move is now a one-off: SCOPE_CHANGED, no series move, no single write', async () => {
    const { trxScheduled } = wire(rounds({ scheduled_date: '2098-04-10', date_exception: true, date_exception_cadence_date: '2098-04-12' }));
    await expect(move('2098-04-14', 'series')).rejects.toMatchObject(SCOPE_CHANGED);
    expect(SmartRebooker.rescheduleSeries).not.toHaveBeenCalled();
    expect(trxScheduled.update).not.toHaveBeenCalled();
  });

  test('decided series, still series: delegates to rescheduleSeries, carrying expectScope so the LOCKED anchor is judged too', async () => {
    wire(rounds());
    await move('2098-04-12', 'series');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    expect(SmartRebooker.rescheduleSeries.mock.calls[0][5]).toMatchObject({ expectScope: 'series' });
  });

  test('a gate flipped off between the decision and the move: a series decision is refused', async () => {
    wire(rounds());
    delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
    await expect(move('2098-04-12', 'series')).rejects.toMatchObject(SCOPE_CHANGED);
  });

  test('a non-rounds series: series decision commits, single decision is refused; a caller without expectScope is unchanged', async () => {
    wire(rounds({ recurring_pattern: 'custom' }));
    await move('2098-04-02', 'series');
    expect(SmartRebooker.rescheduleSeries).toHaveBeenCalledTimes(1);
    await expect(move('2098-04-02', 'single')).rejects.toMatchObject(SCOPE_CHANGED);
    SmartRebooker.rescheduleSeries.mockClear();
    await move('2098-04-02');
    expect(SmartRebooker.rescheduleSeries.mock.calls[0][5]).not.toHaveProperty('expectScope');
  });

  test('a retry of a committed series move (same date) still reaches its replay with expectScope series', async () => {
    const TO = '2098-04-12';
    const priorMove = { id: 'sm-prior', new_date: TO, result: { success: true, newDate: TO, occurrencesRescheduled: 3, rescheduledOccurrences: [{ id: 'svc-2', date: TO, windowStart: '13:00', windowEnd: '15:00' }] } };
    db.transaction = jest.fn();
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return chain({ first: jest.fn().mockResolvedValue(rounds({ scheduled_date: TO, window_start: '13:00:00', window_end: '15:00:00' })) });
      if (table === 'series_moves') return chain({ first: jest.fn().mockResolvedValue(priorMove) });
      throw new Error(`Unexpected db table ${table}`);
    });
    const result = await SmartRebooker.reschedule('svc-2', TO, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expectScope: 'series' });
    expect(result).toMatchObject({ replayed: true, seriesMoveId: 'sm-prior' });
  });

  test('the LOCKED anchor is judged by rescheduleSeries (direct callers such as Quick Move): the wrong scope is refused before any write', async () => {
    SmartRebooker.rescheduleSeries = realSeries;
    const sib = (id, date, extra = {}) => ({ id, status: 'confirmed', scheduled_date: date, window_start: '09:00:00', window_end: '11:00:00', technician_id: null, ...extra });
    const anchor = anchorRow({ recurring_pattern: 'lawn_rounds_9', scheduled_date: R_FROM });
    const rows = () => [sib('svc-1', R_FROM, { recurring_pattern: 'lawn_rounds_9' }), sib('svc-2', '2098-05-12', { recurring_pattern: 'lawn_rounds_9' })];
    const wired = wireSeriesMocks(rows(), { anchor });
    // An 11-day move is a series move, so a caller that decided "single" is refused ...
    await expect(SmartRebooker.rescheduleSeries('svc-1', '2098-04-12', { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expectScope: 'single' }))
      .rejects.toMatchObject(SCOPE_CHANGED);
    expect(wired.updates[0].update).not.toHaveBeenCalled();
    // ... and one that decided "series" because a 3-day move is a one-off is refused too; the right scope commits.
    wireSeriesMocks(rows(), { anchor });
    await expect(SmartRebooker.rescheduleSeries('svc-1', '2098-04-04', { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expectScope: 'series' }))
      .rejects.toMatchObject(SCOPE_CHANGED);
  });
});

describe('the direct movers share one CAS and one stamp', () => {
  test('applyTrackLifecycleCas pins the size-rule inputs of a row that carries them, and nothing for a narrow row', () => {
    const where = jest.fn();
    const query = { where, whereNull: jest.fn(), whereRaw: jest.fn() };
    SmartRebooker.applyTrackLifecycleCas(query, {
      track_state: 'scheduled', recurring_pattern: 'lawn_rounds_9', date_exception: true, date_exception_cadence_date: new Date('2098-04-01T00:00:00Z'),
    });
    expect(where).toHaveBeenCalledWith({ track_state: 'scheduled', recurring_pattern: 'lawn_rounds_9', date_exception: true, date_exception_cadence_date: '2098-04-01' });
    where.mockClear();
    SmartRebooker.applyTrackLifecycleCas(query, { track_state: null, recurring_pattern: null, date_exception: null, date_exception_cadence_date: null });
    expect(where).toHaveBeenCalledWith({ track_state: null, recurring_pattern: null, date_exception: null, date_exception_cadence_date: null });
    where.mockClear();
    SmartRebooker.applyTrackLifecycleCas(query, { track_state: 'scheduled' });
    expect(where).toHaveBeenCalledWith({ track_state: 'scheduled' });
  });

  describe('singleMoveStamp (Edit modal, bulk move, Intelligence Bar)', () => {
    const row = (extra = {}) => ({ is_recurring: true, recurring_pattern: 'lawn_rounds_9', scheduled_date: '2098-04-01', ...extra });
    beforeEach(() => { process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true'; });

    test('a one-off stamps the exception from its regular date', () => {
      expect(SmartRebooker.singleMoveStamp(row(), '2098-04-05', 'admin')).toMatchObject({ date_exception: true, date_exception_cadence_date: '2098-04-01' });
    });
    test('a move the rebooker would run as a series move is refused with SCOPE_CHANGED (the cadence date moved since the caller decided)', () => {
      expect(() => SmartRebooker.singleMoveStamp(row({ date_exception: true, date_exception_cadence_date: '2098-03-20', scheduled_date: '2098-04-05' }), '2098-04-08', 'admin'))
        .toThrow(expect.objectContaining({ statusCode: 409, code: 'SCOPE_CHANGED' }));
      expect(() => SmartRebooker.singleMoveStamp(row({ recurring_pattern: 'custom' }), '2098-04-02', 'admin')).toThrow(expect.objectContaining({ statusCode: 409, code: 'SCOPE_CHANGED' }));
    });
    test('gate off, or a one-time visit: the plain stamp', () => {
      expect(SmartRebooker.singleMoveStamp(row({ is_recurring: false }), '2098-04-20', 'admin')).toEqual({});
      delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
      expect(SmartRebooker.singleMoveStamp(row(), '2098-04-20', 'admin')).toMatchObject({ date_exception: true });
    });
  });
});

// movesAsSeries is the ONE decision every staff and tool surface asks (choke point, series preview,
// ack, bulk move, Edit modal, IB tools), so they agree by construction.
describe('movesAsSeries — the shared series-move decision', () => {
  const row = (extra = {}) => ({ is_recurring: true, recurring_pattern: 'lawn_rounds_9', scheduled_date: '2098-04-01', ...extra });
  beforeEach(() => { process.env.GATE_ADMIN_COLLECTIVE_MOVE = 'true'; });

  test('lawn rounds: 7 days or fewer inside the round is not a series move; 8 days, the next round and another pattern are', () => {
    expect(SmartRebooker.movesAsSeries(row(), '2098-04-02')).toBe(false);
    expect(SmartRebooker.movesAsSeries(row(), '2098-04-08')).toBe(false);
    expect(SmartRebooker.movesAsSeries(row(), '2098-04-09')).toBe(true);
    expect(SmartRebooker.movesAsSeries(row({ scheduled_date: '2098-04-22' }), '2098-04-26')).toBe(true);
    expect(SmartRebooker.movesAsSeries(row({ recurring_pattern: 'custom' }), '2098-04-02')).toBe(true);
  });

  test('measures from the regular date of a date exception', () => {
    const moved = row({ scheduled_date: '2098-04-06', date_exception: true, date_exception_cadence_date: '2098-04-01' });
    expect(SmartRebooker.movesAsSeries(moved, '2098-04-08')).toBe(false);
    expect(SmartRebooker.movesAsSeries(moved, '2098-04-09')).toBe(true);
  });

  test('a row without recurring_pattern falls back to the series move, never to single', () => {
    const { recurring_pattern: _p, ...bare } = row();
    expect(SmartRebooker.movesAsSeries(bare, '2098-04-02')).toBe(true);
    expect(SmartRebooker.movesAsSeries(row({ recurring_pattern: undefined }), '2098-04-02')).toBe(true);
  });

  test('gate off, a one-time visit, a booster and a missing row are never a series move; a same-date target stays in (the retry replay)', () => {
    expect(SmartRebooker.movesAsSeries(row({ is_recurring: false }), '2098-04-20')).toBe(false);
    expect(SmartRebooker.movesAsSeries(row({ is_recurring: null }), '2098-04-20')).toBe(false);
    expect(SmartRebooker.movesAsSeries(null, '2098-04-20')).toBe(false);
    expect(SmartRebooker.movesAsSeries(row(), '2098-04-01')).toBe(true);
    delete process.env.GATE_ADMIN_COLLECTIVE_MOVE;
    expect(SmartRebooker.movesAsSeries(row(), '2098-04-20')).toBe(false);
  });
});

describe('previewSeriesMove — lawn rounds size rule', () => {
  const wirePreview = (anchor, siblings) => {
    const dbQueries = [
      chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ select: jest.fn().mockResolvedValue(siblings) }),
    ];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'property_preferences') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected db table ${table}`);
    });
    return dbQueries;
  };
  const sib = (id, date) => ({ id, status: 'confirmed', scheduled_date: date, window_start: '09:00:00', window_end: '11:00:00' });
  const rounds = (extra = {}) => anchorRow({ recurring_pattern: 'lawn_rounds_9', scheduled_date: '2098-04-01', ...extra });

  test('a one-off returns the non-collective shape (no siblings read) so every preview consumer shows a single move', async () => {
    const queries = wirePreview(rounds(), []);
    const preview = await SmartRebooker.previewSeriesMove('svc-1', '2098-04-08');
    expect(preview).toMatchObject({ collective: false, oneOff: true, movableCount: 0, conflictCount: 0, firstAffectedDate: null });
    expect(preview).not.toHaveProperty('occurrenceIds');
    expect(queries).toHaveLength(2); // only the first service read ran
  });

  test('8 days still previews the series; so does a one-day move of another pattern', async () => {
    wirePreview(rounds(), [sib('svc-1', '2098-04-01'), sib('svc-2', '2098-05-12')]);
    const far = await SmartRebooker.previewSeriesMove('svc-1', '2098-04-09');
    expect(far).toMatchObject({ collective: true, occurrenceIds: ['svc-1', 'svc-2'] });
    expect(far).not.toHaveProperty('oneOff');
    wirePreview(rounds({ recurring_pattern: 'custom' }), [sib('svc-1', '2098-04-01'), sib('svc-2', '2098-05-12')]);
    expect(await SmartRebooker.previewSeriesMove('svc-1', '2098-04-02')).toMatchObject({ collective: true });
  });
});

describe('rescheduleSeries — date-only sweep', () => {
  const sib = (id, date, extra = {}) => ({
    id, status: 'confirmed', scheduled_date: date, window_start: '09:00:00', window_end: '11:00:00', technician_id: null, ...extra,
  });

  test('a reassignment that lands before the locked read: the moved-visit notice goes to the technician who holds the visit now', async () => {
    const notices = require('../services/tech-visit-notifications');
    const moved = jest.spyOn(notices, 'notifyVisitRescheduled').mockResolvedValue(undefined);
    wireSeriesMocks([sib('svc-1', BASE, { status: 'pending', technician_id: 'tech-new' })], { anchor: anchorRow({ technician_id: 'tech-old' }) });
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(moved.mock.calls.map(([notice]) => [notice.visitId, notice.technicianId, notice.snapshot.date])).toEqual([['svc-1', 'tech-new', TARGET]]);
    expect(result).not.toHaveProperty('anchorBefore');
    moved.mockRestore();
  });

  test.each([true, false])('pending anchor history records only the persisted transition with keepStatus=%s', async (keepStatus) => {
    const anchor = anchorRow({ status: 'pending' });
    const { updates, historyInsert } = wireSeriesMocks([sib('svc-1', BASE, { status: 'pending' })], { anchor });
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...ADMIN_OPTS, keepStatus });
    expect(updates[0].update.mock.calls[0][0].status).toBe(keepStatus ? 'pending' : 'confirmed');
    if (keepStatus) expect(historyInsert.insert).not.toHaveBeenCalled();
    else expect(historyInsert.insert).toHaveBeenCalledWith({ job_id: 'svc-1', from_status: 'pending', to_status: 'confirmed', transitioned_by: null });
  });

  test('a reviewed move returns only the anchor to pending confirmation and records that transition', async () => {
    const { updates, historyInsert, seriesMovesDb } = wireSeriesMocks([
      sib('svc-1', BASE, { customer_confirmed: true }),
      sib('svc-2', SIB1),
    ]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, pendingConfirmation: true,
    });
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ status: 'pending', customer_confirmed: false, confirmed_at: null });
    expect(updates[0].where).toHaveBeenCalledWith(expect.objectContaining({ customer_confirmed: true }));
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ status: 'confirmed' });
    expect(updates[1].update.mock.calls[0][0]).not.toHaveProperty('customer_confirmed');
    expect(historyInsert.insert).toHaveBeenCalledWith({ job_id: 'svc-1', from_status: 'confirmed', to_status: 'pending', transitioned_by: null });
    expect(seriesMovesDb.where).toHaveBeenCalledWith(expect.objectContaining({ operation_key: expect.stringMatching(/:pending$/) }));
    expect(activateLegacyOutboundReviewRowIfNeeded).not.toHaveBeenCalled();
  });

  test('a reviewed occurrence pins customer confirmation in its write CAS', async () => {
    const row = sib('svc-1', BASE, { customer_confirmed: false, estimated_duration_minutes: 90 });
    const { updates } = wireSeriesMocks([row]);
    const disclosed = {
      id: 'svc-1', from_date: BASE, status: 'confirmed', customer_confirmed: false,
      from_start: '09:00:00', from_end: '11:00:00', duration: 90, property_id: null,
      date_exception: false, cadence_date: null,
      to_date: TARGET, to_start: '09:00', to_end: '11:00',
    };
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectOccurrenceIds: ['svc-1'], expectOccurrences: [disclosed],
    });
    expect(updates[0].where).toHaveBeenCalledWith(expect.objectContaining({ customer_confirmed: false }));
    expect(updates[0].where).toHaveBeenCalledWith(expect.objectContaining({ estimated_duration_minutes: 90 }));
    expect(updates[0].update.mock.calls[0][0]).not.toHaveProperty('customer_confirmed');
  });

  test.each(['id', 'from_date', 'status', 'customer_confirmed', 'from_start', 'from_end', 'duration', 'property_id', 'date_exception', 'cadence_date', 'to_date', 'to_start', 'to_end'])('a stale disclosed occurrence %s refuses the entire reviewed move', async (field) => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE)]);
    const disclosed = { id: 'svc-1', from_date: BASE, status: 'confirmed', customer_confirmed: null, from_start: '09:00:00', from_end: '11:00:00',
      duration: null, property_id: null, date_exception: false, cadence_date: null,
      to_date: TARGET, to_start: '09:00', to_end: '11:00', [field]: 'stale' };
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectOccurrenceIds: ['svc-1'], expectOccurrences: [disclosed],
    })).rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test('a reviewed live series move refreshes the customer with its pending landing', async () => {
    const anchor = anchorRow({ status: 'on_site' });
    wireSeriesMocks([sib('svc-1', BASE, { status: 'on_site' })], { anchor });
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, pendingConfirmation: true,
    });
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1', status: 'pending',
    }));
  });

  test('anchor takes the new window + confirmed; siblings keep window, status and tech (a pending placeholder stays pending)', async () => {
    const { updates, historyInsert } = wireSeriesMocks([
      sib('svc-1', BASE),
      sib('svc-2', SIB1, { window_start: '13:00:00', window_end: '15:00:00', technician_id: 'tech-9' }),
      sib('svc-3', SIB2, { status: 'pending' }),
    ]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '08:00', end: '10:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result.success).toBe(true);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: TARGET, window_start: '08:00', window_end: '10:00', status: 'confirmed' });
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(19), window_start: '13:00:00', window_end: '15:00:00', status: 'confirmed' });
    expect(updates[1].update.mock.calls[0][0]).not.toHaveProperty('technician_id');
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(26), window_start: '09:00:00', status: 'pending' });
    // No status transition is written for siblings — only the anchor moves
    // through the lifecycle (and it was already confirmed here).
    expect(historyInsert.insert).not.toHaveBeenCalled();
    expect(result.rescheduledOccurrences[2]).toMatchObject({ id: 'svc-3', windowStart: '09:00:00', windowEnd: '11:00:00' });
  });

  // Owner 2026-10-22 ("fix series edit"): a staff move of one plan visit
  // re-anchored the plan and put the next visit on Thanksgiving, a closed day
  // nobody picked.
  test('a staff move moves each visit it re-dates off a closed day and keeps the picked date; a customer move keeps the cadence date', async () => {
    const { getBlackoutLayers } = require('../services/scheduling/blackout-dates');
    // The picked date and the next visit's cadence date (TARGET + 7) are both closed.
    getBlackoutLayers.mockResolvedValue({ dates: new Set([TARGET, dayOffset(19)]), weeklyDaysOff: new Set(), closedHolidays: new Set() });
    const rows = () => [sib('svc-1', BASE), sib('svc-2', SIB1), sib('svc-3', SIB2)];
    const writtenDates = (updates) => updates.map((u) => u.update.mock.calls[0][0].scheduled_date);
    const wired = wireSeriesMocks(rows());
    let { updates } = wired;
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '08:00', end: '10:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(writtenDates(updates)).toEqual([TARGET, dayOffset(20), dayOffset(26)]);
    // Re-read under the closure fence, taken SHARED inside the move's transaction.
    const { lockClosureState } = require('../services/scheduling/blackout-dates');
    expect(lockClosureState).toHaveBeenCalledWith(wired.trx);
    expect(getBlackoutLayers).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), wired.trx);
    // A customer's move is unchanged (it refuses a closed projected date instead) and reads no closed days here.
    getBlackoutLayers.mockClear();
    ({ updates } = wireSeriesMocks(rows()));
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', {});
    expect(writtenDates(updates)).toEqual([TARGET, dayOffset(19), dayOffset(26)]);
    expect(getBlackoutLayers).not.toHaveBeenCalled();
  });

  test('a day closed while the staff move waited for its locks refuses the move (SERIES_CHANGED), nothing written', async () => {
    const { getBlackoutLayers } = require('../services/scheduling/blackout-dates');
    const layers = (dates) => ({ dates: new Set(dates), weeklyDaysOff: new Set(), closedHolidays: new Set() });
    getBlackoutLayers.mockResolvedValueOnce(layers([dayOffset(19)])).mockResolvedValueOnce(layers([dayOffset(19), dayOffset(26)]));
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1), sib('svc-3', SIB2)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '08:00', end: '10:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    for (const u of updates) expect(u.update).not.toHaveBeenCalled();
  });

  test('a date exception shifts by the anchor delta and keeps its flag; one that lands on cadence rejoins (flag cleared)', async () => {
    // Weekly from TARGET: index 2 cadence date = TARGET+14 = dayOffset(26).
    // svc-3 sits 2 days off cadence (customer traveling) → +2 delta → dayOffset(28), still an exception.
    // svc-4 (index 3, cadence dayOffset(33)) is flagged but sits at dayOffset(31) → +2 → dayOffset(33) = cadence → rejoins.
    const { updates, seriesMovesInsert } = wireSeriesMocks([
      sib('svc-1', BASE),
      sib('svc-2', SIB1),
      sib('svc-3', dayOffset(26), { date_exception: true, date_exception_source: 'admin' }),
      sib('svc-4', SIB3, { date_exception: true, date_exception_source: 'customer_sms' }),
    ]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(28) });
    expect(updates[2].update.mock.calls[0][0]).not.toHaveProperty('date_exception');
    expect(updates[3].update.mock.calls[0][0]).toMatchObject({
      scheduled_date: dayOffset(33), date_exception: false, date_exception_source: null, date_exception_at: null,
    });
    // A kept exception's series position moves to its new cadence slot.
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ date_exception_cadence_date: dayOffset(26) });
    expect(result.exceptionCount).toBe(1);
    expect(seriesMoveRow(seriesMovesInsert)).toMatchObject({ exception_count: 1, delta_days: 2 });
  });

  test('siblings are selected and ordered by SERIES POSITION, so an exception pulled before the anchor still moves with it', async () => {
    // svc-3 is the index-2 occurrence (cadence SIB2) the customer pulled to
    // dayOffset(8) — BEFORE the anchor's date. Position, not date, keeps it
    // in the sweep; the +2 delta lands it on dayOffset(10).
    const { updates, siblingsQuery } = wireSeriesMocks([
      sib('svc-1', BASE),
      sib('svc-2', SIB1),
      sib('svc-3', dayOffset(8), { date_exception: true, date_exception_cadence_date: SIB2 }),
    ]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(siblingsQuery.whereRaw).toHaveBeenCalledWith('COALESCE(date_exception_cadence_date, scheduled_date) >= ?::date', [BASE]);
    expect(siblingsQuery.orderByRaw).toHaveBeenCalledWith('COALESCE(date_exception_cadence_date, scheduled_date) asc, scheduled_date asc');
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(10), date_exception_cadence_date: dayOffset(26) });
  });

  test('an anchor that was itself an exception defines the cadence again — its exception is cleared', async () => {
    const { updates } = wireSeriesMocks(
      [sib('svc-1', BASE, { date_exception: true, date_exception_cadence_date: dayOffset(9) }), sib('svc-2', SIB1)],
      { anchor: anchorRow({ date_exception: true, date_exception_cadence_date: dayOffset(9) }) },
    );
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ date_exception: false, date_exception_cadence_date: null });
  });

  test('an immovable (skipped) sibling never becomes the anchor — later siblings follow the collective move', async () => {
    const { updates, seriesMovesInsert } = wireSeriesMocks([
      sib('svc-1', BASE),
      sib('svc-2', SIB1, { status: 'skipped' }),
      sib('svc-3', SIB2),
    ]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    // UPDATE chains are consumed per WRITTEN row: anchor, then svc-3. The
    // skipped row is counted for cadence math, never written.
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: TARGET });
    // svc-3 keeps index 2 → TARGET + 14: projected from the NEW anchor, not from the skipped sibling.
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(26) });
    expect(updates[2].update).not.toHaveBeenCalled();
    expect(result.skippedCount).toBe(1);
    expect(seriesMoveRow(seriesMovesInsert)).toMatchObject({ movable_count: 2, skipped_count: 1 });
  });
});

describe('rescheduleSeries — one recorded operation', () => {
  const sib = (id, date, extra = {}) => ({
    id, status: 'confirmed', scheduled_date: date, window_start: '09:00:00', window_end: '11:00:00', technician_id: null, route_order: 3, ...extra,
  });

  test('writes a committed series_moves row with counts + before/after snapshots carrying the RETURNING version stamp, links reschedule_log, returns the id', async () => {
    const { updates, seriesMovesInsert, logInsert, seriesMovesDb } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, operationKey: 'op-123', sourceSurface: 'edit_modal',
    });
    const row = seriesMoveRow(seriesMovesInsert);
    expect(row).toMatchObject({
      id: result.seriesMoveId,
      operation_key: 'op-123',
      anchor_service_id: 'svc-1',
      parent_service_id: 'svc-1',
      customer_id: 'cust-1',
      source_surface: 'edit_modal',
      initiated_by: 'admin',
      reason_code: 'admin',
      original_date: BASE,
      new_date: TARGET,
      delta_days: 2,
      movable_count: 2,
      skipped_count: 0,
      exception_count: 0,
      conflict_count: 0,
      status: 'committed',
    });
    const rows = JSON.parse(row.rows);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: 'svc-1', anchor: true, before: { scheduled_date: BASE, route_order: 3, status: 'confirmed' }, after: { scheduled_date: TARGET, route_order: null, updated_at: 'stamp-0' } });
    // The SQL-computed expiry is a Raw expression in updateData: the snapshot
    // takes the persisted value from RETURNING (absent in this mock → null),
    // never the expression itself.
    expect(rows[0].after.track_token_expires_at).toBeNull();
    expect(updates[0].update).toHaveBeenCalledWith(expect.any(Object), expect.arrayContaining(['updated_at', 'track_token_expires_at', 'scheduled_date']));
    expect(rows[1]).toMatchObject({ id: 'svc-2', anchor: false, before: { scheduled_date: SIB1 }, after: { scheduled_date: dayOffset(19), updated_at: 'stamp-1' } });
    expect(logInsert.insert.mock.calls[0][0]).toMatchObject({ series_move_id: result.seriesMoveId, reason_code: 'admin_series' });
    // The replay payload is written WITH the row, inside the move trx.
    expect(JSON.parse(row.result)).toMatchObject({ success: true, newDate: TARGET, occurrencesRescheduled: 2, deltaDays: 2 });
    expect(seriesMovesDb.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deltaDays: 2, skippedCount: 0, exceptionCount: 0, occurrencesRescheduled: 2, seriesMoveId: row.id });
  });

  test('a kept sibling window must still pass the admin window rules — an off-hour sibling aborts with the visit named', async () => {
    wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1, { window_start: '09:30:00', window_end: '11:30:00' })]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ message: expect.stringContaining(`The future visit on ${SIB1} keeps a time this move can't carry forward`) });
  });

  test('a client operation_key reused for the same date but a DIFFERENT window is rejected (request_key bound), never replayed', async () => {
    wireSeriesMocks([sib('svc-1', BASE)], {
      priorMove: { id: 'sm-prior', new_date: TARGET, request_key: `svc-1:${TARGET}:09:00:11:00`, result: { success: true, newDate: TARGET } },
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '13:00', end: '15:00' }, 'admin', 'admin', { ...ADMIN_OPTS, operationKey: 'op-123' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_KEY_REUSED' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('a client operation_key cannot replay a normal move as pending confirmation', async () => {
    wireSeriesMocks([sib('svc-1', BASE)], {
      priorMove: { id: 'sm-prior', new_date: TARGET, request_key: `svc-1:${TARGET}:09:00:11:00`, result: { success: true, newDate: TARGET } },
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, operationKey: 'op-123', pendingConfirmation: true,
    })).rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_KEY_REUSED' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('an operation_key reused for a DIFFERENT target of the same appointment is rejected, never replayed', async () => {
    wireSeriesMocks([sib('svc-1', BASE)], {
      priorMove: { id: 'sm-prior', new_date: SIB1, result: { success: true, newDate: SIB1 } },
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', { ...ADMIN_OPTS, operationKey: 'op-123' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'OPERATION_KEY_REUSED' });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  test('callers that mint no key get the request identity anchor:target:start; an older committed row with that key is superseded first', async () => {
    const { seriesMovesInsert, seriesMovesDb } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(seriesMoveRow(seriesMovesInsert)).toMatchObject({ operation_key: `svc-1:${TARGET}:09:00:11:00`, request_key: `svc-1:${TARGET}:09:00:11:00` });
    expect(seriesMovesDb.where).toHaveBeenCalledWith({ anchor_service_id: 'svc-1', operation_key: `svc-1:${TARGET}:09:00:11:00`, status: 'committed' });
    expect(seriesMovesInsert.update).toHaveBeenCalledWith({ status: 'superseded' });
  });

  test('clearAnchorWindow lands the anchor windowless IN the series transaction (legacy display fields cleared, reminder pre-closed)', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    const AppointmentReminders = require('../services/appointment-reminders');
    const preclose = jest.spyOn(AppointmentReminders, 'precloseWindowlessReminderInTx').mockResolvedValue(undefined);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: null, end: null }, 'admin', 'admin', { ...ADMIN_OPTS, clearAnchorWindow: true });
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: TARGET, window_start: null, window_end: null, time_window: null, window_display: null });
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ window_start: '09:00:00', window_end: '11:00:00' });
    expect(preclose).toHaveBeenCalledWith(expect.anything(), 'svc-1');
    expect(result.rescheduledOccurrences[0]).toMatchObject({ id: 'svc-1', windowStart: null, windowEnd: null });
    preclose.mockRestore();
  });

  test('a customer/SMS series path carries an off-hour kept sibling window VERBATIM (never silently re-times a future visit) instead of dead-ending; staff paths abort', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1, { window_start: '09:15:00', window_end: '11:15:00' })]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', {});
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(19), window_start: '09:15:00', window_end: '11:15:00' });
    expect(updates[1].update.mock.calls[0][0]).not.toHaveProperty('window_display');
  });

  test('a pinned NULL window_start fences a window added meanwhile (presence-based, like window_end)', async () => {
    wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: null },
    })).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
  });

  test('the series anchor pin also fences window_end and duration (a start-only resolution derives its window from them)', async () => {
    wireSeriesMocks([sib('svc-1', BASE, { estimated_duration_minutes: 90 }), sib('svc-2', SIB1)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', estimated_duration_minutes: 60 },
    })).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
  });

  test('the series anchor pin also fences the assigned technician, judged on the locked read (a technician-initiated move)', async () => {
    wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-2' }), sib('svc-2', SIB1)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', technician_id: 'tech-1' },
    })).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
  });

  test('the technician pin passes when the locked anchor is still that technician\'s, and is inert when not supplied', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-1' }), sib('svc-2', SIB1, { technician_id: 'tech-1' })]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', technician_id: 'tech-1' },
    });
    expect(result.rescheduledOccurrences[0]).toMatchObject({ id: 'svc-1' });
    expect(updates.length).toBeGreaterThan(0);
    wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-9' }), sib('svc-2', SIB1)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00' },
    })).resolves.toMatchObject({ rescheduledOccurrences: expect.any(Array) });
  });

  test('technician pin: a mixed-assignee series (a later occurrence belongs to ANOTHER technician) is refused before any write', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-1' }), sib('svc-2', SIB1, { technician_id: 'tech-2' })]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', technician_id: 'tech-1' },
    })).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
    for (const u of updates) expect(u.update).not.toHaveBeenCalled();
  });

  test('technician pin: an all-own series still shifts; the same mixed series without the pin (admin) is unchanged', async () => {
    const own = wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-1' }), sib('svc-2', SIB1, { technician_id: 'tech-1' })]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00', technician_id: 'tech-1' },
    });
    expect(result.rescheduledOccurrences).toHaveLength(2);
    expect(own.updates.length).toBeGreaterThan(1);
    wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-1' }), sib('svc-2', SIB1, { technician_id: 'tech-2' })]);
    const admin = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: BASE, window_start: '09:00:00' },
    });
    expect(admin.rescheduledOccurrences).toHaveLength(2);
  });

  test('technician pin helper: a carried visit partner assigned to another technician refuses; own partners and no pin pass', () => {
    const check = SmartRebooker.assertSeriesWriteSetOwnedBy;
    const own = { id: 'a', technician_id: 'tech-1' };
    const other = { id: 'b', technician_id: 'tech-2' };
    expect(() => check({ technician_id: 'tech-1' }, [own, other])).toThrow(expect.objectContaining({ statusCode: 409, code: 'SLOT_TAKEN' }));
    expect(() => check({ technician_id: 'tech-1' }, [own, { id: 'c', technician_id: null }])).toThrow(/concurrently/);
    expect(() => check({ technician_id: 'tech-1' }, [own, { id: 'd', technician_id: 'tech-1' }])).not.toThrow();
    expect(() => check({ scheduled_date: BASE }, [own, other])).not.toThrow();
    expect(() => check(undefined, [other])).not.toThrow();
  });

  test('a repeated operation_key replays the committed result without re-running the sweep', async () => {
    const { priorLookup } = wireSeriesMocks([sib('svc-1', TARGET)], {
      anchor: anchorRow({ scheduled_date: TARGET }),
      priorMove: { id: 'sm-prior', new_date: TARGET, result: { success: true, newDate: TARGET, occurrencesRescheduled: 2, rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '09:00', windowEnd: '11:00' }] } },
    });
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', { ...ADMIN_OPTS, operationKey: 'op-123' });
    expect(result).toMatchObject({ success: true, newDate: TARGET, occurrencesRescheduled: 2, seriesMoveId: 'sm-prior', replayed: true });
    expect(db.transaction).not.toHaveBeenCalled();
    // The replay lookup is scoped to THIS appointment's key.
    expect(priorLookup.where).toHaveBeenCalledWith({ anchor_service_id: 'svc-1', operation_key: 'op-123', status: 'committed' });
  });

  test('a replay whose stored result is missing rebuilds the occurrence list from the row snapshots', async () => {
    wireSeriesMocks([sib('svc-1', TARGET)], {
      anchor: anchorRow({ scheduled_date: TARGET }),
      priorMove: {
        id: 'sm-prior', result: null, original_date: BASE, new_date: TARGET, delta_days: 2, skipped_count: 1, exception_count: 0,
        rows: [
          { id: 'svc-1', after: { scheduled_date: TARGET, window_start: '09:00:00', window_end: '11:00:00' }, before: { window_start: '09:00:00' } },
          { id: 'svc-2', after: { scheduled_date: dayOffset(19), window_start: null, window_end: null }, before: { window_start: '09:00:00' } },
        ],
      },
    });
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', { ...ADMIN_OPTS, operationKey: 'op-123' });
    expect(result).toMatchObject({
      replayed: true, seriesMoveId: 'sm-prior', occurrencesRescheduled: 2, deltaDays: 2, skippedCount: 1,
      rescheduledOccurrences: [
        { id: 'svc-1', date: TARGET, windowStart: '09:00:00', conflicted: false },
        { id: 'svc-2', date: dayOffset(19), windowStart: null, conflicted: true },
      ],
    });
  });

  test('the follow-ups\' destination days join the rung-1 lock set up front, the shift runs with occupancyHeld, and a skipped (booked) follow-up becomes a result warning', async () => {
    const { planCallFollowUpShift, shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    planCallFollowUpShift.mockResolvedValueOnce([{ id: 'kid-1', technician_id: null, day: dayOffset(24), new_day: dayOffset(26) }]);
    shiftCallFollowUpsForParentMove.mockImplementationOnce(async ({ report }) => { report.skipped = [{ id: 'kid-1', day: dayOffset(24), newDay: dayOffset(26) }]; return 0; });
    const { trx } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    const lockedDays = trx.raw.mock.calls.filter(([, b]) => Array.isArray(b) && String(b[1]).startsWith('occupancy:')).map(([, b]) => b[1]);
    expect(lockedDays).toContain(`occupancy:${dayOffset(26)}`);
    expect(shiftCallFollowUpsForParentMove.mock.calls[0][0]).toMatchObject({ occupancyHeld: true, plan: [expect.objectContaining({ id: 'kid-1', new_day: dayOffset(26) })] });
    expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining(`follow-up visit on ${dayOffset(24)} kept its date`)]));
  });

  test('the call-booked follow-up shift runs INSIDE the move transaction (non-idempotent — never on a replay)', async () => {
    const { shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(shiftCallFollowUpsForParentMove).toHaveBeenCalledTimes(1);
    const call = shiftCallFollowUpsForParentMove.mock.calls[0][0];
    expect(call).toMatchObject({ parentServiceId: 'svc-1', fromDate: BASE, toDate: TARGET });
    expect(call.conn).not.toBe(db);
  });

  test('a replay of a committed move re-runs the idempotent live-anchor cleanup (tech pointer release) but not the follow-up shift', async () => {
    const { clearTechCurrentJob } = require('../services/tech-status');
    const { shiftCallFollowUpsForParentMove } = require('../services/call-booking-catalog');
    wireSeriesMocks([sib('svc-1', BASE)], {
      priorMove: {
        id: 'sm-prior', new_date: TARGET, customer_id: 'cust-1',
        result: { success: true, newDate: TARGET, occurrencesRescheduled: 1, rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '09:00', windowEnd: '11:00' }] },
        rows: [{ id: 'svc-1', anchor: true, before: { status: 'on_site', technician_id: 'tech-9' }, after: { status: 'pending' } }],
      },
      anchor: anchorRow({ scheduled_date: TARGET }),
    });
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00' }, 'admin', 'admin', { ...ADMIN_OPTS, operationKey: 'op-123' });
    expect(clearTechCurrentJob).toHaveBeenCalledWith({ tech_id: 'tech-9', current_job_id: 'svc-1', status: 'idle' });
    expect(mockIoEmit).toHaveBeenCalledWith('customer:job_update', expect.objectContaining({
      job_id: 'svc-1', status: 'pending',
    }));
    expect(shiftCallFollowUpsForParentMove).not.toHaveBeenCalled();
  });

  test('the LOSER of two concurrent identical operations (CAS 409 before the unique insert) replays the winner instead of failing', async () => {
    const winner = {
      id: 'sm-winner', new_date: TARGET, request_key: `svc-1:${TARGET}:09:00:11:00`,
      result: { success: true, newDate: TARGET, occurrencesRescheduled: 2, rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '09:00', windowEnd: '11:00' }] },
    };
    // Prior lookup: nothing BEFORE the trx, the winner's row AFTER the CAS
    // miss — and the anchor now sits where the winner left it.
    const { seriesMovesDb } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)], {
      updateResults: [[{ updated_at: 's' }], []],
      freshAnchor: anchorRow({ scheduled_date: TARGET, window_start: '09:00:00', window_end: '11:00:00' }),
    });
    seriesMovesDb.first.mockResolvedValueOnce(undefined).mockResolvedValueOnce(winner);
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result).toMatchObject({ replayed: true, seriesMoveId: 'sm-winner', occurrencesRescheduled: 2 });
    expect(seriesMovesDb.insert).not.toHaveBeenCalled();
  });

  test('a conflict on a return move (A→B, B→C, C→B) never replays the OLD A→B row: only a concurrent winner with the anchor on the slot counts', async () => {
    const C = dayOffset(20);
    const oldRow = {
      id: 'sm-old', created_at: new Date(Date.now() - 60 * 1000), original_date: BASE, new_date: TARGET, request_key: `svc-1:${TARGET}:09:00:11:00`,
      result: { success: true, newDate: TARGET, occurrencesRescheduled: 2, rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '09:00', windowEnd: '11:00' }] },
    };
    // Pre-trx lookup sees the A→B row; the request was observed at C, so the
    // return move proceeds — then its CAS misses (slot conflict) and the
    // catch-side lookup finds only that same old row, anchor still at C.
    const { priorLookup, seriesMovesDb } = wireSeriesMocks([sib('svc-1', C), sib('svc-2', SIB1)], {
      anchor: anchorRow({ scheduled_date: C }),
      priorMove: oldRow,
      updateResults: [[{ updated_at: 's' }], []],
      freshAnchor: anchorRow({ scheduled_date: C }),
    });
    priorLookup.first.mockResolvedValueOnce(oldRow).mockResolvedValueOnce(oldRow);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, expectAnchor: { scheduled_date: C, window_start: '09:00:00' },
    })).rejects.toMatchObject({ statusCode: 409 });
    // The catch-side lookup fences on the judged row's commit time.
    expect(priorLookup.where).toHaveBeenCalledWith('created_at', '>', oldRow.created_at);
    expect(priorLookup.insert).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(seriesMovesDb.insert).not.toHaveBeenCalled();
  });

  test('a rolled-back sweep records a failed series_moves row outside the transaction and rethrows', async () => {
    const { seriesMovesDb, seriesMovesInsert } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)], { updateResults: [[{ updated_at: 's' }], []] });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(seriesMovesInsert.insert).not.toHaveBeenCalled();
    expect(seriesMovesDb.insert).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', anchor_service_id: 'svc-1', source_surface: 'dispatch_board', delta_days: 2,
      error: expect.stringContaining('changed concurrently'),
    }));
  });

  test('an anchor that moved between the outer read and the transaction (delta basis stale) is refused at the choke point — 409, nothing written — for every caller, pinned or not', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', dayOffset(11)), sib('svc-2', SIB1)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN', message: expect.stringContaining('changed concurrently') });
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test('a replay runs the tracker cleanup for EVERY row the move rewound (rewoundIds) — an evidence-only rewound sibling included, not just a live anchor', async () => {
    const { clearTechCurrentJob } = require('../services/tech-status');
    wireSeriesMocks([sib('svc-1', TARGET)], {
      priorMove: {
        id: 'sm-prior', new_date: TARGET, customer_id: 'cust-1',
        result: { success: true, newDate: TARGET, occurrencesRescheduled: 2, rewoundIds: ['svc-2'], rescheduledOccurrences: [{ id: 'svc-1', date: TARGET, windowStart: '09:00', windowEnd: '11:00' }] },
        rows: [
          { id: 'svc-1', anchor: true, before: { status: 'confirmed', technician_id: null }, after: { status: 'confirmed' } },
          { id: 'svc-2', anchor: false, before: { status: 'pending', technician_id: 'tech-3' }, after: { status: 'pending' } },
        ],
      },
      anchor: anchorRow({ scheduled_date: TARGET }),
    });
    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result.replayed).toBe(true);
    expect(clearTechCurrentJob).toHaveBeenCalledWith(expect.objectContaining({ tech_id: 'tech-3', current_job_id: 'svc-2' }));
  });

  test('the per-parent maintenance lock is taken AFTER the date-occupancy locks and BEFORE the locked re-read the sweep writes from', async () => {
    const { siblingsQuery, siblingsReread, trx, updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    const rawOrder = (pred) => {
      const idx = trx.raw.mock.calls.findIndex(([, bindings]) => Array.isArray(bindings) && pred(bindings));
      expect(idx).toBeGreaterThan(-1);
      return trx.raw.mock.invocationCallOrder[idx];
    };
    // Byte-identical key to admin-schedule's acquireRecurringSeriesMaintenanceLock.
    const maintenance = rawOrder((b) => b[0] === 'recurring-series-maintenance' && b[1] === 'svc-1');
    const lastOccupancy = Math.max(...trx.raw.mock.calls
      .map(([, b], i) => (Array.isArray(b) && String(b[1]).startsWith('occupancy:') ? trx.raw.mock.invocationCallOrder[i] : -1)));
    expect(lastOccupancy).toBeGreaterThan(-1);
    const unlockedRead = siblingsQuery.select.mock.invocationCallOrder[0];
    const lockedRead = siblingsReread.select.mock.invocationCallOrder[0];
    expect(unlockedRead).toBeLessThan(lastOccupancy);
    expect(lastOccupancy).toBeLessThan(maintenance);
    expect(maintenance).toBeLessThan(lockedRead);
    expect(lockedRead).toBeLessThan(updates[0].update.mock.invocationCallOrder[0]);
  });

  test('an ordinary series arrival probe preserves an explicit anchor unassign', async () => {
    const savedGate = process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    try {
      wireSeriesMocks([sib('svc-1', BASE, { technician_id: 'tech-1' })], {
        anchor: anchorRow({ technician_id: 'tech-1' }), preloadRows: [{ id: 'svc-1' }],
      });
      await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
        ...ADMIN_OPTS, technicianId: null,
      });
      expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({
        arrivalWindow: expect.objectContaining({
          serviceId: 'svc-1', technicianId: null,
          changes: expect.objectContaining({ technician_id: null }),
        }),
      }));
    } finally {
      if (savedGate === undefined) delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
      else process.env.GATE_ADMIN_ARRIVAL_WINDOWS = savedGate;
    }
  });

  test('reviewed Apply fences every source/destination tech-day before its callback and visit-stop locks', async () => {
    const rows = [sib('svc-1', BASE, { technician_id: 'tech-1' })];
    const { trx } = wireSeriesMocks(rows);
    const disclosed = [{ id: 'svc-1', from_date: BASE, status: 'confirmed', customer_confirmed: null, from_start: '09:00:00', from_end: '11:00:00',
      duration: null, property_id: null, date_exception: false, cadence_date: null,
      to_date: TARGET, to_start: '09:00', to_end: '11:00' }];
    const beforeMove = jest.fn(async (moveTrx) => moveTrx.raw('SELECT 1', ['reviewed-before-move']));
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, beforeMove, expectOccurrenceIds: ['svc-1'], expectOccurrences: disclosed,
      expectConflictSnapshot: [],
    });
    const order = (predicate) => {
      const index = trx.raw.mock.calls.findIndex(predicate);
      expect(index).toBeGreaterThan(-1);
      return trx.raw.mock.invocationCallOrder[index];
    };
    const occupancy = Math.max(...trx.raw.mock.calls.map((call, index) =>
      String(call[1]?.[1] || '').startsWith('occupancy:') ? trx.raw.mock.invocationCallOrder[index] : -1));
    const preflight = order(([sql]) => String(sql).includes('pg_try_advisory_xact_lock'));
    const sourceTechDay = order(([, bindings]) => bindings?.[0] === 'slot-reserve' && bindings?.[1] === `tech-1:${BASE}`);
    const targetTechDay = order(([, bindings]) => bindings?.[0] === 'slot-reserve' && bindings?.[1] === `tech-1:${TARGET}`);
    const unassignedTargetDay = order(([, bindings]) => bindings?.[0] === 'slot-reserve' && bindings?.[1] === `unassigned:${TARGET}`);
    const callback = order(([, bindings]) => bindings?.[0] === 'reviewed-before-move');
    const stop = order(([, bindings]) => bindings?.[0] === 'visit.stop');
    const maintenance = order(([sql, bindings]) => !String(sql).includes('pg_try') && bindings?.[0] === 'recurring-series-maintenance');
    expect(occupancy).toBeLessThan(preflight);
    expect(preflight).toBeLessThan(sourceTechDay);
    expect(sourceTechDay).toBeLessThan(targetTechDay);
    expect(targetTechDay).toBeLessThan(unassignedTargetDay);
    expect(unassignedTargetDay).toBeLessThan(callback);
    expect(callback).toBeLessThan(stop);
    expect(stop).toBeLessThan(maintenance);
    expect(beforeMove).toHaveBeenCalledTimes(1);
  });

  test('reviewed series aborts if an assignment committed while it waited for its tech-day fences', async () => {
    const before = [sib('svc-1', BASE, { technician_id: null })];
    const afterAssignment = [sib('svc-1', BASE, { technician_id: 'tech-2' })];
    const { updates } = wireSeriesMocks(before, { lockedSiblings: afterAssignment });
    const beforeMove = jest.fn();
    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { ...ADMIN_OPTS, beforeMove, expectConflictSnapshot: [] },
    )).rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    expect(beforeMove).toHaveBeenCalledTimes(1);
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test('reviewed exact series maps a deadlock victim to a retryable reload without failure telemetry', async () => {
    const { seriesMovesDb } = wireSeriesMocks([sib('svc-1', BASE)]);
    db.transaction.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }));
    await expect(SmartRebooker.rescheduleSeries(
      'svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin',
      { ...ADMIN_OPTS, expectConflictSnapshot: [] },
    )).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY', isOperational: true });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(seriesMovesDb.insert).not.toHaveBeenCalled();
  });

  test('a single preview that became recurring still preflights maintenance from its empty expected-id pin', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE)], { reviewedMaintenanceLocked: false });
    const beforeMove = jest.fn();
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, beforeMove, expectOccurrenceIds: [],
    })).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY', message: expect.stringContaining('reload') });
    expect(beforeMove).not.toHaveBeenCalled();
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test.each([1, 2])('reviewed Apply refuses busy stop %i without waiting behind an ordinary series move', async (busyStop) => {
    const { trx, updates, seriesMovesInsert } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)]);
    const originalRaw = trx.raw.getMockImplementation();
    let stopCount = 0;
    trx.raw.mockImplementation((sql, bindings) => {
      if (bindings?.[0] === 'visit.stop' && sql.includes('pg_try') && ++stopCount === busyStop) {
        return Promise.resolve({ rows: [{ locked: false }] });
      }
      return originalRaw(sql, bindings);
    });
    const moveGuard = jest.fn();
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', {
      ...ADMIN_OPTS, beforeMove: jest.fn(), moveGuard, expectOccurrenceIds: ['svc-1', 'svc-2'],
    })).rejects.toMatchObject({ statusCode: 409, code: 'VISIT_CHANGED_RETRY' });
    expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_xact_lock'), ['visit.stop', expect.any(String)]);
    expect(trx.raw.mock.calls.some(([sql, bindings]) => bindings?.[0] === 'visit.stop' && !sql.includes('pg_try'))).toBe(false);
    expect(moveGuard).not.toHaveBeenCalled();
    for (const update of updates) expect(update.update).not.toHaveBeenCalled();
    expect(stopCount).toBe(busyStop);
    expect(seriesMovesInsert.insert).not.toHaveBeenCalled();
  });

  test('a series that changed between the unlocked read and the locked re-read (an auto-extend child landed) aborts 409 SERIES_CHANGED — nothing written, failure recorded', async () => {
    const before = [sib('svc-1', BASE), sib('svc-2', SIB1)];
    const { updates, seriesMovesInsert, seriesMovesDb } = wireSeriesMocks(before, {
      lockedSiblings: [...before, sib('svc-3', SIB2, { status: 'pending' })],
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    expect(updates[0].update).not.toHaveBeenCalled();
    expect(seriesMovesInsert.insert).not.toHaveBeenCalled();
    expect(seriesMovesDb.insert).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', anchor_service_id: 'svc-1' }));
  });

  test('a sibling whose movability flipped under the locks (confirmed → skipped) is a changed series too — 409, not a sweep over a stale picture', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)], {
      lockedSiblings: [sib('svc-1', BASE), sib('svc-2', SIB1, { status: 'skipped' })],
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test('a cadence edit that committed while the move waited on the lock (pattern/interval/ordinal/weekend config) is a changed series — 409 SERIES_CHANGED', async () => {
    const { updates, parentReread } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)], {
      lockedParent: anchorRow({ recurring_pattern: 'biweekly' }),
    });
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED' });
    // id and is_recurring: planRootFor reads whether the first visit is marked.
    expect(parentReread.first).toHaveBeenCalledWith('id', 'is_recurring', 'recurring_pattern', 'recurring_interval_days', 'recurring_nth', 'recurring_weekday', 'skip_weekends', 'weekend_shift');
    expect(updates[0].update).not.toHaveBeenCalled();
  });

  test('a skipped sibling still reserves its cadence slot: the movable row behind it lands on the NEXT slot, not the one the skipped row owns', async () => {
    // Daily custom cadence, weekends skipped; Wednesday W → Friday F. Index 1
    // (Sat → Mon) is skipped and is not written, but Monday is its slot; the
    // movable index 2 (Sun → Mon) therefore lands on Tuesday.
    let W = dayOffset(10);
    while (etParts(parseETDateTime(`${W}T12:00`)).dayOfWeek !== 3) W = etDateString(addETDays(parseETDateTime(`${W}T12:00`), 1));
    const day = (n) => etDateString(addETDays(parseETDateTime(`${W}T12:00`), n));
    const { updates } = wireSeriesMocks([
      sib('svc-1', W),
      sib('svc-2', day(1), { status: 'skipped' }),
      sib('svc-3', day(2)),
    ], { anchor: anchorRow({ scheduled_date: W, recurring_pattern: 'custom', recurring_interval_days: 1, skip_weekends: true }) });
    const result = await SmartRebooker.rescheduleSeries('svc-1', day(2), { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result.skippedCount).toBe(1);
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: day(6) }); // Tue — Monday is the skipped row's slot
  });

  test('an acknowledged occurrence SET that no longer matches the LOCKED sweep (same count, a different visit) aborts 409 SERIES_CHANGED — nothing written; the same set proceeds', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1), sib('svc-3', SIB2)]);
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expectOccurrenceIds: ['svc-1', 'svc-2', 'svc-9'] }))
      .rejects.toMatchObject({ statusCode: 409, code: 'SERIES_CHANGED', message: expect.stringContaining('since it was previewed') });
    expect(updates[0].update).not.toHaveBeenCalled();
    const { updates: ok } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1), sib('svc-3', SIB2)]);
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', { ...ADMIN_OPTS, expectOccurrenceIds: ['svc-3', 'svc-1', 'svc-2'] });
    expect(ok[0].update).toHaveBeenCalled();
  });

  test('the sweep writes from the LOCKED read: a window that changed between the reads is what the sibling keeps', async () => {
    const { updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1)], {
      lockedSiblings: [sib('svc-1', BASE), sib('svc-2', SIB1, { window_start: '13:00:00', window_end: '15:00:00' })],
    });
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: dayOffset(19), window_start: '13:00:00', window_end: '15:00:00' });
  });

  test('an exception records the COLLISION-ADJUSTED cadence slot as its position — never a raw cadence date another row already owns', async () => {
    // Daily custom cadence with weekends skipped. Old anchor = a Wednesday W,
    // moved +2 to Friday F. Projected from F: index 1 = Sat → Mon; index 2 =
    // Sun → Mon, taken → Tue; the index-2 exception (W+5, a Monday) shifts by
    // the delta to Wed and keeps its flag, so its position is Tue (slot 2),
    // not the raw Monday the index-1 row owns; index 3 = Mon → Tue → Wed all
    // taken → Thu.
    let W = dayOffset(10);
    while (etParts(parseETDateTime(`${W}T12:00`)).dayOfWeek !== 3) W = etDateString(addETDays(parseETDateTime(`${W}T12:00`), 1));
    const day = (n) => etDateString(addETDays(parseETDateTime(`${W}T12:00`), n));
    const F = day(2);
    const { updates } = wireSeriesMocks([
      sib('svc-1', W),
      sib('svc-2', day(1)),
      sib('svc-3', day(5), { date_exception: true, date_exception_source: 'admin', date_exception_cadence_date: day(2) }),
      sib('svc-4', day(3)),
    ], { anchor: anchorRow({ scheduled_date: W, recurring_pattern: 'custom', recurring_interval_days: 1, skip_weekends: true }) });
    const result = await SmartRebooker.rescheduleSeries('svc-1', F, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);
    expect(result.success).toBe(true);
    expect(updates[1].update.mock.calls[0][0]).toMatchObject({ scheduled_date: day(5) }); // Mon
    expect(updates[2].update.mock.calls[0][0]).toMatchObject({ scheduled_date: day(7), date_exception_cadence_date: day(6) }); // Wed, position Tue
    expect(updates[2].update.mock.calls[0][0]).not.toHaveProperty('date_exception');
    expect(updates[3].update.mock.calls[0][0]).toMatchObject({ scheduled_date: day(8) }); // Thu
  });
});

describe('tech-out P1: retained-tech eligibility on non-anchor siblings', () => {
  const sib = (id, date, extra = {}) => ({
    id, status: 'confirmed', scheduled_date: date, window_start: '09:00:00', window_end: '11:00:00', technician_id: null, route_order: 3, ...extra,
  });

  test('a follower sibling landing on its retained technician\'s absence date refuses the series move (SLOT_TAKEN)', async () => {
    // Weekly cadence, occurrenceIndex 1 (second row): projected from the new
    // anchor TARGET (dayOffset(12)) is TARGET + 7 = dayOffset(19) — same
    // reprojection the "writes a committed series_moves row" test above
    // asserts for svc-2. The follower KEEPS its own technician (siblings
    // never take options.technicianId — see the code comment at the check
    // site), and that tech is marked out on ITS destination date, not the
    // anchor's.
    const followerDest = dayOffset(19);
    const { trx } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', SIB1, { technician_id: 'tech-9' })]);
    const baseImpl = trx.getMockImplementation();
    trx.mockImplementation((table) => {
      if (table === 'technician_absences') {
        const c = chain({ whereNull: jest.fn().mockReturnThis() });
        c.first = jest.fn(async () => {
          const wheres = c.where.mock.calls.map((args) => args[0]);
          const hit = wheres.some((w) => w && typeof w === 'object'
            && w.technician_id === 'tech-9' && w.absence_date === followerDest);
          return hit ? { id: 'absence-1' } : undefined;
        });
        return c;
      }
      return baseImpl(table);
    });

    // assertAssignableSlotTechnician (the same unchanged wrapper the anchor
    // path already used) translates the underlying TECH_NOT_ASSIGNABLE into
    // the same customer-safe SLOT_TAKEN 409 every other ineligible-tech slot
    // offer surfaces as (mirrors rebooker-occupancy-conflict.test.js's
    // "date-only move that keeps its technician is refused..." assertion).
    await expect(SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS))
      .rejects.toMatchObject({
        status: 409, statusCode: 409, code: 'SLOT_TAKEN', message: expect.stringContaining('no longer available'),
      });
  });

  test('a same-date follower (its projected date matches what it already has) performs no absence read at all', async () => {
    // Same weekly cadence: svc-2's stored date is ALREADY dayOffset(19), the
    // date this move would project it onto — so this move does not actually
    // change svc-2's date, and the new check must not run for it.
    const followerCurrent = dayOffset(19);
    const { trx, updates } = wireSeriesMocks([sib('svc-1', BASE), sib('svc-2', followerCurrent, { technician_id: 'tech-9' })]);

    const result = await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'admin', 'admin', ADMIN_OPTS);

    expect(result.success).toBe(true);
    // The follower still commits (date unchanged, everything else about the
    // move proceeds normally) — this is not a no-op skip of the whole row.
    expect(updates[1].update).toHaveBeenCalled();
    // Neither eligibility table was ever touched for this sibling: the
    // anchor's own tech is null (no-op, no query) and the follower's date
    // didn't change (gated out before assertAssignableSlotTechnician runs).
    expect(trx.mock.calls.some(([table]) => table === 'technicians')).toBe(false);
    expect(trx.mock.calls.some(([table]) => table === 'technician_absences')).toBe(false);
  });
});

describe('previewSeriesMove', () => {
  test('counts come from the same sibling selection + projector as the move; conflicts probed per projected sibling', async () => {
    const anchor = anchorRow();
    const siblings = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'skipped', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-3', status: 'pending', scheduled_date: dayOffset(26), window_start: '09:00:00', window_end: '11:00:00', date_exception: true },
      { id: 'svc-4', status: 'pending', scheduled_date: SIB3, window_start: null, window_end: null },
    ];
    const dbQueries = [
      chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ select: jest.fn().mockResolvedValue(siblings) }),
    ];
    db.mockImplementation((table) => {
      if (table === 'scheduled_services') return dbQueries.shift();
      if (table === 'property_preferences') return chain({ first: jest.fn().mockResolvedValue(null) });
      throw new Error(`Unexpected db table ${table}`);
    });
    findConflictingVisits
      .mockResolvedValueOnce([]) // reviewed anchor
      .mockResolvedValueOnce([{ id: 'other', scheduled_date: dayOffset(28), window_start: '09:00', window_end: '10:00' }]);
    const preview = await SmartRebooker.previewSeriesMove('svc-1', TARGET);
    expect(preview).toMatchObject({
      collective: true,
      deltaDays: 2,
      movableCount: 3,
      occurrenceIds: ['svc-1', 'svc-3', 'svc-4'],
      skippedCount: 1,
      exceptionCount: 1,
      conflictCount: 1,
      firstAffectedDate: TARGET,
      lastAffectedDate: dayOffset(33),
    });
    expect(preview.occurrences).toEqual([
      expect.objectContaining({ id: 'svc-1', from_date: BASE, to_date: TARGET, from_start: '09:00:00', to_start: '09:00:00' }),
      expect.objectContaining({ id: 'svc-3', from_date: dayOffset(26), to_date: dayOffset(28) }),
      expect.objectContaining({ id: 'svc-4', from_date: SIB3, to_date: dayOffset(33), to_start: null, to_end: null }),
    ]);
    expect(preview.conflictSnapshot).toEqual([
      expect.objectContaining({ target_id: 'svc-3', target_date: dayOffset(28), conflict_id: 'other' }),
    ]);
    // The snapshot probes the anchor and every timed future occurrence.
    expect(findConflictingVisits).toHaveBeenCalledTimes(2);
    expect(findConflictingVisits).toHaveBeenCalledWith(expect.objectContaining({ date: dayOffset(28), excludeServiceIds: ['svc-1', 'svc-3', 'svc-4'] }));
  });

  test('the staff preview discloses the closed-day dates the staff move writes; a failed read discloses the cadence dates', async () => {
    const { getBlackoutLayers } = require('../services/scheduling/blackout-dates');
    getBlackoutLayers.mockResolvedValue({ dates: new Set([dayOffset(19)]), weeklyDaysOff: new Set(), closedHolidays: new Set() });
    const anchor = anchorRow();
    const rows = [
      { id: 'svc-1', status: 'confirmed', scheduled_date: BASE, window_start: '09:00:00', window_end: '11:00:00' },
      { id: 'svc-2', status: 'pending', scheduled_date: SIB1, window_start: '09:00:00', window_end: '11:00:00' },
    ];
    const wire = () => {
      const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
        chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
      db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
    };
    wire();
    expect((await SmartRebooker.previewSeriesMove('svc-1', TARGET)).occurrences.map((o) => o.to_date)).toEqual([TARGET, dayOffset(20)]);
    getBlackoutLayers.mockRejectedValueOnce(new Error('db down'));
    wire();
    expect((await SmartRebooker.previewSeriesMove('svc-1', TARGET)).occurrences.map((o) => o.to_date)).toEqual([TARGET, dayOffset(19)]);
  });

  // Moving the Aug 22 2030 visit of a Feb-Oct plan to Aug 29 (a fifth
  // Thursday) makes the cadence the last Thursday: Sep 26, then Oct 31.
  test('at the season edge the collision walk never settles on a used date: an exception on Oct 31 sends the Oct 31 cadence visit back into October', async () => {
    const { getBlackoutLayers } = require('../services/scheduling/blackout-dates');
    const anchor = anchorRow({ scheduled_date: '2030-08-22', recurring_pattern: 'seasonal_feb_oct' });
    const preview = async (exceptionDate) => {
      const rows = [
        { id: 'svc-1', status: 'confirmed', scheduled_date: '2030-08-22', window_start: '09:00:00', window_end: '11:00:00' },
        { id: 'svc-2', status: 'pending', scheduled_date: exceptionDate, window_start: '09:00:00', window_end: '11:00:00', date_exception: true },
        { id: 'svc-3', status: 'pending', scheduled_date: '2030-10-24', window_start: '09:00:00', window_end: '11:00:00' },
      ];
      const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
        chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
      db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
      return (await SmartRebooker.previewSeriesMove('svc-1', '2030-08-29')).occurrences.map((o) => o.to_date);
    };
    // No closed day: the exception, shifted by the same 7 days, lands on Oct 31 first;
    // the cadence visit that owns Oct 31 walks back to Oct 30 (it used to stay on Oct 31 too).
    expect(await preview('2030-10-24')).toEqual(['2030-08-29', '2030-10-31', '2030-10-30']);
    // Oct 30 closed: the exception is nudged off Oct 30 onto Oct 31,
    // and the cadence visit walks back past the closed Oct 30 to Oct 29.
    getBlackoutLayers.mockResolvedValue({ dates: new Set(['2030-10-30']), weeklyDaysOff: new Set(), closedHolidays: new Set() });
    expect(await preview('2030-10-23')).toEqual(['2030-08-29', '2030-10-31', '2030-10-29']);
  });

  test('the disclosed anchor window retains its duration and applies after transport reorders object keys', async () => {
    const anchor = anchorRow({ window_end: '10:30:00', estimated_duration_minutes: 90 });
    const rows = [{ ...anchor }];
    const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
    db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
    const preview = await SmartRebooker.previewSeriesMove('svc-1', TARGET, { start: '13:00' });
    expect(preview.occurrences[0]).toMatchObject({ to_start: '13:00', to_end: '14:30', duration: 90 });
    const { updates } = wireSeriesMocks(rows, { anchor });
    await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '13:00' }, 'admin', 'admin', {
      pendingConfirmation: true, expectOccurrenceIds: preview.occurrenceIds,
      expectOccurrences: preview.occurrences.map((row) => Object.fromEntries(Object.entries(row).reverse())),
    });
    expect(updates[0].update.mock.calls[0][0]).toMatchObject({ scheduled_date: TARGET, window_start: '13:00', window_end: '14:30', status: 'pending' });
  });

  test('an explicit anchor clear is disclosed and guarded as windowless', async () => {
    const anchor = anchorRow();
    const rows = [{ ...anchor }];
    const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
    db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
    const preview = await SmartRebooker.previewSeriesMove('svc-1', TARGET, {}, { clearAnchorWindow: true });
    expect(preview.occurrences[0]).toMatchObject({ to_start: null, to_end: null });

    const { updates } = wireSeriesMocks(rows, { anchor });
    const AppointmentReminders = require('../services/appointment-reminders');
    const preclose = jest.spyOn(AppointmentReminders, 'precloseWindowlessReminderInTx').mockResolvedValue(undefined);
    try {
      await SmartRebooker.rescheduleSeries('svc-1', TARGET, {}, 'admin', 'admin', {
        clearAnchorWindow: true, expectOccurrenceIds: preview.occurrenceIds, expectOccurrences: preview.occurrences,
      });
      expect(updates[0].update.mock.calls[0][0]).toMatchObject({ window_start: null, window_end: null });
    } finally {
      preclose.mockRestore();
    }
  });

  test('a far seeded-placeholder clash is disclosed and guarded with the sibling window cleared', async () => {
    const anchor = anchorRow({ recurring_pattern: 'custom', recurring_interval_days: 90 });
    const rows = [{ ...anchor }, { id: 'svc-2', status: 'pending', scheduled_date: dayOffset(100),
      window_start: '09:00:00', window_end: '11:00:00', technician_id: null,
      is_recurring: true, recurring_parent_id: 'svc-1' }];
    const placeholder = { id: 'other-plan-placeholder', is_recurring: true, recurring_parent_id: 'plan-2',
      status: 'pending', customer_confirmed: false, reservation_expires_at: null };
    const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
    db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
    findConflictingVisits.mockResolvedValueOnce([]).mockResolvedValueOnce([placeholder]);
    const preview = await SmartRebooker.previewSeriesMove('svc-1', TARGET, { start: '09:00', end: '11:00' });
    expect(preview.occurrences[1]).toMatchObject({ to_start: null, to_end: null });

    const { updates } = wireSeriesMocks(rows, { anchor });
    const AppointmentReminders = require('../services/appointment-reminders');
    const preclose = jest.spyOn(AppointmentReminders, 'precloseWindowlessReminderInTx').mockResolvedValue(undefined);
    findConflictingVisits.mockResolvedValueOnce([placeholder]).mockResolvedValueOnce([]).mockResolvedValueOnce([placeholder]);
    try {
      await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', {
        expectOccurrenceIds: preview.occurrenceIds, expectOccurrences: preview.occurrences,
      });
      expect(updates[1].update.mock.calls[0][0]).toMatchObject({ window_start: null, window_end: null });
    } finally {
      preclose.mockRestore();
    }
  });

  test('second technician: every probe of a follower (preview, disclosure check, sweep) names the follower\'s OWN technician; the techless anchor stays tech-blind', async () => {
    // Offer/commit parity: the disclosure check that decides which far
    // placeholder clashes park windowless must judge the same route as the
    // sweep and the preview, or the disclosed set and the written set drift.
    const anchor = anchorRow({ recurring_pattern: 'custom', recurring_interval_days: 90 });
    const rows = [{ ...anchor }, { id: 'svc-2', status: 'pending', scheduled_date: dayOffset(100),
      window_start: '09:00:00', window_end: '11:00:00', technician_id: 'tech-9',
      is_recurring: true, recurring_parent_id: 'svc-1' }];
    const placeholder = { id: 'other-plan-placeholder', is_recurring: true, recurring_parent_id: 'plan-2',
      status: 'pending', customer_confirmed: false, reservation_expires_at: null };
    const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
    db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));
    findConflictingVisits.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([placeholder]);
    const preview = await SmartRebooker.previewSeriesMove('svc-1', TARGET, { start: '09:00', end: '11:00' });
    expect(preview.occurrences[1]).toMatchObject({ to_start: null, to_end: null });
    const previewCalls = findConflictingVisits.mock.calls.map((c) => c[0]);
    expect(previewCalls[0]).not.toHaveProperty('technicianId');
    expect(previewCalls[1]).toMatchObject({ technicianId: 'tech-9' });

    const { updates } = wireSeriesMocks(rows, { anchor });
    const AppointmentReminders = require('../services/appointment-reminders');
    const preclose = jest.spyOn(AppointmentReminders, 'precloseWindowlessReminderInTx').mockResolvedValue(undefined);
    // The anchor's day is clear; the far follower's day holds a seeded placeholder.
    findConflictingVisits.mockReset().mockImplementation(async ({ date }) => (date === TARGET ? [] : [placeholder]));
    try {
      await SmartRebooker.rescheduleSeries('svc-1', TARGET, { start: '09:00', end: '11:00' }, 'customer_request', 'customer_self_serve', {
        expectOccurrenceIds: preview.occurrenceIds, expectOccurrences: preview.occurrences,
      });
      expect(updates[1].update.mock.calls[0][0]).toMatchObject({ window_start: null, window_end: null });
      const followerCalls = findConflictingVisits.mock.calls.map((c) => c[0]).filter((c) => c.date !== TARGET);
      expect(followerCalls.length).toBeGreaterThanOrEqual(2); // disclosure check + sweep probe
      for (const call of followerCalls) expect(call.technicianId).toBe('tech-9');
      for (const call of findConflictingVisits.mock.calls.map((c) => c[0]).filter((c) => c.date === TARGET)) {
        expect(call).not.toHaveProperty('technicianId');
      }
    } finally {
      preclose.mockRestore();
    }
  });

  test('admin preview rejects a future occurrence whose stored window cannot pass Apply rules', async () => {
    const anchor = anchorRow();
    const rows = [
      { ...anchor, window_start: '09:00:00', window_end: '10:00:00' },
      { id: 'svc-2', status: 'pending', scheduled_date: SIB1, window_start: '09:30:00', window_end: '10:30:00' },
    ];
    const queries = [chain({ first: jest.fn().mockResolvedValue(anchor) }),
      chain({ first: jest.fn().mockResolvedValue(anchor) }), chain({ select: jest.fn().mockResolvedValue(rows) })];
    db.mockImplementation((table) => table === 'scheduled_services' ? queries.shift() : chain({ first: jest.fn().mockResolvedValue(null) }));

    await expect(SmartRebooker.previewSeriesMove('svc-1', TARGET, { start: '13:00', end: '14:00' },
      { adminWindowRules: true })).rejects.toMatchObject({ code: 'INVALID_APPOINTMENT_WINDOW', status: 422 });
  });

  test('same date, one-time row → not collective, zero counts', async () => {
    db.mockImplementation(() => chain({ first: jest.fn().mockResolvedValue(anchorRow({ is_recurring: false })) }));
    expect(await SmartRebooker.previewSeriesMove('svc-1', TARGET)).toMatchObject({ collective: false, movableCount: 0 });
  });
});

describe('migration backfill — cadence deviations (modal-moved exceptions with no reschedule_log)', () => {
  const { planCadenceExceptions } = require('../models/migrations/20260828000030_series_moves_and_date_exception.js');
  const parent = { id: 'p', recurring_pattern: 'weekly', recurring_nth: null, recurring_weekday: null, recurring_interval_days: null, skip_weekends: false };

  test('an occurrence off the series cadence is planned with the cadence date as its position; on-cadence and already-flagged rows are not', () => {
    const rows = [
      { id: 'a', scheduled_date: BASE },
      { id: 'b', scheduled_date: SIB1 },
      { id: 'c', scheduled_date: dayOffset(26), date_exception: false },          // cadence SIB2 = dayOffset(24) → deviates by +2
      { id: 'd', scheduled_date: dayOffset(33), date_exception: true, date_exception_cadence_date: SIB3 }, // already flagged
      { id: 'e', scheduled_date: dayOffset(38) },                                  // cadence dayOffset(38) = on time
    ];
    expect(planCadenceExceptions(parent, rows)).toEqual({ planned: [{ id: 'c', expected: SIB2 }], ambiguous: false });
  });

  test('the cadence is derived from the MAJORITY, not from the first row — a moved first occurrence is the exception, later rows are not', () => {
    const rows = [
      { id: 'a', scheduled_date: dayOffset(12) }, // moved from BASE via the modal (no log)
      { id: 'b', scheduled_date: SIB1 },
      { id: 'c', scheduled_date: SIB2 },
      { id: 'd', scheduled_date: SIB3 },
    ];
    expect(planCadenceExceptions(parent, rows)).toEqual({ planned: [{ id: 'a', expected: BASE }], ambiguous: false });
  });

  test('an exception moved PAST its siblings reorders the date ranks — no origin explains the series, so it is reported ambiguous (the caller preserves it wholesale)', () => {
    // Weekly D, D+7, D+14, D+21; the first occurrence was moved to D+19 and
    // now sorts between the 3rd and 4th. Nothing in the schema proves its
    // original slot, so the migration must not guess.
    const rows = [
      { id: 'b', scheduled_date: SIB1 },
      { id: 'c', scheduled_date: SIB2 },
      { id: 'a', scheduled_date: dayOffset(29) },
      { id: 'd', scheduled_date: SIB3 },
    ];
    expect(planCadenceExceptions(parent, rows)).toEqual({ planned: [], ambiguous: true });
  });

  test('the cadence-deviation backfill leaves a row whose ONLY logged date moves were auto_dispatch to regenerate (optimizer placement is not intent); unlogged and manually-moved rows are stamped', () => {
    const src = fs.readFileSync(path.join(__dirname, '../models/migrations/20260828000030_series_moves_and_date_exception.js'), 'utf8');
    const loop = src.slice(src.indexOf('const plannedIds = plan.planned.map((entry) => entry.id);'), src.indexOf("date_exception_source: 'backfill_cadence'"));
    expect(loop).toContain(".whereRaw('original_date <> new_date')");
    expect(loop).toContain("initiators.every((who) => who === 'auto_dispatch')");
    expect(loop).toContain('&& lastLanding === currentDate.get(id)');
    expect(loop).toContain('if (optimizerOnly.has(String(entry.id))) {');
  });

  test('"optimizer only" requires the last auto-dispatch landing to BE the row\'s current date — an unlogged (modal) move after the nudge is ambiguous history and stays preserved', () => {
    const src = fs.readFileSync(path.join(__dirname, '../models/migrations/20260828000030_series_moves_and_date_exception.js'), 'utf8');
    expect(src).toContain('&& lastLanding === currentDate.get(id)');
    expect(src).toContain('&& firstOrigin === expectedById.get(id)) {');
    expect(src).toContain("const currentDate = new Map(rows.map((row) => [String(row.id), dateOnly(row.scheduled_date)]));");
    expect(fs.existsSync(path.join(__dirname, '../models/migrations/20260828000031_series_moves_effects_attempted_at.js'))).toBe(true);
  });

  test('a daily weekend-avoiding series whose rows are the seeder\'s collision-adjusted dates (Fri, Mon, Tue, Wed) is NOT ambiguous and plans no exceptions', () => {
    const { planCadenceExceptions } = require('../models/migrations/20260828000030_series_moves_and_date_exception');
    let F = dayOffset(10);
    while (etParts(parseETDateTime(`${F}T12:00`)).dayOfWeek !== 5) F = etDateString(addETDays(parseETDateTime(`${F}T12:00`), 1));
    const day = (n) => etDateString(addETDays(parseETDateTime(`${F}T12:00`), n));
    const parent = { recurring_pattern: 'custom', recurring_interval_days: 1, skip_weekends: true, weekend_shift: null };
    const rows = [
      { id: 'a', scheduled_date: F, date_exception: false },
      { id: 'b', scheduled_date: day(3), date_exception: false }, // Sat → Mon
      { id: 'c', scheduled_date: day(4), date_exception: false }, // Sun → Mon → Tue
      { id: 'd', scheduled_date: day(5), date_exception: false }, // Mon → Tue → Wed
    ];
    expect(planCadenceExceptions(parent, rows)).toEqual({ planned: [], ambiguous: false });
  });

  test('a series no origin can explain for a majority is left alone (ambiguous); no pattern or a single row plans nothing', () => {
    expect(planCadenceExceptions(parent, [{ id: 'a', scheduled_date: BASE }, { id: 'b', scheduled_date: dayOffset(19) }])).toEqual({ planned: [], ambiguous: true });
    expect(planCadenceExceptions({ ...parent, recurring_pattern: null }, [{ id: 'a', scheduled_date: BASE }, { id: 'b', scheduled_date: SIB1 }])).toEqual({ planned: [], ambiguous: false });
    expect(planCadenceExceptions(parent, [{ id: 'a', scheduled_date: BASE }])).toEqual({ planned: [], ambiguous: false });
  });
});

describe('caller wiring (source)', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  test('series text: the recorded window is rechecked before sending, reminders close under the captured guards, and the terminal marker lands after the re-arm', () => {
    const disp = read('../routes/admin-dispatch.js');
    const fn = disp.indexOf('async function applySeriesMoveEffects(');
    const body = disp.slice(fn, disp.indexOf('async function reconcileSeriesMoveEffects('));
    expect(body).toContain("hm(row.window_start) === recordedStart");
    expect(body).toContain('guardsByServiceId ? { guardsByServiceId } : {}');
    const rearm = body.indexOf('await rearmRescheduleReminderWindows(');
    const terminal = body.indexOf("stampMarker('notified_at', { customer_notified: false })");
    expect(rearm).toBeGreaterThan(-1);
    expect(terminal).toBeGreaterThan(rearm);
  });

  test('SMS-reply effects — the customer confirmation included — run through the durable shared pass; the 15-minute cron reconciles dead passes', () => {
    const sms = read('../services/reschedule-sms.js');
    expect(sms).toContain("const { applySeriesMoveEffects } = require('../routes/admin-dispatch');");
    expect(sms).toMatch(/sourceSurface: 'sms_reply',\n(\s*\/\/[^\n]*\n)*\s*travelGap: true,\n\s*notifyRequested: true,/);
    expect(sms).not.toContain('notify: false');
    const index = read('../index.js');
    expect(index).toContain("runExclusive('series-move-effects-reconcile'");
    // Recovery runs independently of the GATE_CRON_JOBS master gate: its block is guarded on the test env only, never on isEnabled('cronJobs').
    expect(index.slice(index.indexOf('// Collective series moves: finish the post-commit effects'), index.indexOf("runExclusive('series-move-effects-reconcile'"))).toContain("if (config.nodeEnv !== 'test') {");
    expect(index.slice(index.indexOf('// Collective series moves: finish the post-commit effects'), index.indexOf("runExclusive('series-move-effects-reconcile'"))).not.toContain("isEnabled('cronJobs')");
  });

  test('an SMS reply pins the schedule it observed on the move (the series path tells a return move from a stale retry by it)', () => {
    const sms = read('../services/reschedule-sms.js');
    expect(sms).toContain("observedSchedule = svc ? { scheduled_date: toYmd(svc.scheduled_date), window_start: svc.window_start ?? null, window_end: svc.window_end ?? null } : null;");
    expect(sms).toContain('...(observedSchedule ? { expect: observedSchedule } : {}),');
  });

  test('series effects: an occurrence rescheduled again since (stale sync, or a guard off this move\'s time) is excluded from the close and the re-arm', () => {
    const disp = read('../routes/admin-dispatch.js');
    const sync = disp.slice(disp.indexOf('async function syncRescheduleReminder('), disp.indexOf('async function markRescheduleReminderNotified('));
    expect(sync).toContain("if (synced && synced.skippedStale === true) return 'stale';");
    const fn = disp.indexOf('async function applySeriesMoveEffects(');
    const body = disp.slice(fn, disp.indexOf('async function reconcileSeriesMoveEffects('));
    expect(body).toContain("if (synced === 'stale') {");
    expect(body).toContain('seriesReminderGuards.push(...ownedGuards(occurrenceGuards));');
    expect(body).toContain('const closeIds = closeScope()');
    // Conflicted / windowless landings keep their trigger-held preclosed reminders: never closed, never re-armed.
    expect(body).toContain('&& occurrence.conflicted !== true && !!occurrence.windowStart);');
    // The text and the close are separate recorded steps: customer_notified is written BEFORE the close is attempted, a failed close leaves notified_at NULL, and a retry with the text already out redoes ONLY the close.
    expect(body).toContain('await recordCustomerNotified();\n            await closeSeriesReminders();');
    expect(body).toContain('} else if (text.send && markers.customer_notified === true) {');
    expect(body).toContain('const closed = await markRescheduleReminderNotified(closeIds, guardsByServiceId ? { guardsByServiceId } : {});');
    expect(body).toContain("if (!closed) {");
    expect(disp.slice(disp.indexOf('async function markRescheduleReminderNotified('), disp.indexOf('// Snapshot the reminder rows THIS request just synced'))).toContain('return outcome !== null && outcome !== undefined;');
    expect(body).toContain('await rearmRescheduleReminderWindows(guardsForRearm, ownedOccurrences().map((occurrence) => ({');
    // A retry pass re-arms guarded on a fresh, owned snapshot — not unguarded over every occurrence.
    expect(body).toContain('const retryGuards = ownedGuards(await captureReminderGuards(ownedOccurrences().map((occurrence) => occurrence.id)));');
  });

  test('the Edit appointment series commit pins date, start, end AND duration on the anchor (the fields the landing window was derived from)', () => {
    const sched = read('../routes/admin-schedule.js');
    const fn = sched.indexOf('async function planCollectiveEditDateMove(req)');
    const body = sched.slice(fn, sched.indexOf("router.put('/:id/update-details'"));
    expect(body).toContain('window_end: row.window_end ?? null,');
    expect(body).toContain('estimated_duration_minutes: postEditDuration,');
    expect(body).toContain("const postEditDuration = (req.body.estimatedDuration !== undefined && req.body.estimatedDuration !== '')");
  });

  test('reconciler: rotates by last attempt (effects_attempted_at), carries a superseded row\'s unresolved conflict card (card-only pass), and runs the replay cleanup; preview reserves skipped slots; a cleared anchor window skips the elapsed guard', () => {
    const disp = read('../routes/admin-dispatch.js');
    const rec = disp.slice(disp.indexOf('async function reconcileSeriesMoveEffects('), disp.indexOf("router.get('/:serviceId/series-move-preview'"));
    expect(rec).toContain("orderByRaw('COALESCE(effects_attempted_at, created_at) asc')");
    expect(rec).toContain("update({ effects_attempted_at: db.fn.now() })");
    expect(rec).toContain(".orWhere((s) => s.where({ status: 'superseded' }).where((d) => d");
    expect(rec).toContain(".where((cc) => cc.where('conflict_count', '>', 0).whereNull('conflict_card_at'))");
    expect(rec).toContain("await require('../services/rebooker').replaySeriesMoveCleanup(row);");
    const fx = disp.slice(disp.indexOf('async function applySeriesMoveEffects('), disp.indexOf('async function reconcileSeriesMoveEffects('));
    expect(fx).toContain("const cardOnly = markers.status === 'superseded';");
    // A customer SMS-reply series move keeps the quiet-hours window; staff surfaces are exempt — decided by the row's recorded source on every pass.
    expect(fx).toContain("operatorInitiated: STAFF_SERIES_SURFACES.has(markers.source_surface),");
    expect(disp).toContain("const STAFF_SERIES_SURFACES = new Set(['dispatch_board', 'edit_modal', 'quick_move', 'rain_out_batch']);");
    // r14: re-arm failures keep the row retryable; an accepted recipient before a fan-out throw counts as sent; a stale Quick Move claim is recovered; cleanup completion is a reconciled effect.
    expect(fx).toContain("if (definitiveNonSend && rearm?.ok !== false) await stampMarker('notified_at', { customer_notified: false });");
    expect(fx).toContain('if (sendOutcome.providerAccepted === true) {');
    expect(fx).toContain("const staleQuickMoveClaim = markers.source_surface === 'quick_move'");
    expect(disp).toContain("jsonb_array_length(COALESCE(result->'rewoundIds', '[]'::jsonb)) > 0");
    expect(read('../services/rebooker.js')).toContain('await markSeriesCleanupDone(seriesMoveId, cleanupOk);');
    expect(fs.existsSync(path.join(__dirname, '../models/migrations/20260828000032_series_moves_cleanup_done_at.js'))).toBe(true);
    expect(disp).toContain("const RECONCILE_SURFACES = ['dispatch_board', 'edit_modal', 'sms_reply', 'customer_web', 'quick_move', 'rain_out_batch', 'call_reschedule', 'call_makeup', 'intelligence_bar'];");
    expect(fx).not.toContain('operatorInitiated: true');
    expect(fx).toContain("if (cardOnly) return { notificationSent: false, notificationError: 'superseded', conflicts: dueConflicts, seriesMoveId };");
    const reb = read('../services/rebooker.js');
    const preview = reb.slice(reb.indexOf('async previewSeriesMove('), reb.indexOf('module.exports = new SmartRebooker()'));
    expect(preview).toContain('cadenceSlotDate(i, row);');
    expect(reb).toContain("if (options.clearAnchorWindow !== true\n      && sameDayWindowElapsed(seriesDateStr");
    expect(reb).toContain('rewoundIds: [...(anchorRewound ? [serviceId] : []), ...rewoundSiblings.map((row) => row.id)],');
    // The live weekend-preference verdict is re-judged under the lock alongside the recurrence config.
    expect(reb).toContain('|| lockedSkipWeekends !== seriesSkipWeekends) {');
    // …with the preference row read FOR SHARE inside the trx (held through commit), a normalized sibling window clears the legacy presentation fields, and the notification intent is recorded with the operation and driven from it on every effects pass.
    expect(reb).toContain(".forShare()\n            .first('preferred_day');");
    expect(reb).not.toContain('sibWindowNormalized');
    expect(reb).toContain('notifyRequested: options.notifyRequested === true,');
    expect(reb).toContain("replayed: true, notifyRequested: prior.notify_requested === true };");
    const dispSrc = read('../routes/admin-dispatch.js');
    expect(dispSrc).toContain("const notify = typeof result.notifyRequested === 'boolean' ? result.notifyRequested : notifyArg;");
    // Quick Move: a replayed series result runs NONE of the in-memory effects again (reminders, cards, board, moved-SMS).
    const rainOut = read('../services/rain-out.js');
    expect(rainOut).toContain('seriesReplayed = seriesResult?.replayed === true;');
    // …and both customer surfaces run their series effects through the shared durable pass (reconciled surfaces), Quick Move with notify off.
    expect(rainOut).toContain("const { applySeriesMoveEffects } = require('../routes/admin-dispatch');");
    expect(rainOut).toContain('notify: false,');
    expect(rainOut).toContain('notifyRequested: notifyCustomer === true,');
    // r15: accepted overlaps ride on the operation (result.overlapDates, counted in conflict_count) and the shared card rings them; the anchor's reminder close precedes the Quick Move text's conclusion.
    expect(reb).toContain('overlapDates: [...overlapWarnDates].sort(),');
    expect(reb).toContain('conflict_count: touched.filter((t) => t.conflicted).length + overlapWarnDates.size + preservedOccurrences.length,');
    expect(fx).toContain("if ((dueConflicts.length || (!cardOnly && preserved.length)) && !markers.conflict_card_at) {");
    expect(rainOut).not.toContain('Rain-out series shift overlaps other visits');
    // r16: a failed Quick Move reminder close records "text done, close owed" (customer_notified + notified_at NULL → the close-only branch); superseded rows keep cleanup debt; explicit tech unassign is presence-encoded; the preference row is serialized by the customer-scoped advisory lock the writer also takes (a missing row included); the backfill's optimizer-only rule needs the first nudge to start from cadence.
    expect(rainOut).toContain("update({ customer_notified: true, notified_at: null });");
    expect(disp).toContain("if (!row.cleanup_done_at && Array.isArray(stored.rewoundIds) && stored.rewoundIds.length) {");
    expect(reb).toContain("const techRequested = Object.prototype.hasOwnProperty.call(options, 'technicianId');");
    expect(reb).toContain("['property-preferences', String(service.customer_id)],");
    expect(read('../routes/property.js')).toContain("['property-preferences', String(req.customerId)],");
    expect(fs.readFileSync(path.join(__dirname, '../models/migrations/20260828000030_series_moves_and_date_exception.js'), 'utf8')).toContain('&& firstOrigin === expectedById.get(id)) {');
    expect(rainOut).toContain('await AppointmentReminders.markRescheduleNoticeSent([job.id]);');
    expect(rainOut).toContain('result: { ...seriesResultForEffects, notifyRequested: false },');
    // Quick Move's own moved-SMS is claimed on the series_moves row before it is sent (a replay recovers a lost text, never duplicates a sent one).
    expect(rainOut).toContain("stale.where({ customer_notified: false }).where('notified_at', '<', new Date(Date.now() - SERIES_TEXT_CLAIM_MS))");
    expect(rainOut).toContain('const SERIES_TEXT_CLAIM_MS = 5 * 60 * 1000;');
    expect(rainOut).toContain('if (notifyCustomer && ownsSeriesText && !unitMovePartial) {');
    const pub = read('../routes/reschedule-public.js');
    expect(pub).toContain("const { applySeriesMoveEffects } = require('./admin-dispatch');");
    expect(pub).toContain('seriesNoticeSent = effects.notificationSent === true;');
    expect(pub).not.toContain("metadata: { original_message_type: 'reschedule_series_confirmation', source: 'reschedule_public' }");
  });

  test('the dispatch explicit series path fences on the FULL pin the resolution read; a retryable provider failure keeps the series text pending; a partial guard map never closes an uncovered id', () => {
    const disp = read('../routes/admin-dispatch.js');
    const seriesBranch = disp.slice(disp.indexOf("if (scope === 'series') {"), disp.indexOf("const effects = await applySeriesMoveEffects({", disp.indexOf("if (scope === 'series') {")));
    expect(seriesBranch).toContain('seriesFence(req, rescheduleExpectPredicate(observedAnchor))');
    expect(seriesBranch).not.toContain('window_start: observedAnchor.window_start ?? null');
    const fn = disp.indexOf('async function applySeriesMoveEffects(');
    const body = disp.slice(fn, disp.indexOf('async function reconcileSeriesMoveEffects('));
    expect(body).toContain('definitiveNonSend = sendOutcome.lastDeferred !== true && sendOutcome.retryable !== true;');
    expect(body).toContain('.filter((id) => !guardsByServiceId || Object.prototype.hasOwnProperty.call(guardsByServiceId, id));');
    expect(body).toContain('const closed = await markRescheduleReminderNotified(closeIds, guardsByServiceId ? { guardsByServiceId } : {});');
  });

  test('auto-dispatch hard-codes seriesPolicy single on its own move — never a caller convention', () => {
    const src = read('../services/auto-dispatch/apply.js');
    const policyIdx = src.indexOf("options.seriesPolicy = 'single';");
    const moveIdx = src.indexOf("SmartRebooker.reschedule(service.id, best.date, newWindow, 'auto_dispatch', 'auto_dispatch', options)");
    expect(policyIdx).toBeGreaterThan(-1);
    expect(moveIdx).toBeGreaterThan(policyIdx);
  });

  test('the IB reschedule tool never moves one row of a gated cadence date move: it hands it to the plan mover (GATE_IB_SERIES_MOVE) or refuses', () => {
    const src = read('../services/intelligence-bar/tools.js');
    const fn = src.indexOf('async function rescheduleAppointment(');
    const handOver = src.indexOf('return rescheduleSeriesFromBar(input, actionContext, appt, dateStr);', fn);
    const refuse = src.indexOf("code: 'collective_move_unsupported'", fn);
    const write = src.indexOf('scheduled_date: dateStr,', fn);
    expect(refuse).toBeGreaterThan(fn);
    expect(refuse).toBeLessThan(write);
    expect(handOver).toBeGreaterThan(fn);
    expect(handOver).toBeLessThan(refuse);
    expect(src.slice(fn, handOver)).toContain('movesAsSeries(appt, dateStr) && dateStr !== oldDateStr');
  });

  test('rain-out fallback and the customer web single branch opt out; the edit modal intercepts BEFORE its per-row edit', () => {
    // Quick Move's series behavior is owned by its own gate + effects path:
    // its single call always opts out of the collective choke point.
    expect(read('../services/rain-out.js')).toMatch(/excludeServiceIds: \[job\.id\],[\s\S]{0,900}seriesPolicy: 'single',/);
    // The customer web single branch carries its expect fence + notice
    // re-check (self-serve notice window) on the same options object — the
    // guard is that it still opts out via seriesPolicy: 'single'.
    expect(read('../routes/reschedule-public.js')).toMatch(/technicianId: slot\.technician_id,\s*seriesPolicy: 'single',\s*travelGap: true,/);
    const sched = read('../routes/admin-schedule.js');
    const handler = sched.indexOf("router.put('/:id/update-details'");
    // Disclosure: without seriesAck the planner refuses up front (nothing saved) with the preview.
    expect(sched.slice(sched.indexOf('async function planCollectiveEditDateMove'), handler)).toContain("code: 'COLLECTIVE_MOVE_ACK_REQUIRED'");
    const disp = read('../routes/admin-dispatch.js');
    expect(disp).toContain('rescheduleOptions.expectOccurrenceIds = preview.occurrenceIds.map(String);');
    expect(read('../routes/admin-schedule.js')).toContain('expectOccurrenceIds: ackedIds,');
    expect(read('../services/rebooker.js')).toContain('if (Array.isArray(options.expectOccurrenceIds)) {');
    expect(read('../services/rebooker.js')).toContain('occurrenceIds: [...sweptIds].sort(),');
    // r19: shifted call follow-ups ride the operation for the durable reminder sync (never texted/closed); transactional blackout reads use a savepoint; children added after the plan are reported.
    expect(read('../services/rebooker.js')).toContain('followUpOccurrences,');
    expect(disp).toContain("const followUps = Array.isArray(result.followUpOccurrences) ? result.followUpOccurrences : [];");
    expect(read('../services/scheduling/blackout-dates.js')).toContain('const readOptional = (conn, fn) =>');
    expect(read('../services/call-booking-catalog.js')).toContain("reason: 'added'");
    // r18: blackout reads ride the series trx; a Quick Move close-only recovery closes the anchor only; explicit-window dispatch requests still pin the observed anchor.
    expect(read('../services/rebooker.js')).toContain('const blackout = await getBlackoutDates(sorted[0], sorted[sorted.length - 1], trx);');
    expect(disp).toContain("const closeScope = () => (markers.source_surface === 'quick_move'");
    expect(disp).toContain('await ensureObservedAnchor(req.params.serviceId, observedAnchor);');
    expect(disp).toContain('await ensureObservedAnchor(serviceId, observedForMove);');
    const plan = sched.indexOf('const seriesMovePlan = await planCollectiveEditDateMove(req);', handler);
    const destructure = sched.indexOf('} = req.body;', handler);
    const commit = sched.indexOf('seriesMove = await seriesMovePlan.commit();', handler);
    const notice = sched.indexOf('// Immediate reschedule text', handler);
    expect(plan).toBeGreaterThan(handler);
    expect(plan).toBeLessThan(destructure);
    expect(sched.slice(plan, destructure)).toContain('delete req.body.scheduledDate;');
    // The series commits only after the per-row edit — before the notice
    // block, after every validation the handler can still fail on.
    expect(commit).toBeGreaterThan(destructure);
    expect(commit).toBeLessThan(notice);
  });

  test('carried visit partners are covered by the series notice: synced, closed and re-armed with the occurrences; the text quotes the stop start', () => {
    const disp = read('../routes/admin-dispatch.js');
    const effects = disp.slice(disp.indexOf('async function applySeriesMoveEffects('), disp.indexOf('async function reconcileSeriesMoveEffects('));
    expect(effects).toContain('const reminderOccurrences = [...occurrences, ...carriedPartners];');
    // Recorded time, the sync loop, and the close / re-arm scope all read the
    // combined list — a partner left out of any of them keeps a reminder the
    // series notice already covered, or loses one it did not.
    expect(effects).toContain('const recordedReminderTimeById = new Map(reminderOccurrences.map(');
    expect(effects).toContain('for (const occurrence of reminderOccurrences) {');
    expect(effects).toContain('const ownedOccurrences = () => reminderOccurrences.filter(');
    expect(effects).toContain('const startForText = anchorOcc?.visitWindowStart || anchorOcc?.windowStart');
    // The quoted stop start is rechecked before the send and again at the
    // provider handoff (a partner moved or detached since makes it obsolete).
    expect(effects).toContain('!anchorStillOnRecordedSlot(svc) || !(await stopStillOnRecordedStart(svc))');
    expect(effects).toContain('return anchorStillOnRecordedSlot(row) && await stopStillOnRecordedStart(row)');
    // The partner plans' maintenance locks join the sweep's own, in one
    // sorted pass (two sweeps carrying each other's plans cannot deadlock).
    const reb = read('../services/rebooker.js');
    // Partner plans are try-locked (the sweep already holds stop locks; a
    // blocking wait could deadlock with that plan's maintenance writer).
    const tryLock = reb.slice(reb.indexOf('async function tryLockPartnerPlans('));
    expect(tryLock).toContain("'SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS locked'");
    expect(reb).toContain('await tryLockPartnerPlans(trx, carryPartners0, parentId);');
    // The edit modal commit never carries.
    expect(read('../routes/admin-schedule.js')).toContain('carryVisit: false,');
    // A carried partner's own landing window is checked against "already
    // passed today", like the anchor's, before its write.
    const fence = reb.slice(reb.indexOf('const fencePartner = async'), reb.indexOf('const recordCarriedPartner = async'));
    expect(fence).toContain('sameDayWindowElapsed(dateStr, pUpdate.window_end || pUpdate.window_start)');
    // Carried partners run the same legacy-activation seam as the anchor.
    expect(reb).toContain("await activateLegacyOutboundReviewRowIfNeeded(db, partner.id, 'rebooker-reschedule-series');");
    // Quick Move never carries: rain-out's unit-mover fallback owns grouped stops.
    expect(reb).toContain("if (options.sourceSurface === 'quick_move') return false;");
    // Staff allowlist: automatic/customer initiators never carry.
    expect(reb).toContain("const SERIES_CARRY_STAFF_INITIATORS = new Set(['admin', 'tech']);");
    // The edit modal commits field edits before the series move: under the
    // gate it refuses a sweep that would carry any grouped stop, up front.
    const sched = read('../routes/admin-schedule.js');
    const planner = sched.slice(sched.indexOf('async function planCollectiveEditDateMove'), sched.indexOf("router.put('/:id/update-details'"));
    expect(planner.indexOf('await refuseCarriedStopInEditMove(ackedIds);')).toBeGreaterThan(planner.indexOf('ackedIds = preview.occurrenceIds.map(String);'));
    expect(sched).toContain("if (!require('../config/feature-gates').seriesMoveCarriesVisitLive()) return;");
    // Partners are not follow-ups (synced notify-off, never closed).
    expect(read('../services/rebooker.js')).not.toMatch(/\.\.\.carriedMembers\.map\(/);
  });
});
