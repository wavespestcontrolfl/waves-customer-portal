const fs = require('fs');
const path = require('path');
const { JOBS, nextRun } = require('../services/claude-jobs');

const SATURDAY = { id: 'x', weekday: 6, time: '01:23' };

test('the next run is the next Saturday at 1:23 AM Eastern, in winter and in summer', () => {
  expect(nextRun(SATURDAY, new Date('2026-12-30T10:00:00Z')).toISOString()).toBe('2027-01-02T06:23:00.000Z');
  expect(nextRun(SATURDAY, new Date('2027-07-01T10:00:00Z')).toISOString()).toBe('2027-07-03T05:23:00.000Z');
});

test('on the day itself it is today until the minute comes, then a week later', () => {
  expect(nextRun(SATURDAY, new Date('2027-01-02T06:22:59Z')).toISOString()).toBe('2027-01-02T06:23:00.000Z');
  expect(nextRun(SATURDAY, new Date('2027-01-02T06:23:00Z')).toISOString()).toBe('2027-01-09T06:23:00.000Z');
});

const DAILY = { id: 'y', time: '04:52' };

test('a job with no weekday runs every day at its Eastern time, also over a clock change', () => {
  expect(nextRun(DAILY, new Date('2027-01-02T09:51:59Z')).toISOString()).toBe('2027-01-02T09:52:00.000Z');
  expect(nextRun(DAILY, new Date('2027-01-02T09:52:00Z')).toISOString()).toBe('2027-01-03T09:52:00.000Z');
  expect(nextRun(DAILY, new Date('2027-03-13T09:52:00Z')).toISOString()).toBe('2027-03-14T08:52:00.000Z');
  expect(nextRun(DAILY, new Date('2027-11-06T08:52:00Z')).toISOString()).toBe('2027-11-07T09:52:00.000Z');
  // 8 PM Eastern is already tomorrow in UTC.
  expect(nextRun(DAILY, new Date('2027-01-03T01:00:00Z')).toISOString()).toBe('2027-01-03T09:52:00.000Z');
});

const PAGES = path.join(__dirname, '../../docs/claude-jobs');

test('every job has the page its session is told to follow, and every page a job', () => {
  expect(fs.readdirSync(PAGES).sort()).toEqual(JOBS.map(({ id }) => `${id}.md`).sort());
});

test('the pages are public: no task id, session link or email address in one', () => {
  for (const { id } of JOBS) expect(fs.readFileSync(path.join(PAGES, `${id}.md`), 'utf8')).not.toMatch(/trig_\w{6}|session_\w{6}|\w@\w+\.\w/);
});

test('a job id fits its column, and a daily job ends before its next run', () => {
  for (const { id, weekday, hours } of JOBS) {
    expect(id.length).toBeLessThanOrEqual(40);
    expect(hours).toBeLessThan(weekday === undefined ? 24 : 24 * 7);
  }
});
