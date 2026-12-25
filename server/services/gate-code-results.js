'use strict';

/**
 * Which neighborhood gate codes work, as staff find out at the gate (owner 2026-12-24). Two codes in one neighborhood can
 * both be right (residents and vendors), so nothing here retires a code: the one that worked last is shown first, and one
 * that failed on two visits since it was last confirmed rings the office by name of the neighborhood, never with the code.
 */

const db = require('../models/db');
const { fitAction } = require('./admin-alert-names');

const FAILED_VISITS = 2;

// The last time this entry's code, as it is now, worked.
const LAST_WORKED_SQL = `(SELECT max(r.tried_at) FROM gate_code_results r
  WHERE r.neighborhood_access_id = neighborhood_access.id AND r.worked AND lower(r.code) = lower(neighborhood_access.code))`;

// A failure still stands until the code is confirmed again: it worked, was typed at a gate, or the office said it is right.
const STANDS_SQL = `NOT r.worked AND lower(r.code) = lower(neighborhood_access.code)
  AND r.tried_at > COALESCE(neighborhood_access.last_confirmed_at, '-infinity')`;

// One physical stop: the services of one customer, home and technician on one day answer together. Saved with the answer, so
// a visit moved later does not turn one try into two. A visit with no home on it is at the customer's only one.
const STOP_SQL = `concat_ws(':', s.customer_id, COALESCE(s.property_id::text, (SELECT min(p.id::text) FROM customer_properties p
  WHERE p.customer_id = s.customer_id AND p.active HAVING count(*) = 1), '-'), COALESCE(s.technician_id::text, '-'), s.scheduled_date::date::text)`;

/** One answer per code and stop: a second tap at the same stop replaces the first. */
async function recordResult(trx, { entryId, visitId, staffId, code, worked }) {
  await trx('gate_code_results')
    .insert({
      neighborhood_access_id: entryId, scheduled_service_id: visitId, technician_id: staffId, code, worked, tried_at: trx.raw('clock_timestamp()'),
      stop: trx.raw(`(SELECT ${STOP_SQL} FROM scheduled_services s WHERE s.id = ?)`, [visitId]),
    })
    .onConflict(['neighborhood_access_id', 'stop', 'code']).merge(['scheduled_service_id', 'technician_id', 'worked', 'tried_at']);
}

// `visit:entry` for every one of these visits whose stop is behind an entry's wrong flag.
async function failedHere(conn, entryIds, visitIds) {
  const reports = await conn('gate_code_results as r').join('neighborhood_access', 'neighborhood_access.id', 'r.neighborhood_access_id')
    .whereIn('neighborhood_access.id', entryIds).whereRaw(STANDS_SQL).select('r.stop', 'r.neighborhood_access_id');
  if (!reports.length) return new Set();
  const visits = await conn('scheduled_services as s').whereIn('s.id', visitIds).select('s.id', conn.raw(`${STOP_SQL} AS stop`));
  return new Set(visits.flatMap((v) => reports.filter((r) => r.stop === v.stop).map((r) => `${v.id}:${r.neighborhood_access_id}`)));
}

// Reported wrong, with failures that still stand on two different visits.
async function loadFailingCodes(conn = db) {
  const { rows } = await conn.raw(`SELECT neighborhood_access.id, n.id AS neighborhood_id, n.name
    FROM neighborhood_access JOIN neighborhoods n ON n.id = neighborhood_access.neighborhood_id AND n.active
    WHERE neighborhood_access.status <> 'retired' AND neighborhood_access.flagged_wrong_at IS NOT NULL
      AND (SELECT count(*) FROM gate_code_results r WHERE r.neighborhood_access_id = neighborhood_access.id AND ${STANDS_SQL}) >= ?
    ORDER BY neighborhood_access.id`, [FAILED_VISITS]);
  return rows.map((row) => ({
    id: String(row.id), metadata: { neighborhoodId: row.neighborhood_id },
    spec: {
      area: 'Schedule', severity: 'needs-you', who: 'person', action: fitAction('Schedule', row.name, [(name) => `check a gate code at ${name}`]),
      why: 'It did not work on two visits in a row.', link: `/admin/dispatch?tab=gate-codes&neighborhood=${row.neighborhood_id}`,
      subject: { type: 'check', id: `gate-code:${row.id}` }, doneWhen: 'code_answered',
    },
  }));
}

// An entry for attention-bell-kinds.js: it closes itself once the code works again, is changed, confirmed or retired.
const FAILING_CODE_KIND = { prefix: 'gate-code-failing:', category: 'schedule', load: () => loadFailingCodes(), done: 'The code was checked, changed, or worked again' };

module.exports = { LAST_WORKED_SQL, failedHere, recordResult, loadFailingCodes, FAILING_CODE_KIND };
