// The receiver's calls into the check engine alert and the gas gauge record: verified events only, before the technician lookup, never waited for.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/bouncie-mileage', () => ({ processTripWebhook: jest.fn(async () => ({})) }));
jest.mock('../services/fuel-readings', () => ({ noteFuelAtTripEnd: jest.fn(async () => {}) }));
jest.mock('../services/check-engine-alert', () => ({ noteCheckEngineLight: jest.fn(async () => {}) }));

const db = require('../models/db');
const { noteCheckEngineLight } = require('../services/check-engine-alert');
const { noteFuelAtTripEnd } = require('../services/fuel-readings');
const { processTripWebhook } = require('../services/bouncie-mileage');
const { processTrackingEvent } = require('../routes/webhooks-bouncie')._test;

const MIL = { mil: { value: 'ON', codes: '', timestamp: '2026-12-26T12:00:00.000Z' }, vin: 'VINSYNTH0001', imei: 'imei-1', eventType: 'mil' };
let tech;
let logUpdate;
beforeEach(() => {
  jest.clearAllMocks();
  tech = { id: '00000000-0000-4000-8000-000000000001', bouncie_imei: 'imei-1' };
  logUpdate = jest.fn(async () => 1);
  db.mockImplementation(() => ({ where() { return this; }, first: async () => tech, update: logUpdate }));
});

test('a verified event is passed on, also when no technician has the vehicle', async () => {
  tech = null;
  await processTrackingEvent({ logId: 7, eventType: 'mil', payload: MIL, verified: true });
  expect(noteCheckEngineLight.mock.calls).toEqual([[{ eventType: 'mil', payload: MIL }]]);
});

test('an unverified event is not', async () => {
  await processTrackingEvent({ logId: 7, eventType: 'mil', payload: MIL, verified: false });
  expect(noteCheckEngineLight).not.toHaveBeenCalled();
});

test('an alert that hangs holds up neither its event nor a trip', async () => {
  noteCheckEngineLight.mockReturnValue(new Promise(() => {}));
  await processTrackingEvent({ logId: 7, eventType: 'mil', payload: MIL, verified: true });
  const metrics = { eventType: 'tripMetrics', imei: 'imei-1', transactionId: 'trip-1', metrics: { tripDistance: 3, tripTime: 600 } };
  await processTrackingEvent({ logId: 8, eventType: 'tripMetrics', payload: metrics, verified: true });
  expect(processTripWebhook).toHaveBeenCalledTimes(1);
  expect(logUpdate.mock.calls).toEqual([[{ processed: true }], [{ processed: true }]]);
});

test('the gas gauge record is told of verified events only, with the plain event name', async () => {
  tech = null;
  const end = { eventType: 'tripEnd', imei: 'imei-1', transactionId: 'trip-1', end: { timestamp: '2026-12-26T12:00:00.000Z' } };
  await processTrackingEvent({ logId: 7, eventType: 'tripEnd', payload: end, verified: false });
  expect(noteFuelAtTripEnd).not.toHaveBeenCalled();
  await processTrackingEvent({ logId: 7, eventType: 'tripEnd', payload: end, verified: true });
  expect(noteFuelAtTripEnd.mock.calls).toEqual([[{ eventType: 'trip-end', payload: end }]]);
});
