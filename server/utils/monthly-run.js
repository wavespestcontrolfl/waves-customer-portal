const db = require('../models/db');
const logger = require('../services/logger');
const { startOfETMonth } = require('./datetime-et');

// For a job that ticks daily on the 1st to 7th and must run once a month. Answers true when this ET month already has
// a run that started, whatever came of it: a paid or signed-in job that failed is not tried again by itself. A tick
// that never started its run (cron-lock.js recordMissedTick, "... tick failed") does not count, so the next day's tick
// makes it up. When job_health cannot be read it answers true: tomorrow's tick asks again, and nothing runs twice.
async function monthAlreadyRun(jobName, { now = new Date() } = {}) {
  try {
    const row = await db('job_health').where({ job_name: jobName }).first('last_started_at', 'last_status', 'last_error');
    if (!row?.last_started_at || new Date(row.last_started_at) < startOfETMonth(now)) return false;
    return !(row.last_status === 'failed' && /tick failed$/.test(row.last_error || ''));
  } catch (err) {
    logger.warn(`[monthly-run] ${jobName}: job_health could not be read, not running today (${err.message})`);
    return true;
  }
}

module.exports = { monthAlreadyRun };
