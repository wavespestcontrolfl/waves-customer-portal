// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/fawn-weather', () => ({ getCurrent: jest.fn().mockResolvedValue({ station: 'unavailable' }) }));
jest.mock('../services/weather-forecast', () => {
  const actual = jest.requireActual('../services/weather-forecast');
  return {
    getHourlyRainOutlook: jest.fn().mockResolvedValue(null),
    getNwsActiveAlerts: jest.fn().mockResolvedValue([]),
    alertOverlapsWindow: actual.alertOverlapsWindow,
  };
});

jest.mock('../services/push-notifications', () => ({ sendToAdminUser: jest.fn().mockResolvedValue({ sent: 1 }) }));

jest.mock('../services/job-card', () => ({ visitDryNeed: jest.fn().mockResolvedValue(null) }));

const db = require('../models/db');
const { visitDryNeed } = require('../services/job-card');
const PushService = require('../services/push-notifications');
const { getHourlyRainOutlook, getNwsActiveAlerts } = require('../services/weather-forecast');
const StormWatch = require('../services/storm-watch');

// 2026-06-11T16:00:00Z = 12:00 PM ET — mid-service-day.
const NOON_ET = new Date('2026-06-11T16:00:00Z');
// 2026-06-12T03:00:00Z = 11:00 PM ET Jun 11 — outside service hours.
const NIGHT_ET = new Date('2026-06-12T03:00:00Z');

function stop(overrides = {}) {
  return {
    id: 'svc-1',
    technician_id: 'tech-1',
    customer_id: 'cust-1',
    service_type: 'Quarterly Pest Control',
    status: 'confirmed',
    window_start: '13:30',
    window_end: '15:30',
    customer_latitude: 27.1,
    customer_longitude: -82.45,
    customer_city: 'Venice',
    ...overrides,
  };
}

function hourlyAt(chance, when = NOON_ET) {
  return [{ startTime: new Date(when.getTime() + 30 * 60 * 1000).toISOString(), rainChance: chance, shortForecast: 'Thunderstorms' }];
}

// db(table) dispatcher: scheduled_services list query (thenable select),
// tech_notifications dedupe lookup + insert. `alertedTechIds` simulates
// which technicians already received an alert today — the dedupe lookup
// resolves a row only when the queried technician_id is in the set.
// A second scheduled_services read is the visit-member lookup (rain-fit outdoorStopRows):
// the grouped stops themselves plus `outside` members the list did not carry, or an error.
function wireDb({ role = 'technician', stops = [], alertedTechIds = [], toldSevere = [], advisoryRows = [], addOns = [], outside = [], membersError = null } = {}) {
  const notifInsert = jest.fn().mockResolvedValue();
  const dedupeWhere = jest.fn();
  const whereIn = jest.fn().mockReturnThis();
  let stopReads = 0;
  db.mockImplementation((table) => {
    if (table === 'scheduled_services') {
      stopReads += 1;
      const isMemberRead = stopReads > 1;
      const builder = {
        where: jest.fn().mockReturnThis(),
        whereIn,
        whereNotNull: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        select: jest.fn(() => {
          if (!isMemberRead) return Promise.resolve(stops);
          return membersError ? Promise.reject(membersError) : Promise.resolve([...stops.filter((r) => r.visit_id), ...outside]);
        }),
      };
      return builder;
    }
    if (table === 'tech_notifications') {
      let queriedTechId = null;
      let queriedType = null;
      const builder = {
        where: jest.fn((args) => {
          dedupeWhere(args);
          if (args && typeof args === 'object') {
            queriedTechId = args.technician_id;
            queriedType = args.type;
          }
          return builder;
        }),
        whereRaw: jest.fn().mockReturnThis(),
        first: jest.fn(async () => (alertedTechIds.includes(queriedTechId) ? { id: 'n-1' } : undefined)),
        select: jest.fn(async () => (queriedType === 'weather_safety_advisory' ? advisoryRows
          : alertedTechIds.includes(queriedTechId) ? [{ payload: JSON.stringify({ job_id: 'an-earlier-stop', severe_alerts: toldSevere }) }] : [])),
        insert: notifInsert,
      };
      return builder;
    }
    if (table === 'scheduled_service_addons') {
      return { whereIn: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue(addOns) };
    }
    if (table === 'technicians') return { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ role }) };
    throw new Error(`Unexpected db('${table}') call`);
  });
  return { notifInsert, dedupeWhere, whereIn };
}

