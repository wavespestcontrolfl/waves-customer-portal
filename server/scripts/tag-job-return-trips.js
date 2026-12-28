#!/usr/bin/env node
'use strict';

/**
 * Tag past trips from a worked job straight back to one of our places as business (services/bouncie-mileage.js tagJobReturnTrips).
 * The nightly job looks back 45 days; this covers older trips. Dry run unless --apply. Undo: POST /admin/mileage/revert-auto-job-match.
 *
 * Usage: node server/scripts/tag-job-return-trips.js --since YYYY-MM-DD [--apply]
 */
const db = require('../models/db');
const { tagJobReturnTrips } = require('../services/bouncie-mileage');
const { validCalendarDate } = require('../utils/datetime-et');

(async () => {
  const sinceDate = validCalendarDate(process.argv[process.argv.indexOf('--since') + 1]);
  if (!process.argv.includes('--since') || !sinceDate) throw new Error('--since must be a valid YYYY-MM-DD date');
  const apply = process.argv.includes('--apply');
  console.log(JSON.stringify({ apply, sinceDate, ...(await tagJobReturnTrips({ sinceDate, apply })) }));
})().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => db.destroy());
