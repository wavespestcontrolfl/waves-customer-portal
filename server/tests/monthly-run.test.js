jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn() }));
const fs = require('fs');
const path = require('path');
const db = require('../models/db');
const { monthAlreadyRun } = require('../utils/monthly-run');

const JAN_3 = new Date('2027-01-03T14:00:00Z');
let rows;
beforeEach(() => {
  rows = {};
  db.mockImplementation(() => ({ where: ({ job_name: name }) => ({ first: async () => rows[name] }) }));
});

describe('a once-a-month job that ticks on the 1st to the 7th', () => {
  test('runs when the last run was in an earlier Eastern month', async () => {
    rows.job = { last_started_at: '2027-01-01T04:59:00Z', last_status: 'success' }; // 11:59 PM ET, December 31
    expect(await monthAlreadyRun('job', { now: JAN_3 })).toBe(false);
  });

  test('runs when it has never run', async () => {
    expect(await monthAlreadyRun('job', { now: JAN_3 })).toBe(false);
  });

  test.each(['success', 'running', 'failed', 'deploy_interrupted'])('stays quiet after a run that started this month (%s)', async (status) => {
    rows.job = { last_started_at: '2027-01-01T05:00:00Z', last_status: status, last_error: status === 'failed' ? 'provider said no' : null };
    expect(await monthAlreadyRun('job', { now: JAN_3 })).toBe(true);
  });

  test('runs after a tick that never started its run', async () => {
    rows.job = { last_started_at: '2027-01-01T14:00:00Z', last_status: 'failed', last_error: 'no lock slot within 600000ms — tick failed' };
    expect(await monthAlreadyRun('job', { now: JAN_3 })).toBe(false);
  });

  test('stays quiet when job_health cannot be read', async () => {
    db.mockImplementation(() => { throw new Error('no connection'); });
    expect(await monthAlreadyRun('job', { now: JAN_3 })).toBe(true);
  });
});

// scheduler.js cannot be started in a test, so these read its source.
describe('scheduler.js wiring (source check, not behavior)', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');

  test.each([
    ['0 9 1-7 * *', 'siteone-programs-check'],
    ['0 4 1-7 * *', 'competitor-gap-miner'],
    ['22 7 1-7 * *', 'accounting-monthly-close-packet'],
  ])('%s asks whether %s already ran this month', (cron, job) => {
    const tick = source.split(`cron.schedule('${cron}'`)[1];
    expect(tick.slice(0, 260)).toContain(`await monthAlreadyRun('${job}')`);
  });

  test('two different jobs never share one health row', () => {
    expect(source.match(/runExclusive\('mrr-monthly-snapshot'/g)).toHaveLength(1);
    expect(source).toContain("runExclusive('mrr-month-end-snapshot'");
    expect(source).toMatch(/runExclusive\('estimate-follow-up', \(\) => runExclusive\('estimate-engagement-engine',[\s\S]{0,300}?\{ recordHealth: false \}\)/);
  });
});
