let mockTechnician;
jest.mock('../models/db', () => {
  const chain = (table) => ({
    where: jest.fn().mockReturnThis(),
    whereRaw: jest.fn(function whereRaw() { return table === 'technicians' ? this : Promise.resolve([]); }),
    first: jest.fn(async () => (table === 'technicians' ? mockTechnician() : null)),
  });
  return jest.fn((table) => chain(table));
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/staff-onboarding', () => ({ VEHICLE_AGREEMENT_KEY: 'vehicle', hasCompletedIssuedRecord: jest.fn() }));

const { hasCompletedIssuedRecord } = require('../services/staff-onboarding');
const timeTracking = require('../services/time-tracking');

// The app hides the Clock in button when this is true. The linked-truck read itself runs on
// real Postgres in truck-start-apply-postgres.test.js.
describe('timeTracking.getStatus truckTracksMe', () => {
  const prior = process.env.GATE_TRUCK_CLOCK_IN;
  const tracksMe = async () => (await timeTracking.getStatus('tech-1')).truckTracksMe;
  beforeEach(() => {
    process.env.GATE_TRUCK_CLOCK_IN = 'start';
    mockTechnician = () => ({ id: 'tech-1' });
    hasCompletedIssuedRecord.mockResolvedValue(true);
  });
  afterEach(() => {
    if (prior === undefined) delete process.env.GATE_TRUCK_CLOCK_IN;
    else process.env.GATE_TRUCK_CLOCK_IN = prior;
  });

  test('true for a linked truck and a signed agreement in start mode only', async () => {
    expect(await tracksMe()).toBe(true);
    process.env.GATE_TRUCK_CLOCK_IN = 'shadow';
    expect(await tracksMe()).toBe(false);
    delete process.env.GATE_TRUCK_CLOCK_IN;
    expect(await tracksMe()).toBe(false);
  });

  test('false without a linked truck, without a signed agreement, and when a read fails', async () => {
    mockTechnician = () => undefined;
    expect(await tracksMe()).toBe(false);
    mockTechnician = () => ({ id: 'tech-1' });
    hasCompletedIssuedRecord.mockResolvedValue(false);
    expect(await tracksMe()).toBe(false);
    hasCompletedIssuedRecord.mockRejectedValue(new Error('read failed'));
    expect(await tracksMe()).toBe(false);
  });
});