describe('storm-watch sweep', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a storm card also rings the technician once; the owner gets the card and no banner (owner 2026-12-21)', async () => {
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(70));
    const own = wireDb({ role: 'admin', stops: [stop()] });
    await StormWatch.sweep(NOON_ET);
    expect(own.notifInsert).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    const { notifInsert } = wireDb({ stops: [stop()] });
    await StormWatch.sweep(NOON_ET);
    const { message } = notifInsert.mock.calls[0][0];
    expect(PushService.sendToAdminUser.mock.calls).toEqual([['tech-1', {
      title: 'Storm near your next stop', techAlert: 'tech_storm', body: message, url: '/admin/dispatch?tab=schedule&notices=1', tag: 'storm_watch_alert:svc-1', expiresAt: expect.any(String),
    }]]);
    // A phone that was off never gets an old forecast: the banner lives two hours.
    const lifeMin = (Date.parse(PushService.sendToAdminUser.mock.calls[0][1].expiresAt) - Date.now()) / 60000;
    expect(lifeMin).toBeGreaterThan(119);
    expect(lifeMin).toBeLessThanOrEqual(120);
    expect(message).toBe('70% chance of storms near your 1:30 PM Venice stop.');
  });

  test('technician alerts off: the office is told once per storm, and nobody\'s phone rings', async () => {
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(true);
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(70));
    db.transaction = (save) => save(db);
    const { notifInsert } = wireDb({ stops: [stop({ first_name: 'Dana', last_name: 'Placeholder' })] });
    await StormWatch.sweep(NOON_ET);
    const [[told]] = tell.mock.calls;
    tell.mockRestore();
    process.env.GATE_TECH_ALERTS = 'true';
    expect(notifInsert).toHaveBeenCalledTimes(1);
    expect(PushService.sendToAdminUser).not.toHaveBeenCalled();
    expect(told).toMatchObject({ technicianId: 'tech-1', customer: 'Dana Placeholder', banner: false });
    expect([told.say('Dana Placeholder', 'Terry'), told.why('Terry')]).toEqual(['storm near Dana Placeholder', "Terry's route, 70% chance of storms near the 1:30 PM Venice stop."]);
  });

  test('technician alerts off: an office notification that was not saved leaves no card, so the next sweep tells it', async () => {
    delete process.env.GATE_TECH_ALERTS;
    const tell = jest.spyOn(require('../services/tech-alerts'), 'tellOffice').mockResolvedValue(false);
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(70));
    db.transaction = (save) => save(db);
    const { notifInsert } = wireDb({ stops: [stop()] });
    await StormWatch.sweep(NOON_ET);
    tell.mockRestore();
    process.env.GATE_TECH_ALERTS = 'true';
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('outside ET service hours the sweep is a no-op', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });

    const result = await StormWatch.sweep(NIGHT_ET);

    expect(result).toEqual({ skipped: true, reason: 'outside_service_hours' });
    expect(getHourlyRainOutlook).not.toHaveBeenCalled();
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('probes the CUSTOMER coordinates and alerts when the threshold is crossed', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(70));

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 1 });
    // Customer lat/lng — never a tech or office location.
    expect(getHourlyRainOutlook).toHaveBeenCalledWith(27.1, -82.45);

    const row = notifInsert.mock.calls[0][0];
    expect(row.technician_id).toBe('tech-1');
    expect(row.type).toBe('storm_watch_alert');
    expect(row.message).toContain('70% chance of storms');
    expect(row.message).toContain('1:30 PM');
    expect(row.message).toContain('Venice');
    const payload = JSON.parse(row.payload);
    expect(payload).toMatchObject({ job_id: 'svc-1', rain_chance: 70, city: 'Venice' });
  });

  test('below the threshold no alert fires', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(40));

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('one alert per storm per tech: another stop under the same storm stays quiet', async () => {
    const { notifInsert, dedupeWhere } = wireDb({ stops: [stop()], alertedTechIds: ['tech-1'] });
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
    // Dedupe is scoped to the CURRENT technician.
    expect(dedupeWhere).toHaveBeenCalledWith(expect.objectContaining({ technician_id: 'tech-1' }));
  });

  test('a severe warning this tech has not heard about rings through the quiet, once', async () => {
    const until = new Date(NOON_ET.getTime() + 3600000).toISOString();
    getNwsActiveAlerts.mockResolvedValue([{ event: 'Tornado Warning', moveTrigger: true, category: 'severe', onset: NOON_ET.toISOString(), ends: until, expires: until }]);
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));
    const heard = wireDb({ stops: [stop()], alertedTechIds: ['tech-1'] });
    await StormWatch.sweep(NOON_ET);
    expect(heard.notifInsert).toHaveBeenCalledTimes(1);
    const again = wireDb({ stops: [stop()], alertedTechIds: ['tech-1'], toldSevere: ['Tornado Warning'] });
    await StormWatch.sweep(NOON_ET);
    expect(again.notifInsert).not.toHaveBeenCalled();
    getNwsActiveAlerts.mockResolvedValue([]);
  });

  test('a reassigned job still alerts the new tech even though the old tech was already pinged', async () => {
    // Job moved tech-1 → tech-2 after tech-1 got this morning's alert.
    const { notifInsert } = wireDb({
      stops: [stop({ technician_id: 'tech-2' })],
      alertedTechIds: ['tech-1'],
    });
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(80));

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 1 });
    expect(notifInsert).toHaveBeenCalledWith(expect.objectContaining({ technician_id: 'tech-2' }));
  });

  test('ungeocoded customers are skipped without probing NWS', async () => {
    const { notifInsert } = wireDb({
      stops: [stop({ customer_latitude: null, customer_longitude: null })],
    });

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 0 });
    expect(getHourlyRainOutlook).not.toHaveBeenCalled();
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('stops outside the look-ahead window are filtered out', async () => {
    // 17:00 start is 5h past noon — beyond the 150-minute look-ahead.
    const { notifInsert } = wireDb({ stops: [stop({ window_start: '17:00', window_end: '19:00' })] });
    getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 0, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('NWS unavailable → fail-open, no alert, no crash', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue(null);

    const result = await StormWatch.sweep(NOON_ET);

    expect(result).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  describe('rain-OK stops (no gate, tech-facing)', () => {
    const okStop = (overrides = {}) => stop({ id: 'svc-ok', service_type: 'Rodent Trapping', service_key_snapshot: 'rodent_trapping', visit_id: null, ...overrides });

    test('a stop whose services are all rain-OK gets no probe and no alert', async () => {
      const { notifInsert } = wireDb({ stops: [okStop()] });
      getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

      const result = await StormWatch.sweep(NOON_ET);

      expect(result).toEqual({ checked: 0, alerted: 0 });
      expect(getHourlyRainOutlook).not.toHaveBeenCalled();
      expect(notifInsert).not.toHaveBeenCalled();
    });

    test('an outdoor stop beside it still alerts', async () => {
      const { notifInsert } = wireDb({ stops: [okStop(), stop({ id: 'svc-spray', service_key_snapshot: 'pest_control_quarterly', visit_id: null })] });
      getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

      const result = await StormWatch.sweep(NOON_ET);

      expect(result).toEqual({ checked: 1, alerted: 1 });
      expect(JSON.parse(notifInsert.mock.calls[0][0].payload).job_id).toBe('svc-spray');
    });

    test('a grouped stop with one outdoor member keeps every member; an outdoor add-on keeps its stop', async () => {
      wireDb({
        stops: [
          okStop({ id: 'svc-a', visit_id: 'v1' }),
          stop({ id: 'svc-b', service_key_snapshot: 'pest_control_quarterly', visit_id: 'v1' }),
          okStop({ id: 'svc-c', visit_id: null }),
        ],
        addOns: [{ scheduled_service_id: 'svc-c', service_name: 'Perimeter Spray', service_key_snapshot: 'pest_control_quarterly' }],
      });
      getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

      const result = await StormWatch.sweep(NOON_ET);

      expect(result).toEqual({ checked: 3, alerted: 3 });
    });

    test('a rain-OK stop whose visit has an outdoor member outside the list keeps its nudge; an all-rain-OK visit does not', async () => {
      const { notifInsert } = wireDb({
        stops: [okStop({ id: 'svc-a', visit_id: 'v1' }), okStop({ id: 'svc-b', visit_id: 'v2' })],
        outside: [
          stop({ id: 'svc-x', service_key_snapshot: 'pest_control_quarterly', visit_id: 'v1' }),
          okStop({ id: 'svc-y', visit_id: 'v2', service_key_snapshot: 'wdo_inspection' }),
        ],
      });
      getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

      const result = await StormWatch.sweep(NOON_ET);

      expect(result).toEqual({ checked: 1, alerted: 1 });
      expect(JSON.parse(notifInsert.mock.calls[0][0].payload).job_id).toBe('svc-a');
    });

    test('a failed visit-member read keeps every nudge', async () => {
      wireDb({ stops: [okStop({ id: 'svc-a', visit_id: 'v1' })], membersError: new Error('boom') });
      getHourlyRainOutlook.mockResolvedValue(hourlyAt(90));

      const result = await StormWatch.sweep(NOON_ET);

      expect(result).toEqual({ checked: 1, alerted: 1 });
    });

    test('a customer reschedule request (status rescheduled, stale window) is not nudged', async () => {
      const { whereIn } = wireDb({ stops: [] });

      await StormWatch.sweep(NOON_ET);

      const statuses = whereIn.mock.calls.find(([col]) => col === 'scheduled_services.status')[1];
      expect(statuses).toEqual(['pending', 'confirmed', 'en_route']);
    });
  });

  test('peakRainChance only counts hours inside the 2h horizon', () => {
    const now = NOON_ET;
    const hours = [
      { startTime: new Date(now.getTime() - 2 * 3600_000).toISOString(), rainChance: 95 }, // past
      { startTime: new Date(now.getTime() + 30 * 60_000).toISOString(), rainChance: 55 },  // inside
      { startTime: new Date(now.getTime() + 5 * 3600_000).toISOString(), rainChance: 99 }, // beyond
    ];
    expect(StormWatch._test.peakRainChance(hours, now)).toBe(55);
    expect(StormWatch._test.peakRainChance(null, now)).toBeNull();
  });

  test('thunder at 50% (hasThunder: true) and active NWS Tropical Storm / Severe Thunderstorm alerts trigger storm_watch_alert', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{ startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(), rainChance: 50, hasThunder: true, shortForecast: 'Thunderstorms' }]);
    getNwsActiveAlerts.mockResolvedValue([]);

    const thunderRes = await StormWatch.sweep(NOON_ET);
    expect(thunderRes).toEqual({ checked: 1, alerted: 1 });
    expect(notifInsert.mock.calls[0][0].type).toBe('storm_watch_alert');
    expect(notifInsert.mock.calls[0][0].message).toContain('Thunderstorms (50%)');

    jest.clearAllMocks();
    const { notifInsert: notifInsert2 } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{ startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(), rainChance: 20, hasThunder: false }]);
    getNwsActiveAlerts.mockResolvedValue([{
      event: 'Tropical Storm Warning', category: 'tropical_storm', moveTrigger: true,
      onset: new Date(NOON_ET.getTime() - 3600_000).toISOString(), expires: new Date(NOON_ET.getTime() + 4 * 3600_000).toISOString(),
    }]);

    const tropicalRes = await StormWatch.sweep(NOON_ET);
    expect(tropicalRes).toEqual({ checked: 1, alerted: 1 });
    expect(notifInsert2.mock.calls[0][0].type).toBe('storm_watch_alert');
    expect(notifInsert2.mock.calls[0][0].message).toContain('Tropical Storm Warning');
  });

  test('NWS Heat Advisory / Wind Advisory emits weather_safety_advisory only — never a rain-out storm_watch_alert (owner 2026-11-26)', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{ startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(), rainChance: 10, hasThunder: false }]);
    getNwsActiveAlerts.mockResolvedValue([{
      event: 'Heat Advisory', category: 'heat_advisory', moveTrigger: false,
      onset: new Date(NOON_ET.getTime() - 3600_000).toISOString(), expires: new Date(NOON_ET.getTime() + 4 * 3600_000).toISOString(),
    }]);

    const res = await StormWatch.sweep(NOON_ET);
    expect(res).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(notifInsert).toHaveBeenCalledTimes(1);
    expect(notifInsert.mock.calls[0][0].type).toBe('weather_safety_advisory');
    expect(notifInsert.mock.calls[0][0].message).toContain('Heat Advisory');
    expect(notifInsert.mock.calls[0][0].message).toContain('Your schedule does not change.');
  });

  test('hourly wind gusts >= 30 mph and FAWN ground-truth fallback emit alert-only weather_safety_advisory', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{
      startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(),
      rainChance: 15, hasThunder: false, windMph: 18, windGustMph: 34,
    }]);
    getNwsActiveAlerts.mockResolvedValue([]);

    const gustRes = await StormWatch.sweep(NOON_ET);
    expect(gustRes).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(notifInsert.mock.calls[0][0].type).toBe('weather_safety_advisory');
    expect(notifInsert.mock.calls[0][0].message).toContain('34 mph gusts');

    // When hourly forecast is unavailable, FAWN live station provides ground-truth heat/wind safety backup.
    jest.clearAllMocks();
    const { notifInsert: fawnInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue(null);
    getNwsActiveAlerts.mockResolvedValue([]);
    const readFawn = jest.fn().mockResolvedValue({ station: 'North Port', temp_f: 96, humidity_pct: 65, wind_mph: 10 });

    const fawnRes = await StormWatch.sweep(NOON_ET, { readFawn });
    expect(readFawn).toHaveBeenCalledTimes(1);
    expect(fawnRes).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(fawnInsert.mock.calls[0][0].type).toBe('weather_safety_advisory');
    expect(fawnInsert.mock.calls[0][0].message).toContain('North Port');
    expect(fawnInsert.mock.calls[0][0].message).toContain('Your schedule does not change.');
  });

  test('P1-8: thunder with null rainChance does not trigger a storm_watch_alert without an active severe NWS alert', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{
      startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(),
      rainChance: null, hasThunder: true, shortForecast: 'Thunderstorms',
    }]);
    getNwsActiveAlerts.mockResolvedValue([]);

    const res = await StormWatch.sweep(NOON_ET);
    expect(res).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('P1-7: multiple active advisories name every hazard, and a second hazard category arriving later notifies independently', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{ startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(), rainChance: 10, hasThunder: false }]);
    getNwsActiveAlerts.mockResolvedValue([
      { event: 'Heat Advisory', category: 'heat_advisory', moveTrigger: false, onset: new Date(NOON_ET.getTime() - 3600_000).toISOString(), expires: new Date(NOON_ET.getTime() + 4 * 3600_000).toISOString() },
      { event: 'Wind Advisory', category: 'wind_advisory', moveTrigger: false, onset: new Date(NOON_ET.getTime() - 3600_000).toISOString(), expires: new Date(NOON_ET.getTime() + 4 * 3600_000).toISOString() },
    ]);

    const both = await StormWatch.sweep(NOON_ET);
    expect(both).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(notifInsert.mock.calls[0][0].message).toContain('Heat Advisory & Wind Advisory');

    // Later sweep when Heat Advisory was already sent earlier today and Wind Advisory just arrived:
    jest.clearAllMocks();
    const { notifInsert: secondInsert } = wireDb({
      stops: [stop()],
      advisoryRows: [{ payload: JSON.stringify({ advisories: [{ event: 'Heat Advisory', category: 'heat_advisory' }] }) }],
    });
    const later = await StormWatch.sweep(NOON_ET);
    expect(later).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(secondInsert.mock.calls[0][0].message).toContain('Wind Advisory');
    expect(secondInsert.mock.calls[0][0].message).not.toContain('Heat Advisory');
  });

  test('P1-6: simultaneous storm nudge and Heat/Wind advisory both deliver in the same sweep without suppressing the safety card', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    getHourlyRainOutlook.mockResolvedValue([{
      startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(),
      rainChance: 80, hasThunder: true, shortForecast: 'Thunderstorms',
    }]);
    getNwsActiveAlerts.mockResolvedValue([{
      event: 'Heat Advisory', category: 'heat_advisory', moveTrigger: false,
      onset: new Date(NOON_ET.getTime() - 3600_000).toISOString(),
      expires: new Date(NOON_ET.getTime() + 4 * 3600_000).toISOString(),
    }]);

    const res = await StormWatch.sweep(NOON_ET);
    expect(res).toEqual({ checked: 1, alerted: 1, advisories: 1 });
    expect(notifInsert).toHaveBeenCalledTimes(2);
    expect(notifInsert.mock.calls.map((c) => c[0].type)).toEqual(['storm_watch_alert', 'weather_safety_advisory']);
    expect(notifInsert.mock.calls[1][0].message).toContain('Heat Advisory');
  });

  test('P1-6: nonempty hourly rows lacking temperature/wind readings still invoke FAWN ground-truth fallback', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    // Nonempty hourly array with rainChance only (no temperatureF/relativeHumidity/windMph).
    getHourlyRainOutlook.mockResolvedValue([{
      startTime: new Date(NOON_ET.getTime() + 30 * 60_000).toISOString(),
      rainChance: 10, hasThunder: false,
    }]);
    getNwsActiveAlerts.mockResolvedValue([]);
    const readFawn = jest.fn().mockResolvedValue({ station: 'North Port', temp_f: 96, humidity_pct: 65, wind_mph: 28 });

    const res = await StormWatch.sweep(NOON_ET, { readFawn });
    expect(readFawn).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ checked: 1, alerted: 0, advisories: 1 });
    expect(notifInsert.mock.calls[0][0].type).toBe('weather_safety_advisory');
    expect(notifInsert.mock.calls[0][0].message).toContain('High Heat');
    expect(notifInsert.mock.calls[0][0].message).toContain('High Wind');
  });
});

