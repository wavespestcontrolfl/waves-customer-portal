/**
 * Customer rain rank (owner 2026-10-08):
 * buildBookingAvailability ranks its recommendations and each day's best fit
 * by rain fit before route score.
 *  - Outdoor booking: the wet hour loses the day's best fit and the first
 *    recommendation to a dry one.
 *  - Rain-OK booking (the assessment's own catalog identity): the wet hour
 *    keeps both.
 *  - The re-service profile and a failed forecast keep today's order.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/find-time', () => ({ findAvailableSlots: jest.fn() }));
jest.mock('../services/scheduling/occupancy', () => ({ listOccupiedWindows: jest.fn() }));
jest.mock('../services/weather-forecast', () => ({ getHourlyRainOutlook: jest.fn(), getDailyRainOutlookBounded: jest.fn(async () => null) }));
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(async ({ service_key_snapshot: key }) => ({ serviceKey: key || null, findingsType: null })),
}));

const db = require('../models/db');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { listOccupiedWindows } = require('../services/scheduling/occupancy');
const { getHourlyRainOutlook } = require('../services/weather-forecast');
const { buildBookingAvailability } = require('../routes/booking')._internals;
const { customerRainPolicy, startCustomerRainRank, stampRainTiers, rainTierDiff, _test: rankTest } = require('../services/scheduling/customer-rain-rank');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const D1 = dayOffset(1); // inside the 3-day horizon
const CONFIG = { advance_days_min: 1, advance_days_max: 14, slot_duration_minutes: 60, day_start: '08:00', day_end: '18:00', max_self_books_per_day: 3 };

// D1: 14:00-16:00 reads 85%; every other hour 10%.
const HOURLY = Array.from({ length: 13 }, (_, i) => {
  const h = 7 + i;
  return { startTime: `${D1}T${String(h).padStart(2, '0')}:00:00-04:00`, rainChance: h >= 14 && h <= 16 ? 85 : 10 };
});

function gapSlot(startTime, extra = {}) {
  return {
    date: D1, start_time: startTime, end_time: null, technician: { id: 'tech-1' },
    detour_minutes: 3, stops_that_day: 2, rank: 1, score: 10, insertion: { after_stop_id: 'stop-1' }, ...extra,
  };
}

function wireDb() {
  const builder = {
    whereNot: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), whereNotIn: jest.fn().mockReturnThis(),
    whereBetween: jest.fn().mockReturnThis(), whereRaw: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
    count: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(), groupByRaw: jest.fn().mockReturnThis(),
    then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
  };
  db.mockReturnValue(builder);
  db.raw = jest.fn((sql) => sql);
}

const build = (extra = {}) => buildBookingAvailability({
  lat: 27.4, lng: -82.4, duration: 60, rangeFrom: D1, rangeTo: D1, config: CONFIG, today: new Date(), serviceKey: 'pest_control', ...extra,
});
const bestFit = (availability) => availability.days[0].slots.find((s) => s.is_best_fit)?.start_time;

describe('buildBookingAvailability rain rank', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rankTest._forecastStarts.length = 0;
    wireDb();
    listOccupiedWindows.mockResolvedValue([]);
    getHourlyRainOutlook.mockResolvedValue(HOURLY);
    // The wet 14:00 start has the better route score; the dry 10:00 the worse.
    findAvailableSlots.mockResolvedValue({
      slots: [gapSlot('14:00', { rank: 1, score: 5, insertion: { after_stop_id: 'a' } }), gapSlot('10:00', { rank: 2, score: 40, insertion: { after_stop_id: 'b' } })],
      total_feasible: 2,
    });
  });

  test('outdoor booking: the dry hour takes the best fit and the recommendation', async () => {
    const out = await build();
    expect(bestFit(out)).toBe('10:00');
    expect(out.slots[0].start_time).toBe('10:00');
    // Order only: the wet hour is still offered in the day list.
    expect(out.days[0].slots.map((s) => s.start_time)).toEqual(expect.arrayContaining(['10:00', '14:00']));
    expect(JSON.stringify(out)).not.toContain('rain_tier');
  });

  test('a wet recommendation carries display_tier for the picker; a dry one does not', async () => {
    const D2 = dayOffset(2);
    // D1 has only the wet 14:00; D2 (no reading above 60%) a dry 10:00.
    getHourlyRainOutlook.mockResolvedValue([...HOURLY, ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D2), rainChance: 5 }))]);
    findAvailableSlots.mockResolvedValue({
      slots: [gapSlot('14:00', { rank: 1, score: 5, insertion: { after_stop_id: 'a' } }), gapSlot('10:00', { date: D2, rank: 2, score: 40, insertion: { after_stop_id: 'b' } })],
      total_feasible: 2,
    });
    const out = await build({ rangeTo: D2 });
    const byDate = Object.fromEntries(out.slots.map((s) => [s.date, s]));
    expect(byDate[D1].display_tier).toBe(2);
    expect(byDate[D2]).not.toHaveProperty('display_tier');
    expect(JSON.stringify(out)).not.toContain('rain_tier');
  });

  test('a range wholly past the 3 dates: the forecast is not read', async () => {
    const far = dayOffset(10);
    findAvailableSlots.mockResolvedValue({ slots: [gapSlot('10:00', { date: far })], total_feasible: 1 });
    const out = await build({ rangeFrom: far, rangeTo: far });
    expect(getHourlyRainOutlook).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toContain('display_tier');
  });

  test('rain-OK booking (assessment identity): the wet hour stays first', async () => {
    const out = await build({ serviceKey: '', serviceIdentity: { catalogServiceKey: 'waves_assessment', serviceType: 'Waves Assessment' } });
    expect(bestFit(out)).toBe('14:00');
    expect(out.slots[0].start_time).toBe('14:00');
  });

  test('forecast unavailable: today\'s order (fail open)', async () => {
    getHourlyRainOutlook.mockResolvedValue(null);
    const out = await build();
    expect(bestFit(out)).toBe('14:00');
  });

  test('forecast throws: today\'s order (fail open)', async () => {
    getHourlyRainOutlook.mockRejectedValue(new Error('down'));
    const out = await build();
    expect(bestFit(out)).toBe('14:00');
  });

  test('lawn booking checks 24h before/after while pest keeps 2h tail (and pest output stays pinned)', async () => {
    const D2 = dayOffset(2);
    const D3 = dayOffset(3);
    const D4 = dayOffset(4);
    getHourlyRainOutlook.mockResolvedValue([
      ...HOURLY,
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D2), rainChance: 5 })),
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D3), rainChance: 5 })),
    ]);
    // Rain on D1 14:00-16:00. D1 10:00 is dry for pest (2h tail ends 13:00), wet for lawn (24h).
    // D2 10:00 is 18h after D1 16:00 storm (wet for lawn 24h before); D3 10:00 is >40h clear.
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('10:00', { date: D1, rank: 1, score: 5, insertion: { after_stop_id: 'a' } }),
        gapSlot('08:00', { date: D1, rank: 2, score: 40, insertion: { after_stop_id: 'b' } }),
        gapSlot('10:00', { date: D2, rank: 3, score: 15, insertion: { after_stop_id: 'c' } }),
        gapSlot('10:00', { date: D3, rank: 4, score: 25, insertion: { after_stop_id: 'd' } }),
        gapSlot('10:00', { date: D4, rank: 5, score: 30, insertion: { after_stop_id: 'e' } }),
      ],
      total_feasible: 5,
    });
    const pest = await build({ rangeTo: D4, serviceKey: 'pest_control' });
    expect(bestFit(pest)).toBe('10:00');
    // Pin pest top-recommendation order (D1 10:00 dry beats all).
    expect(pest.slots.map((s) => `${s.date === D1 ? 'D1' : s.date === D2 ? 'D2' : s.date === D3 ? 'D3' : 'D4'} ${s.start_time}`))
      .toEqual(['D1 10:00', 'D2 10:00', 'D3 10:00', 'D4 10:00']);

    const lawn = await build({ rangeTo: D4, serviceKey: 'lawn_care' });
    // Forecast rain demotes D1 & D2 behind clear D3 & D4 without hiding D1/D2 from days[].
    expect(lawn.days.map((d) => d.date)).toEqual([D1, D2, D3, D4]);
    const nonWetPicks = lawn.slots.filter((s) => !s.display_tier);
    expect(nonWetPicks.map((s) => s.date)).toEqual([D3, D4]);
  });

  test('curateSlots never lets AM/PM swap or soonPick rescue replace a dry card with a wet card', async () => {
    const D2 = dayOffset(2);
    const D3 = dayOffset(3);
    const D4 = dayOffset(4);
    const D5 = dayOffset(5);
    const D6 = dayOffset(6);
    const D7 = dayOffset(7);
    // D1, D2, D3 all have afternoon storms -> wet for lawn 24h; D4-D7 are dry morning-only slots.
    getHourlyRainOutlook.mockResolvedValue([
      ...HOURLY,
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D2), rainChance: h.rainChance })),
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D3), rainChance: h.rainChance })),
    ]);
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('15:00', { date: D1, rank: 1, score: 1, insertion: { after_stop_id: 'a' } }),
        gapSlot('09:00', { date: D4, rank: 2, score: 20, insertion: { after_stop_id: 'b' } }),
        gapSlot('09:00', { date: D5, rank: 3, score: 25, insertion: { after_stop_id: 'c' } }),
        gapSlot('09:00', { date: D6, rank: 4, score: 30, insertion: { after_stop_id: 'd' } }),
        gapSlot('09:00', { date: D7, rank: 5, score: 35, insertion: { after_stop_id: 'e' } }),
      ],
      total_feasible: 5,
    });
    const lawn = await build({ rangeTo: D7, serviceKey: 'lawn_care' });
    // Even though D1 15:00 is both PM and inside 3 days, it is wet and must NOT displace any dry D4-D7 card.
    expect(lawn.slots.map((s) => s.date)).toEqual([D4, D5, D6, D7]);
    expect(lawn.slots.every((s) => !s.display_tier)).toBe(true);
  });

  test('online lawn re-service link (rankProfile reservice) ranks dry 24h slots ahead of wet ones without hiding forecast-wet slots', async () => {
    const D2 = dayOffset(2);
    const D3 = dayOffset(3);
    const D4 = dayOffset(4);
    const D5 = dayOffset(5);
    getHourlyRainOutlook.mockResolvedValue([
      ...HOURLY,
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D2), rainChance: 5 })),
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D3), rainChance: 5 })),
    ]);
    // D1 storm 14:00-16:00 makes D1 and D2 10:00 wet under 24h lawn rule; D3/D4/D5 are clear.
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('10:00', { date: D1, rank: 1, score: 1, insertion: { after_stop_id: 'a' } }),
        gapSlot('08:00', { date: D1, rank: 2, score: 10, insertion: { after_stop_id: 'b' } }),
        gapSlot('10:00', { date: D2, rank: 3, score: 20, insertion: { after_stop_id: 'c' } }),
        gapSlot('10:00', { date: D3, rank: 4, score: 25, insertion: { after_stop_id: 'd' } }),
        gapSlot('10:00', { date: D4, rank: 5, score: 30, insertion: { after_stop_id: 'e' } }),
        gapSlot('10:00', { date: D5, rank: 6, score: 35, insertion: { after_stop_id: 'f' } }),
      ],
      total_feasible: 6,
    });
    const out = await build({
      rangeTo: D5,
      rankProfile: 'reservice',
      serviceKey: 'lawn_care',
      serviceIdentity: { catalogServiceKey: 'lawn_re_service', serviceType: 'Lawn Care Re-Service' },
    });
    // Forecast rain never hides D1/D2 from days[], while the 3-card strip promotes clear D3/D4/D5.
    const d1 = out.days.find((d) => d.date === D1);
    expect(d1.slots.map((s) => s.start_time)).toEqual(expect.arrayContaining(['08:00', '10:00']));
    expect(out.slots).toHaveLength(3);
    expect(out.slots.map((s) => s.date)).toEqual([D3, D4, D5]);
    expect(JSON.stringify(out)).not.toContain('rain_tier');

    // When forecast fails, re-service fails open cleanly.
    getHourlyRainOutlook.mockResolvedValue(null);
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('10:00', { date: D1, rank: 1, score: 1, insertion: { after_stop_id: 'a' } }),
        gapSlot('08:00', { date: D1, rank: 2, score: 10, insertion: { after_stop_id: 'b' } }),
      ],
      total_feasible: 2,
    });
    const failOpen = await build({
      rangeTo: D1,
      rankProfile: 'reservice',
      serviceKey: 'lawn_care',
      serviceIdentity: { catalogServiceKey: 'lawn_re_service', serviceType: 'Lawn Care Re-Service' },
    });
    expect(bestFit(failOpen)).toBe('10:00');
  });
});

describe('customer-rain-rank helpers', () => {
  test('skip (another ranking profile owns the order) reads nothing', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    expect(await customerRainPolicy({ serviceLabels: ['Pest Control'], lat: 1, lng: 2, skip: true, deps: { hourlyRain } })).toBeNull();
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  test('a booking with no service is neutral: no forecast read', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    expect(await customerRainPolicy({ serviceLabels: [], lat: 1, lng: 2, deps: { hourlyRain } })).toBeNull();
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  const IN_AREA = { lat: 27.4, lng: -82.4 };
  const near = () => [{ date: D1, start_time: '14:00', end_time: '15:00' }];
  beforeEach(() => { rankTest._forecastStarts.length = 0; });

  test('no candidate inside the 3 dates: nothing is read at all', async () => {
    const hourlyRain = jest.fn(() => new Promise(() => {}));
    const rank = startCustomerRainRank({ serviceLabels: ['Pest Control'], ...IN_AREA, today: new Date(), deps: { hourlyRain } });
    const far = [{ date: dayOffset(10), start_time: '10:00', end_time: '11:00' }];
    expect((await rank.stamp(far))[0].rain_tier).toBe(0);
    expect(await rank.stamp([])).toEqual([]);
    expect(hourlyRain).not.toHaveBeenCalled();
    expect(rankTest._forecastStarts).toHaveLength(0);
  });

  test('a candidate inside the 3 dates: one read, and the wet hour gets its tier', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    const rank = startCustomerRainRank({ serviceLabels: ['Pest Control'], ...IN_AREA, today: new Date(), deps: { hourlyRain } });
    expect((await rank.stamp(near()))[0].rain_tier).toBe(2);
    expect(hourlyRain).toHaveBeenCalledTimes(1);
  });

  test('a point outside the service area reads no forecast', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    const rank = startCustomerRainRank({ serviceLabels: ['Pest Control'], lat: 47.6, lng: -122.3, today: new Date(), deps: { hourlyRain } });
    expect((await rank.stamp(near()))[0].rain_tier).toBe(0);
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  test('past the per-minute budget the build keeps today\'s order', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    const make = () => startCustomerRainRank({ serviceLabels: ['Pest Control'], ...IN_AREA, today: new Date(), deps: { hourlyRain } });
    for (let i = 0; i < rankTest.FORECAST_BUDGET; i += 1) await make().stamp(near());
    expect(hourlyRain).toHaveBeenCalledTimes(rankTest.FORECAST_BUDGET);
    expect((await make().stamp(near()))[0].rain_tier).toBe(0);
    expect(hourlyRain).toHaveBeenCalledTimes(rankTest.FORECAST_BUDGET);
  });

  test('builds that read nothing spend no budget: skip, neutral', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    const args = { serviceLabels: ['Pest Control'], ...IN_AREA, today: new Date(), deps: { hourlyRain } };
    await startCustomerRainRank({ ...args, skip: true }).stamp(near()); // re-service profile
    await startCustomerRainRank({ ...args, serviceLabels: [] }).stamp(near()); // neutral booking
    expect(hourlyRain).not.toHaveBeenCalled();
    expect(rankTest._forecastStarts).toHaveLength(0);
    // The next eligible build still has the whole budget.
    expect((await startCustomerRainRank(args).stamp(near()))[0].rain_tier).toBe(2);
    expect(rankTest._forecastStarts).toHaveLength(1);
  });

  test('observed rain >= 0.10" in prior 24h hides lawn slots on multi-day browse (never empty), demotes on single-day commit, and never affects pest', async () => {
    const now = new Date('2026-12-14T22:00:00Z'); // 17:00 EST Dec 14
    const obsSnapshot = {
      updatedAt: now.toISOString(),
      days: { '2026-12-14': { SRQ: { 15: 0.45 } } }, // 0.45" fell at 15:00 EST Dec 14
    };
    const dryHourly = [];
    for (const d of ['2026-12-14', '2026-12-15', '2026-12-16']) {
      for (let h = 0; h < 24; h += 1) dryHourly.push({ startTime: `${d}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance: 5 });
    }
    const candidates = () => [
      { date: '2026-12-15', start_time: '09:00', end_time: '10:00' }, // 18h after rain -> observed wet
      { date: '2026-12-16', start_time: '09:00', end_time: '10:00' }, // 42h after rain -> clear
    ];
    const baseDeps = { hourlyRain: async () => dryHourly, recentObservedRain: async () => obsSnapshot };

    // Multi-day lawn browse: hides Dec 15 09:00, keeps Dec 16 09:00.
    const multiLawn = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_care_one_time', serviceType: 'One-Time Lawn Care Service' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28', deps: baseDeps,
    });
    const multiKept = await multiLawn.stamp(candidates());
    expect(multiKept.map((c) => c.date)).toEqual(['2026-12-16']);
    expect(multiKept[0].rain_tier).toBe(0);
    // Make Room injecting an observed-wet lawn slot is filtered out too.
    const withMakeRoom = await multiLawn.applyMakeRoom([
      ...multiKept,
      { date: '2026-12-15', start_time: '10:00', end_time: '11:00', isMakeRoom: true },
    ]);
    expect(withMakeRoom.map((c) => c.date)).toEqual(['2026-12-16']);

    // Free slots outside horizon (Day 5+) + Make Room inside horizon: Make Room still filtered.
    const deferredLawn = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_care_one_time', serviceType: 'One-Time Lawn Care Service' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: 'book', noCustomerReads: false, deferHide: true, deps: baseDeps,
    });
    const farFree = await deferredLawn.stamp([{ date: '2026-12-20', start_time: '09:00', end_time: '10:00' }]);
    const afterFarMr = await deferredLawn.applyMakeRoom([
      ...farFree,
      { date: '2026-12-15', start_time: '10:00', end_time: '11:00', isMakeRoom: true },
    ]);
    expect(afterFarMr.map((c) => c.date)).toEqual(['2026-12-20']);

    // Non-offer / internal build (surface omitted, noCustomerReads false): demotes only, never hides.
    const internalLawn = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_care_one_time', serviceType: 'One-Time Lawn Care Service' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: undefined, noCustomerReads: false, deferHide: true, deps: baseDeps,
    });
    const internalStamped = await internalLawn.stamp(candidates());
    const internalFinal = await internalLawn.applyMakeRoom(internalStamped);
    expect(internalFinal.map((c) => c.date)).toEqual(['2026-12-15', '2026-12-16']);
    expect(internalFinal[0].rain_tier).toBe(2);

    // Single-day commit re-validation (rangeFrom === rangeTo): never re-hides, demotes only.
    const singleDayLawn = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_re_service', serviceType: 'Lawn Care Re-Service' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-15', deps: baseDeps,
    });
    const singleKept = await singleDayLawn.stamp([{ date: '2026-12-15', start_time: '09:00', end_time: '10:00' }]);
    expect(singleKept).toHaveLength(1);
    expect(singleKept[0].rain_tier).toBe(2);

    // Reschedule lawn round (eligibleDate): never hide wet in-round day if only dry slot is outside the round.
    const roundBlocked = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_care_6week', serviceType: 'Lawn Care' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: 'reschedule', noCustomerReads: false, deferHide: true,
      eligibleDate: (d) => d === '2026-12-15',
      deps: baseDeps,
    });
    const roundKept = await roundBlocked.applyMakeRoom(await roundBlocked.stamp(candidates()));
    expect(roundKept.map((c) => c.date)).toEqual(['2026-12-15', '2026-12-16']);

    // Day-4-only lawn search uses free NWS only (never widens paid Open-Meteo fallback).
    const day4Hourly = jest.fn(async () => dryHourly);
    const day4Lawn = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'lawn_care_one_time', serviceType: 'One-Time Lawn Care Service' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-17', rangeTo: '2026-12-28',
      deps: { hourlyRain: day4Hourly, recentObservedRain: async () => null },
    });
    await day4Lawn.stamp([{ date: '2026-12-17', start_time: '09:00', end_time: '10:00' }]);
    expect(day4Hourly).toHaveBeenCalledWith(27.3364, -82.5307, true, { nwsOnly: true });
    // Adding a Make Room slot inside Days 1-3 reuses the existing lawn forecast (no 2nd wait/budget spend).
    await day4Lawn.applyMakeRoom([
      { date: '2026-12-17', start_time: '09:00', end_time: '10:00', rain_tier: 0 },
      { date: '2026-12-15', start_time: '09:00', end_time: '10:00', isMakeRoom: true },
    ]);
    expect(day4Hourly).toHaveBeenCalledTimes(1);

    // Non-lawn free slots starting on Day 4 do not suppress rain ranking when Make Room adds a wet Day 2 slot.
    const wetPestHourly = Array.from({ length: 24 }, (_, h) => ({
      startTime: `2026-12-15T${String(h).padStart(2, '0')}:00:00-05:00`,
      rainChance: h >= 14 && h <= 16 ? 85 : 5,
    }));
    const pestHourlyFn = jest.fn(async () => wetPestHourly);
    const pestDay4ThenMr = startCustomerRainRank({
      serviceLabels: ['Pest Control'],
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: 'book', noCustomerReads: false, deferHide: true,
      deps: { hourlyRain: pestHourlyFn },
    });
    const pestFar = await pestDay4ThenMr.stamp([{ date: '2026-12-17', start_time: '09:00', end_time: '10:00' }]);
    expect(pestHourlyFn).not.toHaveBeenCalled();
    const pestAfterMr = await pestDay4ThenMr.applyMakeRoom([
      ...pestFar,
      { date: '2026-12-15', start_time: '14:00', end_time: '15:00', isMakeRoom: true },
    ]);
    expect(pestHourlyFn).toHaveBeenCalledTimes(1);
    expect(pestHourlyFn).toHaveBeenCalledWith(27.3364, -82.5307, true, { nwsOnly: true });
    expect(pestAfterMr.find((c) => c.date === '2026-12-15').rain_tier).toBe(2);

    // Reschedule pest visit carrying a stored lawn add-on gets 24h lawn rule + observed-rain hiding.
    const { applyDeferredObservedWetHide } = require('../services/scheduling/customer-rain-rank');
    const mixedVisit = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'pest_control', serviceType: 'General Pest Control', scheduledServiceId: 'svc-mixed-1' },
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: undefined, noCustomerReads: false, deferHide: true,
      deps: {
        ...baseDeps,
        storedVisitServices: async () => ({
          own: [
            { name: 'General Pest Control', key: 'pest_control' },
            { name: 'Lawn Insect Spot Treatment', key: 'area_addon_lawn_insect_spot' },
          ],
          siblings: [],
        }),
      },
    });
    const unfilteredMixed = await mixedVisit.applyMakeRoom(await mixedVisit.stamp(candidates()));
    expect(unfilteredMixed.map((c) => c.date)).toEqual(['2026-12-15', '2026-12-16']);
    // Deferred post-move-limit hide removes observed-wet Dec 15 while keeping dry Dec 16, and never empties when all wet.
    const rawAvail = mixedVisit.attachDeferred({
      days: [
        { date: '2026-12-15', nearby: true, slots: [{ start_time: '09:00', end_time: '10:00', is_best_fit: true, nearby: true }] },
        { date: '2026-12-16', nearby: false, slots: [{ start_time: '09:00', end_time: '10:00', is_best_fit: true, nearby: false }] },
      ],
      slots: [{ date: '2026-12-15', start_time: '09:00', end_time: '10:00' }],
      nearby: true,
    });
    const postLimit = applyDeferredObservedWetHide(rawAvail, rawAvail);
    expect(postLimit.days.map((d) => d.date)).toEqual(['2026-12-16']);
    expect(postLimit.slots.map((s) => s.date)).toEqual(['2026-12-16']);
    expect(postLimit.nearby).toBe(false);
    expect(postLimit.days[0].nearby).toBe(false);
    const allWetOnly = { days: [rawAvail.days[0]], slots: rawAvail.slots };
    expect(applyDeferredObservedWetHide(allWetOnly, rawAvail).days.map((d) => d.date)).toEqual(['2026-12-15']);

    // Grouped reschedule preserves stored.span so an earlier lawn sibling inside 24h of observed rain is caught.
    const groupedSpan = startCustomerRainRank({
      serviceIdentity: { catalogServiceKey: 'pest_control', serviceType: 'General Pest Control' },
      excludeServiceIds: ['svc-grouped-1'],
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28',
      surface: 'reschedule', noCustomerReads: false, deferHide: true,
      deps: {
        ...baseDeps,
        storedVisitServices: async () => ({
          own: [{ name: 'General Pest Control', key: 'pest_control' }],
          siblings: [{ name: 'Lawn Care', key: 'lawn_care_6week' }],
          span: { startOffset: -120, endOffset: 60 },
        }),
      },
    });
    // Rain fell at 15:00 Dec 14; 16:00 Dec 15 alone is 25h after rain, but sibling starts at 14:00 (23h -> wet!).
    const groupedKept = await groupedSpan.applyMakeRoom(await groupedSpan.stamp([
      { date: '2026-12-15', start_time: '16:00', end_time: '17:00' },
      { date: '2026-12-16', start_time: '16:00', end_time: '17:00' },
    ]));
    expect(groupedKept.map((c) => c.date)).toEqual(['2026-12-16']);

    // Pest booking is untouched by observed lawn rain.
    const multiPest = startCustomerRainRank({
      serviceLabels: ['Pest Control'],
      lat: 27.3364, lng: -82.5307, today: now, rangeFrom: '2026-12-15', rangeTo: '2026-12-28', deps: baseDeps,
    });
    const pestKept = await multiPest.stamp(candidates());
    expect(pestKept.map((c) => c.date)).toEqual(['2026-12-15', '2026-12-16']);
    expect(pestKept.map((c) => c.rain_tier)).toEqual([0, 0]);
  });

  test('stampRainTiers: 0 without a tier function; rainTierDiff orders by tier', () => {
    const rows = stampRainTiers([{ date: D1, start_time: '14:00', end_time: '15:00' }], null);
    expect(rows[0].rain_tier).toBe(0);
    expect(rainTierDiff({ rain_tier: 2 }, { rain_tier: 0 })).toBeGreaterThan(0);
    expect(rainTierDiff({}, {})).toBe(0);
  });
});
