const {
  eventTypeFromPayload,
  extractImei,
  normalizeTripMetricsPayload,
  pointFromPayload,
  tripEndTime,
  tripIdentity,
  webhookDedupeKey,
} = require('../services/bouncie-payload');

describe('Bouncie payload normalization', () => {
  test('normalizes official event names to internal routing names', () => {
    expect(eventTypeFromPayload({ eventType: 'tripData' })).toBe('trip-data');
    expect(eventTypeFromPayload({ eventType: 'tripMetrics' })).toBe('trip-metrics');
    expect(eventTypeFromPayload({ eventType: 'tripStart' })).toBe('trip-start');
    expect(eventTypeFromPayload({ eventType: 'tripEnd' })).toBe('trip-end');
    expect(eventTypeFromPayload({ eventType: 'userGeozone' })).toBe('userGeozone');
  });

  test('extracts IMEI from official top-level payloads', () => {
    expect(extractImei({ eventType: 'tripData', imei: '123456789012345', data: [] })).toBe('123456789012345');
  });

  test('picks latest official tripData gps sample', () => {
    expect(pointFromPayload({
      eventType: 'tripData',
      imei: 'imei-1',
      data: [
        {
          timestamp: '2026-05-05T12:00:00.000Z',
          speed: 4,
          gps: { lat: 27.1, lon: -82.1, heading: 45 },
        },
        {
          timestamp: '2026-05-05T12:01:00.000Z',
          speed: 22,
          gps: { lat: 27.2, lon: -82.2, heading: 90 },
        },
      ],
    }, 'trip-data')).toEqual({
      lat: 27.2,
      lng: -82.2,
      heading: 90,
      speed_mph: 22,
      ignition: null,
      reported_at: '2026-05-05T12:01:00.000Z',
    });
  });

  test('normalizes official tripMetrics miles and seconds', () => {
    expect(normalizeTripMetricsPayload({
      eventType: 'tripMetrics',
      imei: 'imei-1',
      transactionId: 'txn-1',
      metrics: {
        timestamp: '2026-05-05T12:30:00.000Z',
        tripTime: 1800,
        tripDistance: 12.5,
        totalIdlingTime: 300,
        maxSpeed: 65,
        averageDriveSpeed: 35.5,
        hardBrakingCounts: 2,
        hardAccelerationCounts: 1,
      },
    })).toEqual({
      eventType: 'tripCompleted',
      imei: 'imei-1',
      data: expect.objectContaining({
        transactionId: 'txn-1',
        distanceMiles: 12.5,
        distance: expect.closeTo(20116.8, 1),
        duration: 1800,
        idleTime: 300,
        hardBrakes: 2,
        hardAccelerations: 1,
      }),
    });
  });

  test('scopes webhook dedupe keys by receiver namespace', () => {
    const payload = {
      eventType: 'tripData',
      imei: 'imei-1',
      transactionId: 'txn-1',
      data: [{ timestamp: '2026-05-05T12:00:00.000Z', gps: { lat: 27.1, lon: -82.1 } }],
    };

    expect(webhookDedupeKey(payload, 'trip-data', 'bouncie-mileage-geofence'))
      .not.toBe(webhookDedupeKey(payload, 'trip-data', 'bouncie-live-tracking'));
    expect(webhookDedupeKey(payload, 'trip-data', 'bouncie-live-tracking'))
      .toBe(webhookDedupeKey(payload, 'trip-data', 'bouncie-live-tracking'));
  });

  test('reads the trip identity from the same fields the dedupe key uses', () => {
    expect(tripIdentity({ transactionId: 'txn-1' })).toBe('txn-1');
    expect(tripIdentity({ transaction_id: 'txn-2' })).toBe('txn-2');
    expect(tripIdentity({ tripId: 'trip-3' })).toBe('trip-3');
    expect(tripIdentity({ trip_id: 4 })).toBe('4');
    expect(tripIdentity({ transactionId: '', tripId: 'trip-5' })).toBe('trip-5');
    expect(tripIdentity({ eventType: 'tripStart', imei: 'imei-1' })).toBeNull();
    expect(tripIdentity()).toBeNull();
  });
  test('a trip-end reads its end point and never its departure point', () => {
    const payload = {
      eventType: 'tripEnd',
      start: { lat: 27.1, lon: -82.1, timestamp: '2026-11-25T12:00:00.000Z' },
      end: { lat: 27.5, lon: -82.5, timestamp: '2026-11-25T12:20:00.000Z' },
    };
    expect(pointFromPayload(payload, 'trip-end')).toMatchObject({ lat: 27.5, lng: -82.5, reported_at: '2026-11-25T12:20:00.000Z' });
    expect(pointFromPayload({ eventType: 'tripEnd', start: payload.start, end: { timestamp: 'x' } }, 'trip-end')).toBeNull();
    expect(pointFromPayload({ eventType: 'tripEnd', location: { lat: 26.9, lon: -82.0 }, end: payload.end }, 'trip-end')).toMatchObject({ lat: 27.5, lng: -82.5 });
    expect(pointFromPayload({ eventType: 'tripEnd', location: { lat: 26.9, lon: -82.0 }, end: { timestamp: 'x' } }, 'trip-end')).toBeNull();
    expect(pointFromPayload({ eventType: 'tripEnd', lat: 26.9, lon: -82.0, gps: { lat: 26.9, lon: -82.0 } }, 'trip-end')).toBeNull();
    expect(pointFromPayload({ eventType: 'tripEnd', ts: '2026-11-25T12:21:00.000Z', location: { lat: 26.9, lon: -82.0 }, end: { lat: 27.5, lon: -82.5 } }, 'trip-end'))
      .toMatchObject({ lat: 27.5, reported_at: '2026-11-25T12:21:00.000Z' });
    // The only time belongs to another location sample: the trip-end has no time of its own.
    expect(pointFromPayload({ eventType: 'tripEnd', end: { lat: 27.5, lon: -82.5 }, location: { lat: 26.9, lon: -82.0, timestamp: '2026-11-25T12:22:00.000Z' } }, 'trip-end'))
      .toBeNull();
    expect(pointFromPayload({ eventType: 'tripEnd', end: { ts: 'x' }, disconnect: { lat: 27.2, lon: -82.2, timestamp: 'y' } }, 'trip-end')).toBeNull();
    expect(tripEndTime({ ts: '2026-11-25T12:23:00.000Z', start: { lat: 1, lon: 1 } })).toBe('2026-11-25T12:23:00.000Z');
    expect(tripEndTime({ end: { timestamp: 'not-a-date' }, timestamp: '2026-11-25T12:26:00.000Z' })).toBe('2026-11-25T12:26:00.000Z');
    expect(pointFromPayload({ eventType: 'tripEnd', timestamp: '2026-11-25T12:26:00.000Z', end: { lat: 27.5, lon: -82.5, timestamp: 'bad' } }, 'trip-end'))
      .toMatchObject({ lat: 27.5, reported_at: '2026-11-25T12:26:00.000Z' });
    expect(tripEndTime({ end: { lat: 27.5, lon: -82.5 }, gps: { ts: '2026-11-25T12:24:00.000Z' }, location: { ts: '2026-11-25T12:24:00.000Z' } })).toBeNull();
    expect(tripEndTime({ end: { gps: { lat: 1, lon: 1, ts: '2026-11-25T12:25:00.000Z' } } })).toBe('2026-11-25T12:25:00.000Z');
    expect(pointFromPayload({ eventType: 'tripEnd', connect: { lat: 27.1, lon: -82.1 } }, 'trip-end')).toBeNull();
    expect(pointFromPayload({ eventType: 'tripEnd', end: { timestamp: 'x' } }, 'trip-end')).toBeNull();
  });

  describe('derived speed for blank-speed tripData batches', () => {
    test('derives near-zero speed when Bouncie omits speed on consecutive stopped points', () => {
      const point = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:35.000Z', speed: 5.6, gps: { lat: 27.45010, lon: -82.41000, heading: 270 } },
          { timestamp: '2026-11-28T18:38:40.000Z', gps: { lat: 27.45000, lon: -82.41000, heading: 265 } },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.449994, lon: -82.410001, heading: 265 } },
        ],
      }, 'trip-data');

      expect(point).toMatchObject({
        lat: 27.449994,
        lng: -82.410001,
        reported_at: '2026-11-28T18:38:45.000Z',
      });
      expect(point.speed_mph).toBeGreaterThanOrEqual(0);
      expect(point.speed_mph).toBeLessThan(1);
    });

    test('derives high speed and never guesses stopped when a vehicle is moving fast without speed', () => {
      // ~0.0009 deg lat ≈ 100 m in 5 s ≈ 44.7 mph
      const point = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:40.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4509, lon: -82.4100 } },
        ],
      }, 'trip-data');

      expect(point.speed_mph).toBeGreaterThan(40);
      expect(point.speed_mph).toBeLessThan(50);
    });

    test('leaves speed_mph null on a single-sample packet, out-of-window gap, or frozen GPS after highway speed', () => {
      const single = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [{ timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4500, lon: -82.4100 } }],
      }, 'trip-data');
      expect(single.speed_mph).toBeNull();

      const tooOldGap = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:37:00.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
        ],
      }, 'trip-data');
      expect(tooOldGap.speed_mph).toBeNull();

      const tooShortGap = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:44.500Z', gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
        ],
      }, 'trip-data');
      expect(tooShortGap.speed_mph).toBeNull();

      const frozenGps = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:40.000Z', speed: 42, gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
        ],
      }, 'trip-data');
      expect(frozenGps.speed_mph).toBeNull();
    });

    test('skips intermediate non-GPS samples when finding the prior GPS point and preserves explicit speed', () => {
      const skipped = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:35.000Z', speed: 4, gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:40.000Z', fuelLevelInput: 50 },
          { timestamp: '2026-11-28T18:38:45.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
        ],
      }, 'trip-data');
      expect(skipped.speed_mph).toBe(0);

      const explicit = pointFromPayload({
        eventType: 'tripData',
        imei: 'imei-1',
        data: [
          { timestamp: '2026-11-28T18:38:40.000Z', gps: { lat: 27.4500, lon: -82.4100 } },
          { timestamp: '2026-11-28T18:38:45.000Z', speed: 14, gps: { lat: 27.4500, lon: -82.4100 } },
        ],
      }, 'trip-data');
      expect(explicit.speed_mph).toBe(14);
    });
  });
});
