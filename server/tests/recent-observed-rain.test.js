const {
  SETTINGS_KEY,
  OBSERVED_LAWN_RAIN_INCHES,
  refreshRecentObservedRain,
  loadRecentObservedRain,
  observedRainInchesBefore,
  isObservedRainWetBefore,
  filterObservedWetSlots,
  _clearCache,
} = require('../services/scheduling/recent-observed-rain');

const SARASOTA = { lat: 27.3364, lng: -82.5307 }; // nearest: SRQ
const VENICE = { lat: 27.0998, lng: -82.4543 };   // nearest: VNC
const PUNTA_GORDA = { lat: 26.9298, lng: -82.0454 }; // nearest: PGD

describe('recent-observed-rain (24h lawn post-rain guard)', () => {
  beforeEach(() => { _clearCache(); });

  test('uses single nearest ASOS station and 0.10" cumulative threshold (no distant-station bleed, no thunder trigger)', () => {
    const now = new Date('2026-12-14T23:00:00Z'); // 18:00 EST Dec 14
    const snapshot = {
      updatedAt: now.toISOString(),
      days: {
        '2026-12-14': {
          SRQ: { 14: 0.03, 15: 0.07 }, // 0.10" exact (checks float rounding)
          VNC: { 14: 0.09 },           // just under 0.10"
          PGD: { 14: 1.85 },           // heavy storm far south
        },
      },
    };
    const nextMorning = { date: '2026-12-15', start_time: '09:00' }; // 18h after 15:00 Dec 14
    expect(observedRainInchesBefore(snapshot, SARASOTA, nextMorning, { beforeHours: 24, now })).toEqual({
      station: 'SRQ', inches: 0.10, wet: true,
    });
    expect(observedRainInchesBefore(snapshot, VENICE, nextMorning, { beforeHours: 24, now })).toEqual({
      station: 'VNC', inches: 0.09, wet: false,
    });
    // Heavy rain at PGD never marks Sarasota/Venice wet.
    expect(isObservedRainWetBefore(snapshot, VENICE, nextMorning, { beforeHours: 24, now })).toBe(false);
    expect(observedRainInchesBefore(snapshot, PUNTA_GORDA, nextMorning, { beforeHours: 24, now })).toEqual({
      station: 'PGD', inches: 1.85, wet: true,
    });
    // Missing, blank, or out-of-area coordinates never select a station (Number(null) === 0 guard).
    expect(observedRainInchesBefore(snapshot, { lat: null, lng: null }, nextMorning, { beforeHours: 24, now })).toEqual({
      station: null, inches: 0, wet: false,
    });
    expect(observedRainInchesBefore(snapshot, { lat: '', lng: '' }, nextMorning, { beforeHours: 24, now })).toEqual({
      station: null, inches: 0, wet: false,
    });
    expect(observedRainInchesBefore(snapshot, { lat: 47.6, lng: -122.3 }, nextMorning, { beforeHours: 24, now })).toEqual({
      station: null, inches: 0, wet: false,
    });
    expect(OBSERVED_LAWN_RAIN_INCHES).toBe(0.10);
  });

  test('respects exact rolling 24h boundary (23h wet, 25h clear) and handles DST fall-back without double counting', () => {
    const now = new Date('2026-12-14T23:00:00Z'); // 18:00 EST Dec 14
    const snapshot = {
      updatedAt: now.toISOString(),
      days: { '2026-12-14': { SRQ: { 10: 0.25 } } }, // 10:00 EST Dec 14
    };
    expect(isObservedRainWetBefore(snapshot, SARASOTA, { date: '2026-12-15', start_time: '09:00' }, { beforeHours: 24, now })).toBe(true);
    expect(isObservedRainWetBefore(snapshot, SARASOTA, { date: '2026-12-15', start_time: '11:00' }, { beforeHours: 24, now })).toBe(false);

    // DST fall-back day (2026-11-01): 01:00 occurs twice in ET, must NOT be double-counted (0.06 + 0.06 != 0.12).
    const dstNow = new Date('2026-11-01T14:00:00Z'); // 09:00 EST Nov 1
    const dstSnap = {
      updatedAt: dstNow.toISOString(),
      days: { '2026-11-01': { SRQ: { 1: 0.06 } } },
    };
    expect(observedRainInchesBefore(dstSnap, SARASOTA, { date: '2026-11-01', start_time: '12:00' }, { beforeHours: 24, now: dstNow })).toEqual({
      station: 'SRQ', inches: 0.06, wet: false,
    });
  });

  test('filterObservedWetSlots hides observed-wet slots on multi-day views, never empties picker, and never hides when allowHide is false', () => {
    const slots = [
      { id: 'wet-am', wet: true },
      { id: 'wet-pm', wet: true },
      { id: 'dry-next', wet: false },
    ];
    expect(filterObservedWetSlots(slots, (s) => s.wet, { allowHide: true }).map((s) => s.id)).toEqual(['dry-next']);
    // Never empty when all slots are wet (fail-open).
    const allWet = [{ id: 'w1', wet: true }, { id: 'w2', wet: true }];
    expect(filterObservedWetSlots(allWet, (s) => s.wet, { allowHide: true })).toEqual(allWet);
    // Single-day / commit view (allowHide: false) keeps all slots.
    expect(filterObservedWetSlots(slots, (s) => s.wet, { allowHide: false })).toEqual(slots);
  });

  test('loadRecentObservedRain uses 5-min in-memory cache, rejects stale >3h snapshots, and fails open on DB error', async () => {
    const now = new Date('2026-12-14T20:00:00Z');
    const freshSnap = { updatedAt: '2026-12-14T19:30:00.000Z', days: { '2026-12-14': { SRQ: { 12: 0.4 } } } };
    const first = jest.fn(async () => ({ value: JSON.stringify(freshSnap) }));
    const conn = jest.fn(() => ({ where: () => ({ first }) }));

    expect(await loadRecentObservedRain(conn, { now })).toEqual(freshSnap);
    // Second call inside 5-min TTL hits memory cache (0 extra DB queries).
    expect(await loadRecentObservedRain(conn, { now: new Date(now.getTime() + 60 * 1000) })).toEqual(freshSnap);
    expect(first).toHaveBeenCalledTimes(1);

    // Stale (>3h) snapshot fails open to null.
    _clearCache();
    first.mockResolvedValueOnce({ value: JSON.stringify({ updatedAt: '2026-12-14T15:00:00.000Z', days: {} }) });
    expect(await loadRecentObservedRain(conn, { now })).toBeNull();

    // DB error fails open to null.
    _clearCache();
    first.mockRejectedValueOnce(new Error('db offline'));
    expect(await loadRecentObservedRain(conn, { now })).toBeNull();
  });

  test('refreshRecentObservedRain saves compact snapshot without thunder meta and skips redundant yesterday fetch after 3 AM ET', async () => {
    const merge = jest.fn(async () => {});
    const onConflict = jest.fn(() => ({ merge }));
    const insert = jest.fn(() => ({ onConflict }));
    const existing = {
      updatedAt: '2026-12-14T14:00:00.000Z',
      days: { '2026-12-13': { SRQ: { 16: 0.22 } } },
      finalizedDays: { '2026-12-13': true },
    };
    const conn = jest.fn(() => ({
      where: () => ({ first: async () => ({ value: JSON.stringify(existing) }) }),
      insert,
    }));
    const fetchObs = jest.fn(async () => ({ SRQ: { 14: 0.35 }, _thunder: { SRQ: { 14: true } } }));
    const now = new Date('2026-12-14T20:10:00Z'); // 15:10 EST (after 3 AM ET)

    const res = await refreshRecentObservedRain({ db: conn, now, fetchObs });
    expect(res).toEqual({ ok: true, today: '2026-12-14', yesterday: '2026-12-13', hasYesterday: true });
    // Only fetched today (yesterday already cached in prior snapshot).
    expect(fetchObs).toHaveBeenCalledTimes(1);
    expect(fetchObs).toHaveBeenCalledWith('2026-12-14');
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({ key: SETTINGS_KEY }));
    const saved = JSON.parse(insert.mock.calls[0][0].value);
    expect(saved.days['2026-12-13']).toEqual({ SRQ: { 16: 0.22 } });
    expect(saved.days['2026-12-14']).toEqual({ SRQ: { 14: 0.35 } });
    expect(saved.days['2026-12-14']._thunder).toBeUndefined();

    // minIntervalMs skips refresh when prior snapshot is fresh (< 30 min old).
    const freshNow = new Date('2026-12-14T14:20:00Z');
    const skipped = await refreshRecentObservedRain({ db: conn, now: freshNow, fetchObs, minIntervalMs: 30 * 60 * 1000 });
    expect(skipped).toEqual({ ok: true, skipped: 'fresh', today: '2026-12-14', yesterday: '2026-12-13' });
    expect(fetchObs).toHaveBeenCalledTimes(1);

    // Header-only empty ASOS reply (4 empty station objects) is rejected so confirmed rain is never erased.
    const emptyFetch = jest.fn(async () => ({ SRQ: {}, VNC: {}, PGD: {}, SPG: {} }));
    const rejected = await refreshRecentObservedRain({ db: conn, now, fetchObs: emptyFetch });
    expect(rejected).toEqual({ ok: false, reason: 'today_unread', today: '2026-12-14', yesterday: '2026-12-13' });

    // Partial refresh merges with previously observed hours today instead of dropping them.
    const priorToday = {
      updatedAt: '2026-12-14T18:00:00.000Z',
      days: {
        '2026-12-13': { SRQ: { 16: 0.22 } },
        '2026-12-14': { SRQ: { 11: 0.40 } },
      },
    };
    const mergeInsert = jest.fn(() => ({ onConflict: jest.fn(() => ({ merge: jest.fn(async () => {}) })) }));
    const mergeConn = jest.fn(() => ({
      where: () => ({ first: async () => ({ value: JSON.stringify(priorToday) }) }),
      insert: mergeInsert,
    }));
    const partialFetch = jest.fn(async () => ({ SRQ: { 14: 0.15 }, VNC: {}, PGD: {}, SPG: {} }));
    expect((await refreshRecentObservedRain({ db: mergeConn, now, fetchObs: partialFetch })).ok).toBe(true);
    const mergedSaved = JSON.parse(mergeInsert.mock.calls[0][0].value);
    expect(mergedSaved.days['2026-12-14'].SRQ).toEqual({ 11: 0.40, 14: 0.15 });
    // Partial single-station yesterday fetch does NOT prematurely finalize yesterday.
    expect(partialFetch).toHaveBeenCalledWith('2026-12-13');
    expect(mergedSaved.finalizedDays).toEqual({});

    // Full multi-station yesterday coverage (>=18h + evening hour >=20 on >=3 stations) finalizes yesterday.
    const fullDayHours = Object.fromEntries(Array.from({ length: 24 }, (_, hr) => [hr, hr === 21 ? 0.12 : 0]));
    const fullFetch = jest.fn(async () => ({ SRQ: fullDayHours, VNC: fullDayHours, PGD: fullDayHours, SPG: fullDayHours }));
    const fullInsert = jest.fn(() => ({ onConflict: jest.fn(() => ({ merge: jest.fn(async () => {}) })) }));
    const fullConn = jest.fn(() => ({
      where: () => ({ first: async () => ({ value: JSON.stringify(priorToday) }) }),
      insert: fullInsert,
    }));
    expect((await refreshRecentObservedRain({ db: fullConn, now, fetchObs: fullFetch })).ok).toBe(true);
    expect(JSON.parse(fullInsert.mock.calls[0][0].value).finalizedDays).toEqual({ '2026-12-13': true });

    // DB read error during refresh aborts instead of overwriting confirmed rainfall.
    const failingInsert = jest.fn();
    const failingConn = jest.fn(() => ({
      where: () => ({ first: async () => { throw new Error('pg timeout'); } }),
      insert: failingInsert,
    }));
    const readFailed = await refreshRecentObservedRain({ db: failingConn, now, fetchObs });
    expect(readFailed).toEqual({ ok: false, reason: 'error', error: 'pg timeout' });
    expect(failingInsert).not.toHaveBeenCalled();
  });
});
