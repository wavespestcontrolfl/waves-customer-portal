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

/** One answer per code and visit: a second tap on the same visit replaces the first. */
async function recordResult(trx, { entryId, visitId, staffId, code, worked }) {
  await trx('gate_code_results')
    .insert({ neighborhood_access_id: entryId, scheduled_service_id: visitId, technician_id: staffId, code, worked, tried_at: trx.raw('clock_timestamp()') })
    .onConflict(['neighborhood_access_id', 'scheduled_service_id', 'code']).merge(['technician_id', 'worked', 'tried_at']);
}

// `visit:entry` for every report behind these entries' wrong flags. One customer's services on one day are one stop:
// they answer together here, and count once below.
async function failedHere(conn, entryIds) {
  const rows = await conn('gate_code_results as r').join('neighborhood_access', 'neighborhood_access.id', 'r.neighborhood_access_id')
    .join('scheduled_services as tried', 'tried.id', 'r.scheduled_service_id')
    .join('scheduled_services as s', (j) => j.on('s.customer_id', 'tried.customer_id').andOn('s.scheduled_date', 'tried.scheduled_date'))
    .whereIn('neighborhood_access.id', entryIds).whereRaw(STANDS_SQL).select('s.id', 'r.neighborhood_access_id');
  return new Set(rows.map((r) => `${r.id}:${r.neighborhood_access_id}`));
}

// Reported wrong, with failures that still stand on two different visits.
async function loadFailingCodes(conn = db) {
  const { rows } = await conn.raw(`SELECT neighborhood_access.id, n.id AS neighborhood_id, n.name
    FROM neighborhood_access JOIN neighborhoods n ON n.id = neighborhood_access.neighborhood_id AND n.active
    WHERE neighborhood_access.status <> 'retired' AND neighborhood_access.flagged_wrong_at IS NOT NULL
      AND (SELECT count(DISTINCT (s.customer_id, s.scheduled_date)) FROM gate_code_results r JOIN scheduled_services s ON s.id = r.scheduled_service_id WHERE r.neighborhood_access_id = neighborhood_access.id AND ${STANDS_SQL}) >= ?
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
