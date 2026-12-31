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

test('every job has the page its session is told to follow', () => {
  for (const { id } of JOBS) expect(fs.existsSync(path.join(__dirname, `../../docs/claude-jobs/${id}.md`))).toBe(true);
});
