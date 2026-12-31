// Two weekly SEO jobs pay per call (DataForSEO page lookups, model calls) and claim nothing themselves. During a
// deploy two servers fire the same tick, so each job runs only under its own lock.
jest.mock('../utils/scheduled-cron', () => ({
  schedule: jest.fn(), scheduleTimeout: jest.fn(), scheduleInterval: jest.fn(),
}));
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ where() { return this; }, del: jest.fn().mockResolvedValue(0) }));
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (_key, task) => task()), settleDeadRunningJobs: jest.fn(async () => []) }));
jest.mock('../services/auto-dispatch', () => ({ runAutoDispatch: jest.fn() }));
jest.mock('../services/auto-dispatch/audit', () => ({ flagUnplacedVisits: jest.fn() }));
jest.mock('../services/time-tracking-crons', () => ({ initTimeTrackingCrons: jest.fn() }));
jest.mock('../services/equipment-crons', () => ({ initEquipmentCrons: jest.fn() }));
jest.mock('../services/bouncie-mileage-crons', () => ({ initBouncieMileageCrons: jest.fn() }));
jest.mock('../services/analytics/ga4-crons', () => ({ initGA4Crons: jest.fn() }));

jest.mock('../services/seo/link-prospect-indexer', () => ({ run: jest.fn(async () => ({})) }));
jest.mock('../services/seo/signup-classifier', () => ({ run: jest.fn(async () => ({ classified: 0, byPolicy: {} })) }));

// These gates are read once, when feature-gates.js loads.
const GATES = ['GATE_CRON_JOBS', 'GATE_SEO_INTELLIGENCE', 'GATE_SIGNUP_RUNNER'];
const envBefore = GATES.map((gate) => process.env[gate]);
for (const gate of GATES) process.env[gate] = 'true';
afterAll(() => GATES.forEach((gate, i) => {
  if (envBefore[i] === undefined) delete process.env[gate];
  else process.env[gate] = envBefore[i];
}));

const cron = require('../utils/scheduled-cron');
const { runExclusive } = require('../utils/cron-lock');
const { initScheduledJobs } = require('../services/scheduler');

beforeEach(() => {
  jest.clearAllMocks();
  initScheduledJobs();
});

describe.each([
  ['link-prospect-indexer', '25 5 * * 0'],
  ['signup-classifier', '0 3 * * 0'],
])('%s', (name, expression) => {
  const job = require(`../services/seo/${name}`);
  const tick = () => cron.schedule.mock.calls.find(([expr, callback]) => expr === expression && callback.toString().includes(name))[1]();

  test('runs once when it gets its lock', async () => {
    await tick();
    expect(runExclusive).toHaveBeenCalledWith(name, expect.any(Function));
    expect(job.run).toHaveBeenCalledTimes(1);
  });

  test('makes no paid call while another server holds the lock', async () => {
    runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
    await tick();
    expect(job.run).not.toHaveBeenCalled();
  });
});
