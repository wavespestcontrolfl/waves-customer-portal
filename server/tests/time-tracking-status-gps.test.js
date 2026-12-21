jest.mock('../models/db', () => {
  const chain = () => ({
    where: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockResolvedValue([]),
    first: jest.fn().mockResolvedValue(null),
  });
  return jest.fn(() => chain());
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const timeTracking = require('../services/time-tracking');

describe('timeTracking.getStatus truckClockInActive flag', () => {
  const prior = process.env.GATE_TRUCK_CLOCK_IN;
  afterEach(() => {
    if (prior === undefined) delete process.env.GATE_TRUCK_CLOCK_IN;
    else process.env.GATE_TRUCK_CLOCK_IN = prior;
  });

  test('reports truckClockInActive true only when GATE_TRUCK_CLOCK_IN is start', async () => {
    delete process.env.GATE_TRUCK_CLOCK_IN;
    expect((await timeTracking.getStatus('tech-1')).truckClockInActive).toBe(false);

    process.env.GATE_TRUCK_CLOCK_IN = 'shadow';
    expect((await timeTracking.getStatus('tech-1')).truckClockInActive).toBe(false);

    process.env.GATE_TRUCK_CLOCK_IN = 'start';
    expect((await timeTracking.getStatus('tech-1')).truckClockInActive).toBe(true);
  });
});
