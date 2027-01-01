// The gas gauge kept at each trip end (services/fuel-readings.js). Bouncie's vehicle list is a stand-in; the table is real.
const SKIP = !process.env.DATABASE_URL;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/bouncie', () => ({ getVehicles: jest.fn() }));

const db = require('../models/db');
const logger = require('../services/logger');
const bouncie = require('../services/bouncie');
const { noteFuelAtTripEnd, readingOf } = require('../services/fuel-readings');

const IMEI = 'TESTFUEL0001';
const ENDED = '2026-12-30T15:00:00.000Z';
const ended = (over = {}) => ({ eventType: 'tripEnd', imei: IMEI, transactionId: 'fuel-trip-1', end: { timestamp: ENDED, fuelConsumed: 0.4 }, ...over });
const gauge = (fuelLevel, lastUpdated = ENDED) => [{ imei: 'another', fuelLevel: 90, lastUpdated }, { imei: IMEI, fuelLevel, lastUpdated }];

describe('which reading belongs to a trip', () => {
  test('the gauge of that vehicle, read within minutes of the end of the trip', () => {
    expect(readingOf(ended(), gauge(41.5))).toEqual({
      vehicle_imei: IMEI, bouncie_trip_id: 'fuel-trip-1', trip_ended_at: new Date(ENDED), fuel_percent: 41.5, gauge_read_at: new Date(ENDED),
    });
    expect(readingOf(ended(), gauge(41.5, '2026-12-30T14:56:00.000Z'))).not.toBeNull();
  });

  test.each([
    ['a gauge read before the trip ended', ended(), gauge(41.5, '2026-12-30T14:40:00.000Z')],
    ['a gauge read long after the trip, when the event came late', ended(), gauge(41.5, '2026-12-31T15:00:00.000Z')],
    ['no gauge', ended(), gauge(null)],
    ['a gauge over 100', ended(), gauge(140)],
    ['no gauge time', ended(), gauge(41.5, null)],
    ['a vehicle Bouncie does not list', ended({ imei: 'unknown' }), gauge(41.5)],
    ['no trip id', ended({ transactionId: undefined }), gauge(41.5)],
    ['no end time', ended({ end: {} }), gauge(41.5)],
  ])('%s is left out', (_name, payload, vehicles) => {
    expect(readingOf(payload, vehicles)).toBeNull();
  });
});

(SKIP ? describe.skip : describe)('keeping it (PostgreSQL)', () => {
  const env = { ...process.env };
  const rows = () => db('vehicle_fuel_readings').where({ vehicle_imei: IMEI });
  beforeEach(() => { Object.assign(process.env, { BOUNCIE_CLIENT_ID: 'x', BOUNCIE_CLIENT_SECRET: 'x' }); jest.clearAllMocks(); });
  afterEach(async () => { await rows().del(); });
  afterAll(async () => { process.env = env; await db.destroy(); });

  test('one row a trip, and a repeat of the event keeps the first level', async () => {
    bouncie.getVehicles.mockResolvedValueOnce(gauge(41.5)).mockResolvedValueOnce(gauge(99));
    await noteFuelAtTripEnd({ eventType: 'trip-end', payload: ended() });
    await noteFuelAtTripEnd({ eventType: 'trip-end', payload: ended() });
    expect((await rows()).map((row) => Number(row.fuel_percent))).toEqual([41.5]);
  });

  test('Bouncie not answering keeps nothing and never throws', async () => {
    bouncie.getVehicles.mockRejectedValue(new Error('down'));
    await expect(noteFuelAtTripEnd({ eventType: 'trip-end', payload: ended() })).resolves.toBeUndefined();
    expect(await rows()).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });

  test('another event, or no Bouncie login: nothing is asked', async () => {
    await noteFuelAtTripEnd({ eventType: 'trip-start', payload: ended() });
    delete process.env.BOUNCIE_CLIENT_ID;
    await noteFuelAtTripEnd({ eventType: 'trip-end', payload: ended() });
    expect(bouncie.getVehicles).not.toHaveBeenCalled();
  });
});