// Owner 2026-12-26: the alert looks up to 4 hours ahead, by the products on the visit.
describe('rain inside a product\'s dry time', () => {
  beforeEach(() => { jest.clearAllMocks(); getNwsActiveAlerts.mockResolvedValue([]); visitDryNeed.mockResolvedValue({ hours: 4, product: 'Demand CS' }); });
  const rainIn = (hoursAhead, rainChance = 70) => getHourlyRainOutlook.mockResolvedValue([0, 1, 2, 3, 4, 5].map((i) => ({
    startTime: new Date(NOON_ET.getTime() + i * 3600_000).toISOString(), rainChance: i === hoursAhead ? rainChance : 10, temperatureF: 80, relativeHumidity: 50, windMph: 5,
  })));

  test('rain 3 hours out alerts a visit whose product needs 4 dry hours, naming the hour and the product', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    rainIn(3);
    expect(await StormWatch.sweep(NOON_ET)).toEqual({ checked: 1, alerted: 1 });
    const row = notifInsert.mock.calls[0][0];
    expect(row).toMatchObject({ type: 'storm_watch_alert', message: '70% chance of rain at 3 PM near your 1:30 PM Venice stop. Demand CS needs 4 hours to dry.' });
    expect(JSON.parse(row.payload)).toMatchObject({ rain_chance: 70, has_thunder: false });
  });

  test.each([
    ['the products dry in 2 hours', 3, { hours: 2, product: 'Alpine WSG' }],
    ['nothing on the visit needs dry time', 3, null],
    ['the rain is past 4 hours, even for a 24-hour product', 4, { hours: 24, product: 'Blindside' }],
  ])('no alert when %s', async (_name, ahead, need) => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    visitDryNeed.mockResolvedValue(need);
    rainIn(ahead);
    expect(await StormWatch.sweep(NOON_ET)).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('no likely rain: the visit\'s products are never read', async () => {
    wireDb({ stops: [stop()] });
    rainIn(3, 55);
    await StormWatch.sweep(NOON_ET);
    expect(visitDryNeed).not.toHaveBeenCalled();
  });

  test('a failed product read sends nothing and does not stop the sweep', async () => {
    const { notifInsert } = wireDb({ stops: [stop()] });
    visitDryNeed.mockRejectedValue(new Error('catalog down'));
    rainIn(3);
    expect(await StormWatch.sweep(NOON_ET)).toEqual({ checked: 1, alerted: 0 });
    expect(notifInsert).not.toHaveBeenCalled();
  });

  test('a technician told in the last 4 hours is not told again', async () => {
    const { notifInsert } = wireDb({ stops: [stop()], alertedTechIds: ['tech-1'] });
    rainIn(3);
    await StormWatch.sweep(NOON_ET);
    expect(notifInsert).not.toHaveBeenCalled();
  });
});
