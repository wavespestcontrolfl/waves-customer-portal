'use strict';

// runExclusive records a run that never started, once, and never over a run that succeeded. A tick that also wrote
// recordJobStart + recordJobEnd counted the same miss twice and could turn another server's success red.
const fs = require('fs');
const path = require('path');

test.each(['scheduler.js', 'call-commitments-watchdog.js'])('%s never writes a job\'s start or end itself', (file) => {
  const source = fs.readFileSync(path.join(__dirname, '../services', file), 'utf8');
  expect(source).not.toMatch(/recordJob(Start|End)\(/);
});

test('the monthly GPS check ticks on the 1st to 7th, so one missed tick does not cost the month', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
  expect(source).toContain("cron.schedule('27 7 1-7 * *', runMonthlyServiceTimeGpsTick");
});
