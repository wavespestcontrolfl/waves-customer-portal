jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(),
}));
jest.mock('../services/bouncie-mileage', () => ({
  processTripWebhook: jest.fn().mockResolvedValue({ id: 'trip-1' }),
}));
jest.mock('../services/tech-status', () => ({
  pingTechLocation: jest.fn(),
  readTechStatus: jest.fn(),
}));
jest.mock('../services/gps-arrival-detector', () => ({
  maybeMarkArrivedFromGps: jest.fn(),
}));
jest.mock('../services/truck-clock-in', () => ({
  maybeClockInFromTruck: jest.fn(),
}));
jest.mock('../services/bouncie-webhook-security', () => ({
  inspectBouncieWebhook: jest.fn(),
  stringifyBounciePayload: jest.fn((payload) => JSON.stringify(payload)),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const { pingTechLocation, readTechStatus } = require('../services/tech-status');
const gpsArrivalDetector = require('../services/gps-arrival-detector');
const truckClockIn = require('../services/truck-clock-in');
const { inspectBouncieWebhook } = require('../services/bouncie-webhook-security');
const router = require('../routes/webhooks-bouncie');

const TECH = { id: '00000000-0000-4000-8000-000000000001', name: 'Tech Alpha', bouncie_imei: 'imei-1', active: true };
const TECH_STATUS = { tech_id: TECH.id, current_job_id: 'svc-1', lat: 27.3, lng: -82.5 };
const PAYLOAD = {
  eventType: 'tripData',
  imei: 'imei-1',
  data: [{ timestamp: '2026-10-25T13:00:00.000Z', gps: { lat: 27.3, lon: -82.5 }, speed: 0 }],
};

function tableMock({ first, update } = {}) {
  return {
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(first),
    update: jest.fn().mockResolvedValue(update ?? 1),
  };
}

describe('Bouncie tracking webhook, truck clock-in hook', () => {
  let logUpdate;
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn().mockResolvedValue({});
    logUpdate = tableMock();
    db.mockReturnValueOnce(tableMock({ first: TECH })).mockReturnValueOnce(logUpdate);
    pingTechLocation.mockResolvedValue(TECH_STATUS);
    gpsArrivalDetector.maybeMarkArrivedFromGps.mockResolvedValue({ ok: true, arrivalMarked: true, serviceId: 'svc-1' });
    truckClockIn.maybeClockInFromTruck.mockResolvedValue({ action: 'recorded' });
  });

  test('runs after the arrival detector and receives its result, the tech and the event type', async () => {
    const order = [];
    gpsArrivalDetector.maybeMarkArrivedFromGps.mockImplementation(async () => {
      order.push('detector');
      return { ok: true, arrivalMarked: true, serviceId: 'svc-1' };
    });
    truckClockIn.maybeClockInFromTruck.mockImplementation(async () => { order.push('truck'); });

    await router._test.processTrackingEvent({ logId: 7, eventType: 'tripData', payload: PAYLOAD });

    expect(order).toEqual(['detector', 'truck']);
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith({
      tech: TECH,
      eventType: 'trip-data',
      point: expect.objectContaining({ lat: 27.3, lng: -82.5 }),
      arrival: { ok: true, arrivalMarked: true, serviceId: 'svc-1' },
      logId: 7,
      payload: PAYLOAD,
      verified: false,
    });
    expect(logUpdate.update).toHaveBeenCalledWith({ processed: true });
  });

  test('a trip-start passes its event type through', async () => {
    await router._test.processTrackingEvent({
      logId: 8,
      eventType: 'tripStart',
      payload: { eventType: 'tripStart', imei: 'imei-1', start: { timestamp: '2026-10-25T12:30:00.000Z', gps: { lat: 27.4331, lon: -82.4057 } } },
    });
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'trip-start' }));
  });

  test('the verified flag from the receiver is passed to the hook unchanged', async () => {
    await router._test.processTrackingEvent({ logId: 7, eventType: 'tripData', payload: PAYLOAD, verified: true });
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({ verified: true }));
  });

  test.each([
    ['a matched secret under enforce', { accepted: true, matched: true, mode: 'enforce' }, true],
    ['a matched secret under log mode', { accepted: true, matched: true, mode: 'log' }, false],
    ['an unmatched request accepted under log mode', { accepted: true, matched: false, mode: 'log' }, false],
    ['an unmatched request accepted with verification disabled', { accepted: true, matched: false, mode: 'disabled' }, false],
  ])('the POST handler marks %s as verified=%p', async (_label, verify, expected) => {
    inspectBouncieWebhook.mockReturnValue({ ...verify, from: 'test' });
    db.mockReset();
    db.raw = jest.fn().mockResolvedValue({});
    const insertChain = {
      insert: jest.fn().mockReturnThis(),
      onConflict: jest.fn().mockReturnThis(),
      ignore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 12 }]),
    };
    db.mockReturnValueOnce(insertChain).mockReturnValueOnce(tableMock({ first: TECH })).mockReturnValueOnce(tableMock());
    const layer = router.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.post);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await layer.route.stack[0].handle({ headers: {}, body: PAYLOAD }, res);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({ verified: expected }));
  });

  test('a thrown error in the hook is logged, leaves the detector result intact and the event processed', async () => {
    truckClockIn.maybeClockInFromTruck.mockRejectedValue(new Error('shadow table missing'));

    await expect(router._test.processTrackingEvent({ logId: 9, eventType: 'tripData', payload: PAYLOAD })).resolves.toBeUndefined();

    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('truck clock-in failed: shadow table missing'));
    expect(logUpdate.update).toHaveBeenCalledWith({ processed: true });
    expect(logUpdate.update).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.anything() }));
  });

  test('a detector failure still reaches the hook (arrival null) and does not skip it', async () => {
    gpsArrivalDetector.maybeMarkArrivedFromGps.mockRejectedValue(new Error('detector down'));

    await router._test.processTrackingEvent({ logId: 10, eventType: 'tripData', payload: PAYLOAD });

    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({ arrival: null }));
  });

  test('the POST handler still answers 200 when the hook throws', async () => {
    truckClockIn.maybeClockInFromTruck.mockRejectedValue(new Error('boom'));
    inspectBouncieWebhook.mockReturnValue({ accepted: true, matched: true, from: 'test' });
    db.mockReset();
    db.raw = jest.fn().mockResolvedValue({});
    const insertChain = {
      insert: jest.fn().mockReturnThis(),
      onConflict: jest.fn().mockReturnThis(),
      ignore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 11 }]),
    };
    const logUpdate2 = tableMock();
    db
      .mockReturnValueOnce(insertChain)
      .mockReturnValueOnce(tableMock({ first: TECH }))
      .mockReturnValueOnce(logUpdate2);

    const layer = router.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.post);
    const handler = layer.route.stack[0].handle;
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await handler({ headers: {}, body: PAYLOAD }, res);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ ok: true });
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledTimes(1);
  });
});

