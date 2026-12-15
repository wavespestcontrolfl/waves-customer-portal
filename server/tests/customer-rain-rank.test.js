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
const { customerRainTierOf, startCustomerRainRank, stampRainTiers, rainTierDiff, _test: rankTest } = require('../services/scheduling/customer-rain-rank');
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

  test('lawn booking checks 4 hours after visit end while pest checks 2 hours', async () => {
    // Rain starts at 14:00 (3 hours after 10:00-11:00 ends). 10:00 has better route score than 08:00.
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('10:00', { rank: 1, score: 5, insertion: { after_stop_id: 'a' } }),
        gapSlot('08:00', { rank: 2, score: 40, insertion: { after_stop_id: 'b' } }),
      ],
      total_feasible: 2,
    });
    const pest = await build({ serviceKey: 'pest_control' });
    expect(bestFit(pest)).toBe('10:00');
    expect(pest.slots[0].start_time).toBe('10:00');

    const lawn = await build({ serviceKey: 'lawn_care' });
    expect(bestFit(lawn)).toBe('08:00');
    expect(lawn.slots[0].start_time).toBe('08:00');
  });

  test('online lawn re-service link (rankProfile reservice) ranks dry 4-hour slots ahead of wet ones without hiding slots', async () => {
    const D2 = dayOffset(2);
    const D3 = dayOffset(3);
    const D4 = dayOffset(4);
    getHourlyRainOutlook.mockResolvedValue([
      ...HOURLY,
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D2), rainChance: 5 })),
      ...HOURLY.map((h) => ({ startTime: h.startTime.replace(D1, D3), rainChance: 5 })),
    ]);
    // D1 10:00 is wet for lawn (4 h tail reaches 14:00 storm) with the best route score; D2/D3/D4 are dry.
    findAvailableSlots.mockResolvedValue({
      slots: [
        gapSlot('10:00', { date: D1, rank: 1, score: 1, insertion: { after_stop_id: 'a' } }),
        gapSlot('08:00', { date: D1, rank: 2, score: 10, insertion: { after_stop_id: 'b' } }),
        gapSlot('10:00', { date: D2, rank: 3, score: 20, insertion: { after_stop_id: 'c' } }),
        gapSlot('10:00', { date: D3, rank: 4, score: 25, insertion: { after_stop_id: 'd' } }),
        gapSlot('10:00', { date: D4, rank: 5, score: 30, insertion: { after_stop_id: 'e' } }),
      ],
      total_feasible: 5,
    });
    const out = await build({
      rangeTo: D4,
      rankProfile: 'reservice',
      serviceKey: 'lawn_care',
      serviceIdentity: { catalogServiceKey: 'lawn_re_service', serviceType: 'Lawn Care Re-Service' },
    });
    // On D1, dry 08:00 takes is_best_fit over wet 10:00, and 10:00 is still offered in days[].
    const d1 = out.days.find((d) => d.date === D1);
    expect(d1.slots.find((s) => s.is_best_fit)?.start_time).toBe('08:00');
    expect(d1.slots.map((s) => s.start_time)).toEqual(expect.arrayContaining(['08:00', '10:00']));
    // The strip picks dry 08:00 on D1 (never wet 10:00) and stays at most 3.
    expect(out.slots).toHaveLength(3);
    expect(out.slots.find((s) => s.date === D1)?.start_time).toBe('08:00');
    expect(JSON.stringify(out)).not.toContain('rain_tier');

    // When D1 only has the wet 10:00 slot and forecast fails, re-service fails open cleanly.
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
    expect(await customerRainTierOf({ serviceLabels: ['Pest Control'], lat: 1, lng: 2, skip: true, deps: { hourlyRain } })).toBeNull();
    expect(hourlyRain).not.toHaveBeenCalled();
  });

  test('a booking with no service is neutral: no forecast read', async () => {
    const hourlyRain = jest.fn(async () => HOURLY);
    expect(await customerRainTierOf({ serviceLabels: [], lat: 1, lng: 2, deps: { hourlyRain } })).toBeNull();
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

  test('stampRainTiers: 0 without a tier function; rainTierDiff orders by tier', () => {
    const rows = stampRainTiers([{ date: D1, start_time: '14:00', end_time: '15:00' }], null);
    expect(rows[0].rain_tier).toBe(0);
    expect(rainTierDiff({ rain_tier: 2 }, { rain_tier: 0 })).toBeGreaterThan(0);
    expect(rainTierDiff({}, {})).toBe(0);
  });
});
