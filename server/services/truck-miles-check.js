'use strict';
/**
 * Nightly, two hours after the 1 AM mileage job: is each truck's mileage really being kept (owner 2026-12-28)? One admin bell for each
 * problem, which closes itself at a later check once the problem is gone:
 *   - the Equipment page's miles are behind what the dash read before the 1 AM job, so that job failed or did not run;
 *   - a tracker is on no truck, so its trips count for no truck (every trip from May to December 2026 was saved that way);
 *   - trips are being driven on days with no verified IRS rate, so they count as $0 until the rate is added.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const KEY_PREFIX = 'truck-miles:';
const DONE_WHEN = 'truck_miles_kept';
const LINK = '/admin/equipment?tab=maintenance';

// Each tracker's newest dash reading from before the 1 AM job. Only the trip end with a trip number carries the dash's miles
// (bouncie-mileage.js dashMiles).
async function dashReadings(now) {
  const { rows } = await db.raw(`
    SELECT DISTINCT ON (vehicle_imei) vehicle_imei AS imei, payload->>'vin' AS vin, payload->'end'->>'odometer' AS odometer
    FROM bouncie_webhook_log
    WHERE event_type = 'trip-end' AND webhook_verified AND payload->'end'->>'tripNumber' IS NOT NULL
      AND received_at >= ? AND received_at < ?
    ORDER BY vehicle_imei, payload->'end'->>'timestamp' COLLATE "C" DESC NULLS LAST, id DESC`,
  [addETDays(now, -7), parseETDateTime(`${etDateString(now)}T01:00`)]);
  return rows;
}

async function trackerProblems({ imei, vin, odometer }) {
  const mileage = require('./bouncie-mileage');
  const { fitAction } = require('./admin-alert-names');
  const { assignedVehicle } = await mileage.vehicleForTracker(imei);
  if (!assignedVehicle) {
    return [{
      key: `unlinked:${imei}`, subject: imei, action: 'a truck tracker is not linked to a truck',
      why: 'Its trips count for no truck until its number is in that truck\'s Serial number',
      detail: `Tracker ${imei} is sending trips, but no truck on the Equipment page has it. Put ${imei} in that truck's Serial number.`,
    }];
  }
  const found = await mileage.truckForOdometer({ imei, vin });
  const truck = found && await db('equipment').where({ id: found.id }).first('id', 'name', 'current_miles');
  const dash = Math.floor(Number(odometer) || 0);
  const saved = Number(truck?.current_miles) || 0;
  if (!truck || dash <= saved) return [];
  return [{
    key: `behind:${truck.id}`, subject: truck.id,
    action: fitAction('Inventory', truck.name, [(name) => `miles did not update: ${name}`]),
    why: `The page says ${saved.toLocaleString('en-US')}, the dash said ${dash.toLocaleString('en-US')}`,
    detail: `${truck.name}: the 1 AM update did not save the miles. The page says ${saved.toLocaleString('en-US')} and the dash said ${dash.toLocaleString('en-US')}.`,
  }];
}

async function rateProblem(now) {
  const { getIrsRate } = require('./bouncie-mileage');
  const day = etDateString(addETDays(now, -1));
  if (getIrsRate(day) > 0) return [];
  const year = day.slice(0, 4);
  // Any trip this year waits for the rate, so a day without driving does not end the problem.
  if (!(await db('mileage_log').where({ source: 'bouncie' }).whereBetween('trip_date', [`${year}-01-01`, day]).first('id'))) return [];
  return [{
    key: `irs-rate:${year}`, subject: year, action: `the ${year} IRS mileage rate is missing`,
    why: `${year} trips count as $0 until the rate is added`,
    detail: `The app has no IRS mileage rate for ${year}. Trips are saved and wait for it. Have the rate added from the IRS notice.`,
  }];
}

// A standing problem is silent; one that was fixed and came back rings again.
function raise({ key, subject, action, why, detail }) {
  const { truncateAtWord } = require('./ops-digest');
  const compose = require('./admin-alert-compose');
  const spec = {
    area: 'Inventory', action, why: truncateAtWord(why, 110), severity: 'needs-you', link: LINK,
    subject: { type: 'equipment', id: subject }, doneWhen: DONE_WHEN, who: 'person',
  };
  const opts = { dedupeKey: `${KEY_PREFIX}${key}`, bellDefault: true, detail };
  let alert;
  try {
    alert = compose.composeAdminAlert(spec);
  } catch (err) {
    if (err.code !== 'ADMIN_ALERT_RULE') throw err;
    return compose.raiseAdminAlert('truck_kit', spec, opts); // a truck name that breaks the wording rules still rings
  }
  return require('./admin-alert-episodes').raiseAdminAlertWithReopen('truck_kit', alert.headline, alert.why, {
    ...opts, link: alert.link, metadata: alert.metadata,
  });
}

/** Never throws: it runs after the nightly maintenance check. A failed read closes nothing. */
async function checkTruckMiles(now = new Date()) {
  try {
    const problems = await rateProblem(now);
    for (const reading of await dashReadings(now)) problems.push(...await trackerProblems(reading));
    const current = new Set(problems.map(({ key }) => `${KEY_PREFIX}${key}`));
    const episodes = require('./admin-alert-episodes');
    const settled = (await episodes.openAdminAlertKeys(db, KEY_PREFIX)).filter((key) => !current.has(key));
    if (settled.length) await episodes.closeAdminAlertKeys(db, settled, DONE_WHEN, { resolution: 'The miles are being kept again' });
    for (const problem of problems) await raise(problem);
    return problems.length;
  } catch (err) {
    logger.error(`[truck-miles-check] failed: ${err.code || err.name || 'error'}`);
    return null;
  }
}

module.exports = { checkTruckMiles };
