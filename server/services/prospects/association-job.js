'use strict';

/**
 * Runs the weekly associations read (association-sync.js). scheduler.js calls run() on Mondays, with the restaurant list.
 * It also calls catchUp() at each start of the server: that reads when there is no good read from the last 8 days, which fills the
 * first list right after its release and makes up for a Monday that failed or that a deploy cut off. Each run replaces
 * the whole list, so an extra one is harmless. Public records only: it sends nothing and calls no AI.
 */

const logger = require('../logger');
const { runExclusive } = require('../../utils/cron-lock');
const { isDeployedProduction } = require('../../utils/railway-deployment');
const { syncAssociations } = require('./association-sync');
const { lastRead } = require('./association-list');

const STALE_MS = 8 * 24 * 60 * 60 * 1000;

// The name is written out here because registered-cron-jobs.js reads it from this file: a job it cannot find counts as
// retired, and its failures ring nobody.
const run = () => runExclusive('association-prospect-sync', () => syncAssociations())
  .catch((err) => logger.error(`[association-sync] failed: ${err.message}`));

// Only the live portal: a preview or a laptop does not read the counties each time it starts.
async function catchUp({ now = Date.now() } = {}) {
  if (!isDeployedProduction()) return;
  try {
    const last = await lastRead();
    if (!last || now - last.getTime() > STALE_MS) await run();
  } catch (err) {
    logger.error(`[association-sync] could not check the last read: ${err.code || err.name}`);
  }
}

module.exports = { run, catchUp };