// Engine-off arrival (owner 2026-11-01): a trip-end is the engine-off arrival event.
describe('Bouncie tracking webhook, engine-off arrival', () => {
  const ENDED_AT = '2026-11-02T15:00:00.000Z';
  const msBefore = (ms) => new Date(Date.parse(ENDED_AT) - ms).toISOString();
  const TRIP_END_NO_GPS = { eventType: 'tripEnd', imei: 'imei-1', transactionId: 't-1', end: { timestamp: ENDED_AT, timeZone: 'America/New_York', odometer: 100, fuelConsumed: 1 } };
  const TRIP_END_WITH_GPS = { ...TRIP_END_NO_GPS, end: { ...TRIP_END_NO_GPS.end, gps: { lat: 27.51, lon: -82.52, speed: 4 } } };
  let logUpdate;
  let tables;

  function installDb({ lastLocation = null, lastLocationError = null } = {}) {
    logUpdate = tableMock();
    tables = {
      technicians: tableMock({ first: TECH }),
      vehicle_locations: lastLocationError
        ? { where: jest.fn().mockReturnThis(), first: jest.fn().mockRejectedValue(lastLocationError) }
        : tableMock({ first: lastLocation }),
      bouncie_webhook_log: logUpdate,
    };
    db.mockReset();
    db.mockImplementation((table) => tables[table]);
    db.raw = jest.fn().mockResolvedValue({});
  }

  beforeEach(() => {
    jest.clearAllMocks();
    pingTechLocation.mockResolvedValue(TECH_STATUS);
    readTechStatus.mockResolvedValue(TECH_STATUS);
    gpsArrivalDetector.maybeMarkArrivedFromGps.mockResolvedValue({ ok: true, arrivalMarked: true, serviceId: 'svc-1' });
    truckClockIn.maybeClockInFromTruck.mockResolvedValue({ action: 'recorded' });
  });

  test('a trip-end with no GPS uses the fresh last location, and clock-in gets the arrival from that call', async () => {
    installDb({ lastLocation: { lat: '27.4386000', lng: '-82.3719000', heading: 90, reported_at: msBefore(4 * 60 * 1000) } });

    await router._test.processTrackingEvent({ logId: 21, eventType: 'tripEnd', payload: TRIP_END_NO_GPS });

    const expectedPoint = {
      lat: '27.4386000', lng: '-82.3719000', heading: 90, ignition: false, speed_mph: 0, reported_at: ENDED_AT,
      engine_off: true, position_source: 'last_location', last_location_gap_s: 240,
    };
    expect(tables.vehicle_locations.where).toHaveBeenCalledWith({ bouncie_imei: 'imei-1' });
    // The borrowed position is never written back as a GPS sample: the stored status is read as it stands.
    expect(db.raw).not.toHaveBeenCalled();
    expect(pingTechLocation).not.toHaveBeenCalled();
    expect(readTechStatus).toHaveBeenCalledWith(TECH.id, { requireBouncieImei: 'imei-1' });
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledWith({ techStatus: TECH_STATUS, point: expectedPoint });
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'trip-end',
      point: expectedPoint,
      arrival: { ok: true, arrivalMarked: true, serviceId: 'svc-1' },
      logId: 21,
    }));
    expect(logUpdate.update).toHaveBeenCalledWith({ processed: true });
  });

  test('out of order: a real sample delivered after the trip-end is still written (the engine-off wrote nothing newer)', async () => {
    installDb({ lastLocation: { lat: '27.4386000', lng: '-82.3719000', heading: 90, reported_at: msBefore(4 * 60 * 1000) } });
    await router._test.processTrackingEvent({ logId: 31, eventType: 'tripEnd', payload: TRIP_END_NO_GPS });
    expect(db.raw).not.toHaveBeenCalled();
    expect(pingTechLocation).not.toHaveBeenCalled();

    // The final trip-data sample, taken 1 minute before the engine-off, arrives late.
    const lateSampleAt = msBefore(60 * 1000);
    const lateSample = { eventType: 'tripData', imei: 'imei-1', data: [{ timestamp: lateSampleAt, gps: { lat: 27.4387, lon: -82.3719 }, speed: 0 }] };
    await router._test.processTrackingEvent({ logId: 32, eventType: 'tripData', payload: lateSample });

    expect(db.raw).toHaveBeenCalledTimes(1);
    expect(pingTechLocation).toHaveBeenCalledTimes(1);
    expect(pingTechLocation).toHaveBeenCalledWith(expect.objectContaining({ lat: 27.4387, lng: -82.3719, reported_at: lateSampleAt }));
    const { point } = gpsArrivalDetector.maybeMarkArrivedFromGps.mock.calls[1][0];
    expect(point).toEqual(expect.objectContaining({ lat: 27.4387, lng: -82.3719, reported_at: lateSampleAt }));
    expect(point.engine_off).toBeUndefined();
  });

  test('a trip-end with departure GPS and a top-level ts never uses the departure point: fresh last location at ts', async () => {
    installDb({ lastLocation: { lat: '27.4386000', lng: '-82.3719000', heading: 90, reported_at: msBefore(4 * 60 * 1000) } });
    const payload = { eventType: 'tripEnd', imei: 'imei-1', transactionId: 't-2', ts: ENDED_AT, start: { lat: 27.01, lon: -82.01, timestamp: msBefore(30 * 60 * 1000) } };

    await router._test.processTrackingEvent({ logId: 23, eventType: 'tripEnd', payload });

    const { point } = gpsArrivalDetector.maybeMarkArrivedFromGps.mock.calls[0][0];
    expect(point).toMatchObject({ lat: '27.4386000', lng: '-82.3719000', reported_at: ENDED_AT, engine_off: true, position_source: 'last_location' });
  });

  test('an envelope location sample is never the stop position: an hours-old one is refused, end.ts is the time', async () => {
    installDb({ lastLocation: { lat: '27.0', lng: '-82.0', heading: 0, reported_at: msBefore(3 * 60 * 60 * 1000) } });
    const payload = { eventType: 'tripEnd', imei: 'imei-1', transactionId: 't-4', end: { ts: ENDED_AT }, location: { lat: 26.9, lon: -82.0, timestamp: msBefore(5 * 60 * 1000) } };

    await router._test.processTrackingEvent({ logId: 25, eventType: 'tripEnd', payload });

    const { point } = gpsArrivalDetector.maybeMarkArrivedFromGps.mock.calls[0][0];
    expect(point).toMatchObject({ reported_at: ENDED_AT, engine_off: true, position_source: null });
    expect(point.lat).toBeUndefined();
  });

  test('a trip-end with end GPS but no time of its own never borrows a location sample time (no engine-off)', async () => {
    installDb({ lastLocation: null });
    const payload = { eventType: 'tripEnd', imei: 'imei-1', transactionId: 't-3', end: { gps: { lat: 27.51, lon: -82.52 } }, location: { lat: 26.9, lon: -82.0, timestamp: ENDED_AT } };

    await router._test.processTrackingEvent({ logId: 24, eventType: 'tripEnd', payload });

    // An undated trip-end is no point: no arrival check, nothing written as a GPS sample.
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).not.toHaveBeenCalled();
    expect(db.raw).not.toHaveBeenCalled();
    expect(pingTechLocation).not.toHaveBeenCalled();
  });

  test('a trip-end with its own GPS uses it as the engine-off position', async () => {
    installDb({ lastLocation: { lat: 1, lng: 2, reported_at: msBefore(60 * 1000) } });

    await router._test.processTrackingEvent({ logId: 22, eventType: 'tripEnd', payload: TRIP_END_WITH_GPS });

    expect(tables.vehicle_locations.first).not.toHaveBeenCalled();
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledWith({
      techStatus: TECH_STATUS,
      point: expect.objectContaining({
        lat: 27.51, lng: -82.52, ignition: false, speed_mph: 0, reported_at: ENDED_AT,
        engine_off: true, position_source: 'trip_end_gps', last_location_gap_s: null,
      }),
    });
    expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({
      arrival: { ok: true, arrivalMarked: true, serviceId: 'svc-1' },
    }));
  });

  test.each([
    ['older than 10 minutes before the trip-end', msBefore(10 * 60 * 1000 + 1000), 601],
    ['after the trip-end', new Date(Date.parse(ENDED_AT) + 5000).toISOString(), -5],
  ])('a last location %s is not used: only the no-position diagnostic runs', async (_label, reportedAt, gapSeconds) => {
    installDb({ lastLocation: { lat: '27.4386000', lng: '-82.3719000', heading: 0, reported_at: reportedAt } });

    await router._test.processTrackingEvent({ logId: 23, eventType: 'tripEnd', payload: TRIP_END_NO_GPS });

    expect(readTechStatus).toHaveBeenCalledWith(TECH.id, { requireBouncieImei: 'imei-1' });
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledWith({
      techStatus: TECH_STATUS,
      point: {
        ignition: false, speed_mph: 0, reported_at: ENDED_AT, engine_off: true, position_source: null, last_location_gap_s: gapSeconds,
      },
    });
    expect(pingTechLocation).not.toHaveBeenCalled();
    expect(db.raw).not.toHaveBeenCalled();
    expect(truckClockIn.maybeClockInFromTruck).not.toHaveBeenCalled();
    expect(logUpdate.update).toHaveBeenCalledWith({ processed: true });
  });

  test('no last location row, or a failed lookup, is engine_off_no_position input too (and never throws)', async () => {
    installDb({ lastLocation: undefined });
    await router._test.processTrackingEvent({ logId: 24, eventType: 'tripEnd', payload: TRIP_END_NO_GPS });
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenLastCalledWith({
      techStatus: TECH_STATUS,
      point: expect.objectContaining({ engine_off: true, position_source: null, last_location_gap_s: null }),
    });

    installDb({ lastLocationError: new Error('pg down') });
    await expect(router._test.processTrackingEvent({ logId: 25, eventType: 'tripEnd', payload: TRIP_END_NO_GPS })).resolves.toBeUndefined();
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('last location lookup failed: pg down'));
    expect(truckClockIn.maybeClockInFromTruck).not.toHaveBeenCalled();
  });

  test.each([
    ['missing', { ...TRIP_END_NO_GPS, end: { timeZone: 'America/New_York', odometer: 100, fuelConsumed: 1 } }],
    ['malformed', { ...TRIP_END_NO_GPS, end: { ...TRIP_END_NO_GPS.end, timestamp: 'not-a-date' } }],
  ])('a trip-end with a %s timestamp is never an engine-off: no last-location read, no detector call', async (_label, payload) => {
    installDb({ lastLocation: { lat: '27.4386000', lng: '-82.3719000', heading: 0, reported_at: new Date().toISOString() } });

    await router._test.processTrackingEvent({ logId: 29, eventType: 'tripEnd', payload });

    expect(tables.vehicle_locations.first).not.toHaveBeenCalled();
    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).not.toHaveBeenCalled();
    expect(pingTechLocation).not.toHaveBeenCalled();
    expect(truckClockIn.maybeClockInFromTruck).not.toHaveBeenCalled();
    expect(logUpdate.update).toHaveBeenCalledWith({ processed: true });
  });

  test('a trip-end with its own GPS but a malformed timestamp is no point (nothing written, no arrival check)', async () => {
    installDb();
    const payload = { ...TRIP_END_WITH_GPS, end: { ...TRIP_END_WITH_GPS.end, timestamp: 'not-a-date' } };

    await router._test.processTrackingEvent({ logId: 30, eventType: 'tripEnd', payload });

    expect(gpsArrivalDetector.maybeMarkArrivedFromGps).not.toHaveBeenCalled();
    expect(db.raw).not.toHaveBeenCalled();
    expect(pingTechLocation).not.toHaveBeenCalled();
  });

  test('a trip-data sample is not an engine-off event (same point, no engine-off marker, no last-location read)', async () => {
    installDb({ lastLocation: { lat: 1, lng: 2, reported_at: ENDED_AT } });

    await router._test.processTrackingEvent({ logId: 26, eventType: 'tripData', payload: PAYLOAD });

    expect(tables.vehicle_locations.first).not.toHaveBeenCalled();
    const { point } = gpsArrivalDetector.maybeMarkArrivedFromGps.mock.calls[0][0];
    expect(point).toEqual(expect.objectContaining({ lat: 27.3, lng: -82.5 }));
    expect(point.engine_off).toBeUndefined();
  });

  describe('out-of-order trip-end reconciliation and per-IMEI serialization', () => {
    function logTableMock({ recentTripEnds = [] } = {}) {
      const chain = {
        where: jest.fn().mockReturnThis(),
        whereIn: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue(recentTripEnds),
        update: jest.fn().mockResolvedValue(1),
      };
      return chain;
    }

    function installReconcileDb(recentTripEnds) {
      const logTable = logTableMock({ recentTripEnds });
      tables = {
        technicians: tableMock({ first: TECH }),
        vehicle_locations: tableMock({ first: null }),
        bouncie_webhook_log: logTable,
      };
      db.mockReset();
      db.mockImplementation((table) => tables[table]);
      db.raw = jest.fn().mockResolvedValue({});
      return logTable;
    }

    test('reconciles a delayed trip-data awaiting_engine_off against an already-logged same-trip trip-end', async () => {
      const sampleAt = msBefore(4 * 1000);
      const logTable = installReconcileDb([
        { id: 90, payload: JSON.stringify(TRIP_END_NO_GPS), webhook_verified: true },
      ]);
      const syncedStatus = { ...TECH_STATUS, lat: 27.4387, lng: -82.3719, location_updated_at: sampleAt };
      pingTechLocation.mockResolvedValue(syncedStatus);
      gpsArrivalDetector.maybeMarkArrivedFromGps
        .mockResolvedValueOnce({ ok: false, reason: 'awaiting_engine_off', distanceMeters: 95 })
        .mockResolvedValueOnce({ ok: true, arrivalMarked: true, serviceId: 'svc-1' });

      const lateTripData = {
        eventType: 'tripData',
        imei: 'imei-1',
        transactionId: 't-1',
        data: [
          { timestamp: msBefore(9 * 1000), speed: 4, gps: { lat: 27.43871, lon: -82.3719 } },
          { timestamp: sampleAt, gps: { lat: 27.4387, lon: -82.3719 } },
        ],
      };

      await router._test.processTrackingEvent({ logId: 91, eventType: 'tripData', payload: lateTripData, verified: true });

      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(2);
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenNthCalledWith(2, {
        techStatus: syncedStatus,
        point: expect.objectContaining({
          lat: 27.4387,
          lng: -82.3719,
          ignition: false,
          speed_mph: 0,
          reported_at: ENDED_AT,
          engine_off: true,
          position_source: 'last_location',
          last_location_gap_s: 4,
        }),
      });
      // Paid time starts at the engine-off, not at the earlier sample.
      expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({
        eventType: 'trip-data',
        point: expect.objectContaining({ lat: 27.4387, lng: -82.3719, reported_at: ENDED_AT }),
        arrival: { ok: true, arrivalMarked: true, serviceId: 'svc-1' },
        verified: true,
      }));
      expect(logTable.update).toHaveBeenCalledWith({ processed: true });
    });

    test.each([
      ['a verified engine-off 8 minutes later sets the start', true, true, true],
      ['an engine-off that was not verified never sets a paid start', false, true, false],
      ['a late sample that was not verified never sets a paid start', true, false, false],
    ])('%s', async (_label, tripEndVerified, sampleVerified, expected) => {
      const sampleAt = msBefore(8 * 60 * 1000);
      installReconcileDb([{ id: 90, payload: JSON.stringify(TRIP_END_NO_GPS), webhook_verified: tripEndVerified }]);
      pingTechLocation.mockResolvedValue({ ...TECH_STATUS, location_updated_at: sampleAt });
      gpsArrivalDetector.maybeMarkArrivedFromGps
        .mockResolvedValueOnce({ ok: false, reason: 'awaiting_engine_off' })
        .mockResolvedValueOnce({ ok: true, arrivalMarked: true, serviceId: 'svc-1' });

      await router._test.processTrackingEvent({
        logId: 91,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 1, gps: { lat: 27.3, lon: -82.5 } }] },
        verified: sampleVerified,
      });

      expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledTimes(1);
      expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({
        point: expect.objectContaining({ reported_at: ENDED_AT }), verified: expected,
      }));
    });

    test('an engine-off that marks no arrival leaves clock-in with the sample as it came', async () => {
      const sampleAt = msBefore(4 * 1000);
      installReconcileDb([{ id: 90, payload: JSON.stringify(TRIP_END_NO_GPS), webhook_verified: true }]);
      pingTechLocation.mockResolvedValue({ ...TECH_STATUS, location_updated_at: sampleAt });
      const waiting = { ok: false, reason: 'awaiting_engine_off' };
      gpsArrivalDetector.maybeMarkArrivedFromGps
        .mockResolvedValueOnce(waiting)
        .mockResolvedValueOnce({ ok: false, reason: 'engine_off_outside_radius' });

      await router._test.processTrackingEvent({
        logId: 91,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 1, gps: { lat: 27.3, lon: -82.5 } }] },
        verified: true,
      });

      expect(truckClockIn.maybeClockInFromTruck).toHaveBeenCalledWith(expect.objectContaining({
        point: expect.objectContaining({ reported_at: sampleAt }), arrival: waiting, verified: true,
      }));
    });

    test('reconciles a 1-point blank-speed trip-data arriving within 60s before its logged trip-end', async () => {
      const sampleAt = msBefore(10 * 1000);
      installReconcileDb([{ id: 92, payload: JSON.stringify(TRIP_END_NO_GPS) }]);
      const syncedStatus = { ...TECH_STATUS, lat: 27.4387, lng: -82.3719, location_updated_at: sampleAt };
      pingTechLocation.mockResolvedValue(syncedStatus);
      gpsArrivalDetector.maybeMarkArrivedFromGps
        .mockResolvedValueOnce({ ok: false, reason: 'inside_radius_moving_too_fast', distanceMeters: 26 })
        .mockResolvedValueOnce({ ok: true, arrivalMarked: true, serviceId: 'svc-1' });

      const singlePoint = {
        eventType: 'tripData',
        imei: 'imei-1',
        transactionId: 't-1',
        data: [{ timestamp: sampleAt, gps: { lat: 27.4387, lon: -82.3719 } }],
      };

      await router._test.processTrackingEvent({ logId: 93, eventType: 'tripData', payload: singlePoint });

      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(2);
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps.mock.calls[1][0].point).toMatchObject({
        reported_at: ENDED_AT,
        engine_off: true,
        last_location_gap_s: 10,
      });
    });

    test('does not reconcile fast explicit-speed trip-data, mismatched tripId, own-GPS trip-end, or superseded samples', async () => {
      const sampleAt = msBefore(4 * 1000);
      const syncedStatus = { ...TECH_STATUS, lat: 27.4387, lng: -82.3719, location_updated_at: sampleAt };
      pingTechLocation.mockResolvedValue(syncedStatus);

      // 1. Explicit fast speed (>20 mph) never triggers delayed engine-off
      installReconcileDb([{ id: 94, payload: JSON.stringify(TRIP_END_NO_GPS) }]);
      gpsArrivalDetector.maybeMarkArrivedFromGps.mockResolvedValue({ ok: false, reason: 'inside_radius_moving_too_fast', distanceMeters: 35 });
      await router._test.processTrackingEvent({
        logId: 95,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 35, gps: { lat: 27.4387, lon: -82.3719 } }] },
      });
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);

      // 2. Different transactionId does not match
      gpsArrivalDetector.maybeMarkArrivedFromGps.mockClear().mockResolvedValue({ ok: false, reason: 'awaiting_engine_off', distanceMeters: 80 });
      installReconcileDb([{ id: 96, payload: JSON.stringify({ ...TRIP_END_NO_GPS, transactionId: 'other-trip' }) }]);
      await router._test.processTrackingEvent({
        logId: 97,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 3, gps: { lat: 27.4387, lon: -82.3719 } }] },
      });
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);

      // 3. Trip-end that carried its own GPS is never overridden
      gpsArrivalDetector.maybeMarkArrivedFromGps.mockClear();
      installReconcileDb([{ id: 98, payload: JSON.stringify(TRIP_END_WITH_GPS) }]);
      await router._test.processTrackingEvent({
        logId: 99,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 3, gps: { lat: 27.4387, lon: -82.3719 } }] },
      });
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);

      // 4. Superseded trip-data (tech_status already holds a newer point) does not reconcile
      gpsArrivalDetector.maybeMarkArrivedFromGps.mockClear();
      pingTechLocation.mockResolvedValue({ ...syncedStatus, location_updated_at: new Date(Date.parse(sampleAt) + 30000).toISOString() });
      installReconcileDb([{ id: 100, payload: JSON.stringify(TRIP_END_NO_GPS) }]);
      await router._test.processTrackingEvent({
        logId: 101,
        eventType: 'tripData',
        payload: { eventType: 'tripData', imei: 'imei-1', transactionId: 't-1', data: [{ timestamp: sampleAt, speed: 3, gps: { lat: 27.4387, lon: -82.3719 } }] },
      });
      expect(gpsArrivalDetector.maybeMarkArrivedFromGps).toHaveBeenCalledTimes(1);
    });

    test('serializes concurrent webhook processing per IMEI without blocking other IMEIs', async () => {
      const order = [];
      let releaseFirst;
      const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

      const p1 = router._test.enqueueTrackingEvent('imei-serial-1', async () => {
        order.push('a1-start');
        await firstGate;
        order.push('a1-end');
      });
      const p2 = router._test.enqueueTrackingEvent('imei-serial-1', async () => {
        order.push('a2-start');
      });
      const pOther = router._test.enqueueTrackingEvent('imei-serial-2', async () => {
        order.push('b1-start');
      });

      await pOther;
      expect(order).toEqual(['a1-start', 'b1-start']);

      releaseFirst();
      await Promise.all([p1, p2]);
      expect(order).toEqual(['a1-start', 'b1-start', 'a1-end', 'a2-start']);
    });
  });
});
