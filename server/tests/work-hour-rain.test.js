/**
 * Measured rain by work hour (services/scheduling/work-hour-rain.js): the free IEM airport hourly read both rain records
 * grade against. Parsing is checked on the real 2026-11-25 shape (rain mostly before 8 AM at Sarasota, 7 wet work hours at Venice).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const logger = require('../services/logger');
const w = require('../services/scheduling/work-hour-rain');
const { ZONE_COORDS } = require('../services/scheduling/forecast-zones');

const CSV = [
  'station,valid,p01i',
  'SRQ,2026-11-25 00:53,0.01',
  'SRQ,2026-11-25 07:53,0.49',
  'SRQ,2026-11-25 08:53,0.03',
  'SRQ,2026-11-25 09:53,T',
  'SRQ,2026-11-25 10:53,M',
  'SRQ,2026-11-25 11:53,0.03',
  'SRQ,2026-11-26 00:15,0.20',
  'VNC,2026-11-25 08:55,0.01',
  'VNC,2026-11-25 09:55,0.01',
  'VNC,2026-11-25 10:55,0.01',
  'VNC,2026-11-25 11:55,0.01',
  'VNC,2026-11-25 12:55,0.01',
  'VNC,2026-11-25 13:55,0.01',
  'VNC,2026-11-25 14:55,0.03',
  'ZZZ,2026-11-25 08:53,5.00',
].join('\n');

beforeEach(() => w._clearCache());

describe('parseObs', () => {
  test('a report belongs to the hour 30 minutes before it; trace reads 0; M and no report read nothing', () => {
    const obs = w.parseObs(CSV, '2026-11-25');
    expect(obs.SRQ[7]).toBe(0.49); // the 7:53 report is hour 7, before work
    expect(obs.SRQ[8]).toBe(0.03);
    expect(obs.SRQ[9]).toBe(0);
    expect(obs.SRQ[10]).toBeUndefined();
    expect(obs.SRQ[23]).toBe(0.2); // a 00:15 report is the previous day's hour 23
  });

  test('day edges: 00:00 to 00:29 of the next day is hour 23; 00:30 on is the next day; before 00:30 of the day is the day before', () => {
    const edge = [
      'station,valid,p01i',
      'SRQ,2026-11-25 00:15,0.31', // covers 23:15 to 00:15 of the night before: not this day
      'SRQ,2026-11-25 00:30,0.04', // hour 0 of this day
      'SRQ,2026-11-25 23:53,0.05', // hour 23
      'VNC,2026-11-26 00:00,0.06', // the hour ending at midnight: hour 23
      'VNC,2026-11-26 00:29,0.07', // hour 23 as well (the max of two reports in a bucket stays)
      'PGD,2026-11-26 00:15,0.08', // hour 23
      'SPG,2026-11-26 00:30,0.99', // hour 0 of the next day: dropped
    ].join('\n');
    const obs = w.parseObs(edge, '2026-11-25');
    expect(obs.SRQ).toEqual({ 0: 0.04, 23: 0.05 });
    expect(obs.VNC).toEqual({ 23: 0.07 });
    expect(obs.PGD).toEqual({ 23: 0.08 });
    expect(obs.SPG).toEqual({});
  });

  test('a CRLF reply parses like an LF one: a trace reads 0, an empty or M field reads nothing, spaces are trimmed', () => {
    const crlf = [
      'station,valid,p01i',
      'SRQ,2026-11-25 09:53,T',
      'SRQ,2026-11-25 10:53,',
      'SRQ,2026-11-25 11:53,M',
      'SRQ,2026-11-25 12:53,0.03',
      ' VNC , 2026-11-25 09:55 , 0.02 ',
      'VNC,2026-11-25 10:55,T',
    ].join('\r\n') + '\r\n';
    const obs = w.parseObs(crlf, '2026-11-25');
    expect(obs.SRQ).toEqual({ 9: 0, 12: 0.03 });
    expect(obs.VNC).toEqual({ 9: 0.02, 10: 0 });
    expect(w.parseObs(crlf.replace(/\r\n/g, '\n'), '2026-11-25')).toEqual(obs);
  });

  test('the response that is not the CSV (the rate limit text) is null, never dry', () => {
    expect(w.parseObs('Too many requests from your IP address, slow down.', '2026-11-25')).toBeNull();
  });
});

describe('areas and the day', () => {
  const obs = w.parseObs(CSV, '2026-11-25');
  const zones = Object.keys(ZONE_COORDS);

  test('Sarasota-side areas count only work hours; Venice with 7 wet hours is wet; missing hours stay open', () => {
    const areas = w.measureAreas(obs, zones, 4);
    // SRQ: 8 AM 0.03, 11 AM 0.03 = 2 wet hours, 9 AM trace, 10 AM and 12-16 unread (6 missing): 2 + 6 >= 4, open.
    expect(areas.parrish).toMatchObject({ wet_hours: 2, missing: 6, wet: null });
    // Sarasota reads the Venice gauge for the hours SRQ did not report.
    expect(areas.sarasota).toMatchObject({ wet_hours: 6, missing: 2, wet: true });
    expect(areas.venice_north_port).toMatchObject({ wet_hours: 7, wet: true });
    expect(w.wetDayFrom(areas)).toMatchObject({ wet_areas: ['lakewood_ranch', 'sarasota', 'venice_north_port'], unknown: 3, wet_day: true });
  });

  test('an area is dry when its unread hours could not reach the rule, wet at 4 wet hours', () => {
    const full = { SRQ: Object.fromEntries(w.WORK_HOURS.map((h) => [h, h < 12 ? 0.02 : 0])), VNC: Object.fromEntries(w.WORK_HOURS.map((h) => [h, 0])) };
    const areas = w.measureAreas(full, zones, 4);
    expect(areas.parrish).toMatchObject({ wet_hours: 4, wet: true });
    expect(areas.venice_north_port).toMatchObject({ wet_hours: 0, wet: false });
    expect(w.wetDayFrom(areas)).toMatchObject({ wet_day: true });
    const dry = w.measureAreas({ SRQ: {}, VNC: {} }, zones, 4);
    expect(w.wetDayFrom(dry).wet_day).toBeNull(); // nothing read: not dry
  });

  test('an hour with no report at the first station reads the next', () => {
    const o = { SRQ: { 8: 0.05 }, SPG: { 8: 0.5, 9: 0.05 }, VNC: {}, PGD: {} };
    expect(w.tallyHours(o, ['SRQ', 'SPG'], [8, 9])).toEqual({ wet_hours: 2, inches: 0.1, missing: 0 });
  });
});

describe('spanWet', () => {
  const obs = w.parseObs(CSV, '2026-11-25');
  const venice = ZONE_COORDS.venice_north_port;

  test('wet when any hour from the visit start through the drying hours is measurable, from the nearest gauges', () => {
    expect(w.stationsNear(venice)[0]).toBe('VNC');
    expect(w.spanWet(obs, venice, 9 * 60, 10 * 60, 2)).toMatchObject({ wet: true, missing: 0 });
  });

  test('inches is null for a span nobody read (never 0), and a partial total for a partly read one, with the missing count', () => {
    const none = { SRQ: {}, VNC: {}, SPG: {}, PGD: {} };
    expect(w.spanWet(none, ZONE_COORDS.sarasota, 15 * 60, 16 * 60, 2)).toEqual({ wet: null, inches: null, missing: 3 });
    expect(w.tallyHours(none, ['SRQ'], [8, 9])).toEqual({ wet_hours: 0, inches: null, missing: 2 });
    const some = { SRQ: { 15: 0.02 }, VNC: {}, SPG: {}, PGD: {} };
    expect(w.spanWet(some, ZONE_COORDS.sarasota, 15 * 60, 16 * 60, 2)).toEqual({ wet: true, inches: 0.02, missing: 2 });
  });

  test('false only when every hour was read; an unread hour with no rain found is unknown, not dry', () => {
    const o = { SRQ: { 15: 0, 16: 0, 17: 0 }, VNC: { 15: 0, 16: 0, 17: 0 }, SPG: {}, PGD: {} };
    expect(w.spanWet(o, ZONE_COORDS.sarasota, 15 * 60, 16 * 60, 2)).toMatchObject({ wet: false, missing: 0 });
    expect(w.spanWet(o, ZONE_COORDS.sarasota, 15 * 60, 17 * 60, 2)).toMatchObject({ wet: null, missing: 1 });
  });
});

describe('fetchHourlyObs', () => {
  const ok = (body) => jest.fn(async () => ({ ok: true, text: async () => body }));
  const noSleep = { sleep: jest.fn(async () => {}), paceMs: 0 };

  test('one request names every station, is asked for the ET day, is kept for 10 minutes', async () => {
    const fetchFn = ok(CSV);
    const first = await w.fetchHourlyObs('2026-11-25', { fetchFn, ...noSleep });
    await w.fetchHourlyObs('2026-11-25', { fetchFn, ...noSleep });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const url = fetchFn.mock.calls[0][0];
    expect(url).toMatch(/station=SRQ&station=VNC&station=PGD&station=SPG&data=p01i&data=wxcodes/);
    expect(url).toMatch(/year1=2026&month1=11&day1=25&year2=2026&month2=11&day2=26&hour2=0&minute2=30&tz=America%2FNew_York/);
    expect(first.VNC[14]).toBe(0.03);
  });

  test('a failure or a rate-limit reply is null and is asked again next time', async () => {
    const down = jest.fn(async () => { throw new Error('timeout'); });
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn: down, ...noSleep })).toBeNull();
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn: ok('Too many requests'), ...noSleep })).toBeNull();
    const throttled = jest.fn(async () => ({ ok: false, status: 429, text: async () => 'Too many requests' }));
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn: throttled, ...noSleep })).toBeNull();
    const fetchFn = ok(CSV);
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn, ...noSleep })).not.toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  test('distinct days start at least 1.1 s apart, process-wide; a cached day never waits', async () => {
    const t = { now: Date.now() + 10_000 };
    const sleeps = [];
    const opts = { now: () => t.now, sleep: jest.fn(async (ms) => { sleeps.push(ms); t.now += ms; }) };
    const fetchFn = ok(CSV);
    await Promise.all(['2026-11-20', '2026-11-21', '2026-11-22'].map((d) => w.fetchHourlyObs(d, { fetchFn, ...opts })));
    expect(fetchFn).toHaveBeenCalledTimes(3);
    // The first starts at once; each later one waits out the 1.1 s gap.
    expect(sleeps).toEqual([1100, 1100]);
    await w.fetchHourlyObs('2026-11-21', { fetchFn, ...opts });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toHaveLength(2);
  });
});

describe('fetchHourlyObs when the connection drops', () => {
  const dropped = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const good = { ok: true, text: async () => CSV };
  // Each clock starts an hour after the last one, so an earlier test's request never makes the pacing wait.
  let start = Date.now();
  const clock = () => {
    start += 3_600_000;
    const t = { now: start };
    const sleeps = [];
    return { sleeps, now: () => t.now, sleep: async (ms) => { sleeps.push(ms); t.now += ms; } };
  };

  test('asks again, reads the day, and says why the first try failed', async () => {
    const { sleeps, ...opts } = clock();
    const fetchFn = jest.fn().mockRejectedValueOnce(dropped()).mockResolvedValue(good);
    expect((await w.fetchHourlyObs('2026-11-25', { fetchFn, ...opts })).VNC[14]).toBe(0.03);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('fetch failed (ECONNRESET: read ECONNRESET)'));
  });

  test('gives up after three tries as "not read", never as dry', async () => {
    const { sleeps, ...opts } = clock();
    const fetchFn = jest.fn().mockRejectedValue(dropped());
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn, ...opts })).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2000, 6000]);
    expect(logger.warn).toHaveBeenCalledWith('[work-hour-rain] 2026-11-25 read failed: fetch failed (ECONNRESET: read ECONNRESET)');
  });

  test('a 429 or a timeout is asked once', async () => {
    const { sleeps, ...opts } = clock();
    const refused = jest.fn(async () => ({ ok: false, status: 429 }));
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn: refused, ...opts, paceMs: 0 })).toBeNull();
    const slow = jest.fn(async () => { throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); });
    expect(await w.fetchHourlyObs('2026-11-25', { fetchFn: slow, ...opts, paceMs: 0 })).toBeNull();
    expect([refused.mock.calls.length, slow.mock.calls.length, sleeps]).toEqual([1, 1, []]);
  });
});

describe('wetDayFrom: one rule for both graders', () => {
  const areas = (wets) => Object.fromEntries(wets.map((wet, i) => [`z${i}`, { wet }]));

  test('a settled day is not partial; an open day is null and partial', () => {
    expect(w.wetDayFrom(areas([true, true, true, false, false, false]))).toMatchObject({ wet_day: true, partial: false });
    expect(w.wetDayFrom(areas([false, false, false, false, null, false]))).toMatchObject({ wet_day: false, partial: false });
    expect(w.wetDayFrom(areas([true, true, false, false, null, null]))).toMatchObject({ wet_day: null, partial: true });
  });

  test('final: the settled areas decide, marked partial; null only when no area settled', () => {
    expect(w.wetDayFrom(areas([true, true, false, false, null, null]), { final: true })).toMatchObject({ wet_day: true, partial: true, unknown: 2 });
    expect(w.wetDayFrom(areas([true, false, false, false, null, null]), { final: true })).toMatchObject({ wet_day: false, partial: true });
    expect(w.wetDayFrom(areas([null, null, null, null, null, null]), { final: true })).toMatchObject({ wet_day: null, partial: true });
  });
});

describe('workHourChances', () => {
  test('nine work hours, null where the feed has no hour', () => {
    const hours = [{ startTime: '2026-11-25T09:00:00-05:00', rainChance: 80 }, { startTime: '2026-11-25T16:00:00-05:00', rainChance: 30.4 }];
    expect(w.workHourChances(hours, '2026-11-25')).toEqual([null, 80, null, null, null, null, null, null, 30.4]);
  });

  test('stored as read, never rounded: 69.6 is below the 70 rule and 40.4 is not below 40', () => {
    const hours = [{ startTime: '2026-11-25T08:00:00-05:00', rainChance: 69.6 }, { startTime: '2026-11-25T09:00:00-05:00', rainChance: 40.4 }, { startTime: '2026-11-25T10:00:00-05:00', rainChance: 39.5 }];
    expect(w.workHourChances(hours, '2026-11-25').slice(0, 3)).toEqual([69.6, 40.4, 39.5]);
  });
});

describe('ASOS wxcodes thunderstorm grading', () => {
  test('observed TS / VCTS counts as a wet hour in tallyHours and spanWet even with 0 or trace rainfall', () => {
    const csv = [
      'station,valid,p01i,wxcodes',
      'SRQ,2026-11-25 13:53,0.00,VCTS',
      'SRQ,2026-11-25 14:53,T,+TSRA',
      'SRQ,2026-11-25 15:53,0.00,M',
    ].join('\n');
    const obs = w.parseObs(csv, '2026-11-25');
    expect(obs.SRQ).toEqual({ 13: 0, 14: 0, 15: 0 });
    expect(obs._thunder.SRQ).toEqual({ 13: true, 14: true });
    expect(w.tallyHours(obs, ['SRQ'], [13, 14, 15])).toEqual({ wet_hours: 2, inches: 0, missing: 0 });
    expect(w.spanWetAt(obs, ['SRQ'], 13 * 60, 14 * 60, 1)).toMatchObject({ wet: true, missing: 0 });

    // P1-10: observed thunder with missing p01i counts as wet without fabricating 0 inches.
    const noPrecipCsv = [
      'station,valid,p01i,wxcodes',
      'SRQ,2026-11-25 13:53,M,TS',
    ].join('\n');
    const noPrecipObs = w.parseObs(noPrecipCsv, '2026-11-25');
    expect(w.tallyHours(noPrecipObs, ['SRQ'], [13])).toEqual({ wet_hours: 1, inches: null, missing: 0 });

    // P1-7: dry local observation at nearest station (SRQ) is NOT overridden by thunder at fallback station (VNC).
    const localDryFallbackStormCsv = [
      'station,valid,p01i,wxcodes',
      'SRQ,2026-11-25 14:53,0.00,M',
      'VNC,2026-11-25 14:53,0.00,TS',
      'VNC,2026-11-25 15:53,0.00,TS',
    ].join('\n');
    const mixedObs = w.parseObs(localDryFallbackStormCsv, '2026-11-25');
    // Hour 14: SRQ reported dry -> Sarasota stays dry; Hour 15: SRQ has no report -> falls back to VNC thunder.
    expect(w.tallyHours(mixedObs, ['SRQ', 'VNC'], [14])).toEqual({ wet_hours: 0, inches: 0, missing: 0 });
    expect(w.tallyHours(mixedObs, ['SRQ', 'VNC'], [15])).toEqual({ wet_hours: 1, inches: 0, missing: 0 });
  });

  test('includeSpeci adds report_type=4 with its own cache slot, and liveRainAt detects heavy rain and thunder', async () => {
    const fetchFn = jest.fn(async () => ({ ok: true, text: async () => CSV }));
    const noSleep = { sleep: jest.fn(async () => {}), paceMs: 0 };
    await w.fetchHourlyObs('2026-11-25', { fetchFn, ...noSleep, includeSpeci: false });
    await w.fetchHourlyObs('2026-11-25', { fetchFn, ...noSleep, includeSpeci: true });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0][0]).toMatch(/report_type=3$/);
    expect(fetchFn.mock.calls[1][0]).toMatch(/report_type=3&report_type=4$/);

    const stormObs = { SRQ: { 8: 0.06, 9: 0.50 }, _thunder: { SRQ: { 9: true } } };
    expect(w.liveRainAt(stormObs, ZONE_COORDS.sarasota, 9)).toEqual({ wet: true, inches: 0.56, thunder: true, station: 'SRQ' });
    const dryObs = { SRQ: { 8: 0.00, 9: 0.01 } };
    expect(w.liveRainAt(dryObs, ZONE_COORDS.sarasota, 9)).toEqual({ wet: false, inches: 0.01, thunder: false, station: 'SRQ' });
  });
});
