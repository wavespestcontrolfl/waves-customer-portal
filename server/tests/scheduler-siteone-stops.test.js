/**
 * The five-minute estimate tick also ends the stops added for SiteOne orders that its invoice says were collected
 * (procurement/siteone-ready.js endCollectedStops; what that does is in siteone-ready.db.test.js).
 *
 * Mock baseline copied from scheduler-autopay-hold-timeout.test.js.
 */
jest.mock('../utils/scheduled-cron', () => ({ schedule: jest.fn(), scheduleTimeout: jest.fn(), scheduleInterval: jest.fn() }));
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({ where() { return this; }, del: jest.fn().mockResolvedValue(0) }));
  db.raw = jest.fn().mockResolvedValue({ rows: [] });
  db.fn = { now: jest.fn() };
  return db;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (name, task) => (name === 'attention-bells' ? task() : { skipped: true })), settleDeadRunningJobs: jest.fn(async () => []) }));
jest.mock('../services/estimate-hot-view-alert', () => ({ closeSettledHotViewAlerts: jest.fn(async () => {}) }));
jest.mock('../services/estimate-stuck-alert', () => ({ closeSettledStuckAlerts: jest.fn(async () => {}) }));
jest.mock('../services/estimate-no-time-soon-check', () => ({ closeSettledNoTimeSoonAlerts: jest.fn(async () => {}) }));
jest.mock('../services/estimate-first-visit-request', () => ({ closeSettledRequestBells: jest.fn(async () => {}) }));
jest.mock('../services/dispatch-alert-fixes', () => ({ closeFixedAlerts: jest.fn(async () => 0) }));
jest.mock('../services/attention-bells', () => ({ runAttentionBells: jest.fn(async () => {}) }));
jest.mock('../services/procurement/siteone-ready', () => ({ endCollectedStops: jest.fn(async () => {}) }));
jest.mock('../services/procurement/siteone-canceled', () => ({ returnCanceledOrders: jest.fn(async () => {}) }));
jest.mock('../services/procurement/amazon-order-emails', () => ({ returnCanceledAmazonOrders: jest.fn(async () => {}) }));
jest.mock('../services/procurement/stock-shortfall-alert', () => ({ refreshShortfalls: jest.fn(async () => {}) }));

const cron = require('../utils/scheduled-cron');
const { runAttentionBells } = require('../services/attention-bells');
const { endCollectedStops } = require('../services/procurement/siteone-ready');
const { returnCanceledOrders } = require('../services/procurement/siteone-canceled');
const { returnCanceledAmazonOrders } = require('../services/procurement/amazon-order-emails');
const { refreshShortfalls } = require('../services/procurement/stock-shortfall-alert');
const { initScheduledJobs } = require('../services/scheduler');

test('once in every tick, after the bells', async () => {
  initScheduledJobs();
  const [[expression, tick], ...more] = cron.schedule.mock.calls.filter(([, task]) => String(task).includes('endCollectedStops'));
  expect([expression, more]).toEqual(['*/5 * * * *', []]);
  await tick();
  expect([runAttentionBells.mock.calls.length, endCollectedStops.mock.calls.length]).toEqual([1, 1]);
  expect([returnCanceledOrders.mock.calls.length, returnCanceledAmazonOrders.mock.calls.length, refreshShortfalls.mock.calls.length]).toEqual([1, 1, 1]);
  expect(runAttentionBells.mock.invocationCallOrder[0]).toBeLessThan(endCollectedStops.mock.invocationCallOrder[0]);
});
