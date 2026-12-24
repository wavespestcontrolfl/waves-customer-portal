// The trip-end's one call into spoken alerts: made with or without a position, never waited for, never felt.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/bouncie-mileage', () => ({ processTripWebhook: jest.fn() }));
jest.mock('../services/tech-status', () => ({ pingTechLocation: jest.fn(async () => null), readTechStatus: jest.fn(async () => null) }));
jest.mock('../services/gps-arrival-detector', () => ({ maybeMarkArrivedFromGps: jest.fn(async () => ({ ok: true, arrivalMarked: true })) }));
jest.mock('../services/truck-clock-in', () => ({ maybeClockInFromTruck: jest.fn(async () => ({})) }));
jest.mock('../services/truck-left-stop', () => ({ noteTruckPosition: jest.fn(async () => {}) }));
jest.mock('../services/spoken-alerts', () => ({ noteEngineOff: jest.fn() }));

const db = require('../models/db');
const logger = require('../services/logger');
const { maybeClockInFromTruck } = require('../services/truck-clock-in');
const { noteTruckPosition } = require('../services/truck-left-stop');
const { noteEngineOff } = require('../services/spoken-alerts');
const { processTrackingEvent } = require('../routes/webhooks-bouncie')._test;

const TECH = { id: '00000000-0000-4000-8000-000000000001', name: 'Tech Alpha', bouncie_imei: 'imei-1', active: true };
const END = { timestamp: '2026-12-16T16:00:00.000Z', gps: { lat: 27.3, lon: -82.5 } };
const tripEnd = (end = END) => ({ eventType: 'tripEnd', imei: 'imei-1', transactionId: 'trip-1', end });
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

let logUpdate;
beforeEach(() => {
  jest.clearAllMocks();
  logUpdate = jest.fn(async () => 1);
  db.raw = jest.fn(async () => ({}));
  db.mockImplementation((table) => ({
    where() { return this; },
    first: async () => (table === 'technicians' ? TECH : null),
    update: table === 'bouncie_webhook_log' ? logUpdate : jest.fn(async () => 1),
  }));
});

test.each([
  ['with its own position', END, expect.objectContaining({ lat: 27.3, lng: -82.5 })],
  ['with no usable position', { timestamp: END.timestamp }, null],
])('a trip-end %s is noted once, after the arrival work', async (_name, end, point) => {
  const payload = tripEnd(end);
  await processTrackingEvent({ logId: 7, eventType: 'tripEnd', payload });
  await settle();
  expect(noteEngineOff.mock.calls).toEqual([[{ tech: TECH, payload, point, verified: false }]]);
});

test('whether the event was proved to come from the truck is passed on', async () => {
  await processTrackingEvent({ logId: 7, eventType: 'tripEnd', payload: tripEnd(END), verified: true });
  await settle();
  expect(noteEngineOff.mock.calls[0][0]).toMatchObject({ verified: true });
});

test('a truck position reaches the left-stop check with the stored status, and is not waited for', async () => {
  const status = { tech_id: TECH.id, current_job_id: 'svc-1', status: 'on_site' };
  require('../services/tech-status').pingTechLocation.mockResolvedValueOnce(status);
  noteTruckPosition.mockReturnValueOnce(new Promise(() => {}));
  await processTrackingEvent({ logId: 7, eventType: 'tripData', payload: { imei: 'imei-1', data: [END] } });
  expect(noteTruckPosition.mock.calls).toEqual([[{ tech: TECH, techStatus: status, point: expect.objectContaining({ lat: 27.3, lng: -82.5 }) }]]);
  expect(logUpdate).toHaveBeenCalledWith({ processed: true });
});

test('no other event is noted', async () => {
  await processTrackingEvent({ logId: 7, eventType: 'tripData', payload: { imei: 'imei-1', data: [END] } });
  await settle();
  expect(noteEngineOff).not.toHaveBeenCalled();
});

test.each([
  ['throws', () => { throw new Error('private words'); }],
  ['rejects', async () => { throw new Error('private words'); }],
  ['hangs', () => new Promise(() => {})],
])('spoken alerts that %s change nothing for the event', async (_name, behavior) => {
  noteEngineOff.mockImplementation(behavior);
  await processTrackingEvent({ logId: 7, eventType: 'tripEnd', payload: tripEnd() });
  await settle();
  expect(noteEngineOff).toHaveBeenCalledTimes(1);
  expect(maybeClockInFromTruck).toHaveBeenCalledTimes(1);
  expect(logUpdate.mock.calls).toEqual([[{ processed: true }]]);
  expect(logger.error).not.toHaveBeenCalled();
  expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('private words');
});
