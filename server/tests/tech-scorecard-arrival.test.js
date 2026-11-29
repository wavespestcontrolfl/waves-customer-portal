const {
  TechArrivalScoreError,
  evaluateArrivalStops,
  readArrivalOnTime,
} = require('../services/tech-scorecard-arrival');

const TECH_ID = '11111111-1111-4111-8111-111111111111';

function makeStop({
  day = '2027-03-01',
  routeOrder = 1,
  toldIso = '2027-03-01T13:00:00.000Z', // 8:00 AM EST
  arrivedIso = '2027-03-01T13:30:00.000Z', // 8:30 AM EST (inside 2h window)
  onSiteMin = 25,
  extra = {},
} = {}) {
  return {
    scheduled_date: day,
    route_order: routeOrder,
    rendered_slot_ms: String(Date.parse(toldIso)),
    told_sent_at: '2027-02-28T15:00:00.000Z',
    gps_arrived_at: arrivedIso,
    gps_on_site_minutes: onSiteMin,
    arrived_at: null,
    weather_advisory: null,
    office_move_approved_for: null,
    last_auto_dispatch_at: null,
    ...extra,
  };
}

describe('tech-scorecard-arrival', () => {
  describe('evaluateArrivalStops', () => {
    test('awards 100 when first stops are on time and >= 95% of all stops are inside 2h window', () => {
      // 20 stops across 2 days: 19 on time (95%), 1 late (not first stop) -> full 100
      const stops = [];
      for (let i = 1; i <= 10; i += 1) {
        stops.push(makeStop({ day: '2027-03-01', routeOrder: i }));
        stops.push(makeStop({
          day: '2027-03-02',
          routeOrder: i,
          arrivedIso: i === 10 ? '2027-03-01T16:00:00.000Z' : '2027-03-01T14:59:00.000Z',
        }));
      }
      const res = evaluateArrivalStops(stops);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);
      expect(res.firstStopScore).toBe(100);
      expect(res.allStopsScore).toBe(100);
      expect(res.measuredStops).toBe(20);
      expect(res.onTimeStops).toBe(19);
    });

    test('penalizes late first stop and scales all-stops below 95%', () => {
      // Day 1: 2 stops, first stop late (3h after told), second on time
      // Day 2: 2 stops, both on time
      // First stop: 1/2 = 50% -> 25.00 pts
      // All stops: 3/4 = 75% -> (75/95)*50 = 39.47 pts -> total 64.47
      const stops = [
        makeStop({ day: '2027-03-01', routeOrder: 1, arrivedIso: '2027-03-01T16:00:00.000Z' }),
        makeStop({ day: '2027-03-01', routeOrder: 2, arrivedIso: '2027-03-01T14:00:00.000Z' }),
        makeStop({ day: '2027-03-02', routeOrder: 1, arrivedIso: '2027-03-01T13:15:00.000Z' }),
        makeStop({ day: '2027-03-02', routeOrder: 2, arrivedIso: '2027-03-01T14:30:00.000Z' }),
      ];
      const res = evaluateArrivalStops(stops);
      expect(res.status).toBe('scored');
      expect(res.firstStopOnTimeDays).toBe(1);
      expect(res.workedDays).toBe(2);
      expect(res.firstStopScore).toBe(50);
      expect(res.score).toBe(64.47);
    });

    test('excludes rain days, office-moved stops, and GPS gaps without penalizing the tech', () => {
      const stops = [
        makeStop({ day: '2027-03-01', routeOrder: 1 }), // on time
        makeStop({
          day: '2027-03-02',
          routeOrder: 1,
          arrivedIso: '2027-03-01T18:00:00.000Z',
          extra: { weather_advisory: 'Heavy rain expected' },
        }),
        makeStop({
          day: '2027-03-03',
          routeOrder: 1,
          arrivedIso: '2027-03-01T18:00:00.000Z',
          extra: { office_move_approved_for: '2027-03-03' },
        }),
        makeStop({
          day: '2027-03-04',
          routeOrder: 1,
          arrivedIso: null,
          extra: { arrived_at: null },
        }),
        makeStop({
          day: '2027-03-05',
          routeOrder: 1,
          arrivedIso: '2027-03-01T18:00:00.000Z',
          onSiteMin: 5, // short stop diagnostic still counted
        }),
      ];
      const res = evaluateArrivalStops(stops, { rainDays: ['2027-03-05'] });
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);
      expect(res.measuredStops).toBe(1);
      expect(res.excluded).toEqual({
        rain_day: 2,
        office_moved: 1,
        gps_gap: 1,
        missing_told_window: 0,
      });
      expect(res.shortStopCount).toBe(1);
    });

    test('parses ET window_start fallback correctly and enforces lower bound on all-stops compliance', () => {
      // Stop 1: fallback to scheduled_date + window_start ('08:00:00' EST = 13:00Z), arrived 8:30 AM EST (13:30Z) -> on time
      const fallbackStop = makeStop({
        day: '2027-03-01',
        routeOrder: 1,
        arrivedIso: '2027-03-01T13:30:00.000Z',
        extra: { rendered_slot_ms: null, window_start: '08:00:00' },
      });
      const fallbackRes = evaluateArrivalStops([fallbackStop]);
      expect(fallbackRes.status).toBe('scored');
      expect(fallbackRes.score).toBe(100);

      // Stop 2: arrives 2 hours EARLY (11:00Z for 13:00Z-15:00Z window) -> first stop passes, all-stops fails lower bound
      const earlyStop = makeStop({
        day: '2027-03-02',
        routeOrder: 1,
        toldIso: '2027-03-02T13:00:00.000Z',
        arrivedIso: '2027-03-02T11:00:00.000Z',
      });
      const earlyRes = evaluateArrivalStops([earlyStop]);
      expect(earlyRes.firstStopScore).toBe(100);
      expect(earlyRes.allStopsScore).toBe(0);
      expect(earlyRes.score).toBe(50);

      // Stop 3: superseding day-only notice (told_window_unknown: true) excludes the stop rather than reviving window_start
      const withdrawnStop = makeStop({
        day: '2027-03-03',
        routeOrder: 1,
        arrivedIso: '2027-03-03T18:00:00.000Z',
        extra: { rendered_slot_ms: null, window_start: '08:00:00', told_window_unknown: true },
      });
      const withdrawnRes = evaluateArrivalStops([withdrawnStop]);
      expect(withdrawnRes.status).toBe('low_volume');
      expect(withdrawnRes.excluded.missing_told_window).toBe(1);

      // Day 1: stop 1 excluded (GPS gap), stop 2 late; Day 2: stop 1 on time -> stop 2 is NOT promoted to first stop
      const gapFirstStop = [
        makeStop({ day: '2027-03-04', routeOrder: 1, arrivedIso: null, extra: { arrived_at: null } }),
        makeStop({ day: '2027-03-04', routeOrder: 2, toldIso: '2027-03-04T13:00:00.000Z', arrivedIso: '2027-03-04T16:30:00.000Z' }),
        makeStop({ day: '2027-03-05', routeOrder: 1, toldIso: '2027-03-05T13:00:00.000Z', arrivedIso: '2027-03-05T13:20:00.000Z' }),
      ];
      const gapRes = evaluateArrivalStops(gapFirstStop);
      expect(gapRes.workedDays).toBe(1);
      expect(gapRes.firstStopOnTimeDays).toBe(1);
      expect(gapRes.firstStopScore).toBe(100);
      expect(gapRes.measuredStops).toBe(2);
      expect(gapRes.onTimeStops).toBe(1);
    });

    test('returns low_volume when no measurable stops exist', () => {
      const res = evaluateArrivalStops([]);
      expect(res.status).toBe('low_volume');
      expect(res.score).toBeNull();
    });
  });

  describe('readArrivalOnTime', () => {
    test('reads stops from DB and validates technician/window', async () => {
      const mockConn = {
        raw: jest.fn().mockResolvedValueOnce({
          rows: [makeStop({ day: '2027-03-01', routeOrder: 1 })],
        }),
      };
      const res = await readArrivalOnTime(TECH_ID, { from: '2027-03-01', to: '2027-03-31' }, {}, mockConn);
      expect(res.status).toBe('scored');
      expect(res.score).toBe(100);

      await expect(readArrivalOnTime('bad-id', { from: '2027-03-01', to: '2027-03-31' }))
        .rejects.toThrow(TechArrivalScoreError);
      await expect(readArrivalOnTime(TECH_ID, { from: '2027-04-01', to: '2027-03-31' }))
        .rejects.toThrow(TechArrivalScoreError);
    });
  });
});
