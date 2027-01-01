'use strict';

/**
 * Which visit a re-service (callback) puts right: scheduled_services.corrects_visit_id (owner 2026-12-28 "build it"; a
 * callback counts against the technician who did the first job, callback-credit.js).
 *
 *  - The visits that fit are callback-credit.js's own rule (SOURCES_SQL, SOURCE_OF_SQL, creditCategory): same customer
 *    and home, same kind of service, a finished regular visit in the LOOKBACK_DAYS before.
 *  - Exactly one fits: the link is set by itself, when the re-service is booked or, if still blank, when it is finished.
 *    Several or none: it stays blank, and the office picks on the visit (readBox / setLink).
 *  - It never blocks its caller: syncReserviceLinks runs in a savepoint, waits for no other visit's lock, and a failure
 *    leaves the link blank.
 * It writes the two corrects_visit columns and nothing else, not even updated_at: a link is not an edit of the visit, and
 * undoing a customer merge refuses visits edited since.
 */
const { createHash } = require('node:crypto');
const db = require('../models/db');
const logger = require('./logger');
const { creditCategory, LOOKBACK_DAYS, PERFORMED_OUTCOME_SQL, SOURCES_SQL, SOURCE_OF_SQL, LINKED_SQL, HOME_SQL } = require('./callback-credit');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHANGED = 'This visit changed. Check it and try again.';
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code, isOperational: true });

/**
 * The visits each of `visitIds` may put right, newest first: { id, date, service, technician, fits, inWindow }. The visit it is linked
 * to is always listed while its link counts, even once the re-service has moved more than LOOKBACK_DAYS past it (inWindow
 * false) or is another service or day (fits false), so the office can always see and change it. A finished re-service is read
 * as the score reads it: the day and service of its newest completed, performed record. An old record with no visit fits too
 * (id null): it cannot be linked or picked, but it means another visit is not the only one.
 */
async function candidatesOf(conn, visitIds) {
  const callback = { customer: 'cv.customer_id', visit: 'cv.id', home: 'cb.home', link: 'cv.corrects_visit_id', day: 'cb.day', recordedAt: 'cb.recorded_at' };
  const { rows } = await conn.raw(`
    SELECT cv.id AS callback_id, cv.corrects_visit_set_by AS set_by, src.scheduled_service_id AS id, to_char(src.service_date, 'YYYY-MM-DD') AS date, src.service_type AS service, t.name AS technician,
           COALESCE(own.service_type, cv.service_type) AS callback_service, COALESCE(src.scheduled_service_id = cv.corrects_visit_id, false) AS linked,
           (${SOURCE_OF_SQL('src', callback)}) AS earlier, src.service_date >= cb.day - CAST(? AS integer) AS in_window
      FROM scheduled_services cv
      LEFT JOIN LATERAL (SELECT r.service_date, r.service_type, r.created_at FROM service_records r
        WHERE r.scheduled_service_id = cv.id AND r.status = 'completed' AND ${PERFORMED_OUTCOME_SQL('r')} ORDER BY r.created_at DESC, r.id DESC LIMIT 1) own ON true
     CROSS JOIN LATERAL (SELECT COALESCE(own.service_date, cv.scheduled_date) AS day, COALESCE(own.created_at, cv.completed_at, now()) AS recorded_at,
             ${HOME_SQL('cv.customer_id', 'cv')} AS home) cb
      JOIN ${SOURCES_SQL} src
        ON (${LINKED_SQL('src', callback)})
        OR (src.service_date >= cb.day - CAST(? AS integer) AND ${SOURCE_OF_SQL('src', callback)})
      LEFT JOIN technicians t ON t.id = src.technician_id
     WHERE cv.id = ANY(?::uuid[])
     ORDER BY src.service_date DESC, src.created_at DESC`, [LOOKBACK_DAYS, LOOKBACK_DAYS, visitIds]);
  return rows.map((row) => ({ ...row, fits: row.earlier && creditCategory(row.service) === creditCategory(row.callback_service) }))
    .filter((row) => row.fits || row.linked);
}

const candidatesFor = async (conn, visitId) => (await candidatesOf(conn, [visitId]))
  .map(({ id, date, service, technician, fits, in_window: inWindow }) => ({ id, date, service, technician, fits, inWindow }));

/**
 * The visit each finished re-service put right, as the score reads it (callback-credit.js): the one it is linked to, else the
 * newest that fits. None when the office said it was none of them, or nothing fits. `counts` leaves out a service that cannot
 * be a cause. Returns a Map: re-service id -> { id, service }.
 */
async function causesOf(conn, visitIds, counts) {
  const causes = new Map();
  const found = visitIds.length ? (await candidatesOf(conn, visitIds)).filter((row) => row.set_by !== 'cleared' && counts(row.service)) : [];
  for (const row of [...found.filter(({ linked }) => linked), ...found]) {
    if (!causes.has(row.callback_id)) causes.set(row.callback_id, { id: row.id, service: row.service });
  }
  return causes;
}

/** The one visit that fits, or null when several or none do, or when it is an old record with no visit. */
async function onlyCandidate(conn, visitId) {
  const open = (await candidatesFor(conn, visitId)).filter((visit) => visit.fits && visit.inWindow);
  return open.length === 1 && open[0].id ? open[0] : null;
}

// The foreign key takes this same lock on the linked visit. Taking it only when it is free means a booking never waits for,
// or deadlocks with, someone editing that visit.
const isFree = async (trx, id) => Boolean(await trx('scheduled_services').where({ id }).forKeyShare().skipLocked().first('id'));

const save = (trx, id, link, setBy) => trx('scheduled_services').where({ id }).update({ corrects_visit_id: link, corrects_visit_set_by: setBy });

async function settle(trx, visit) {
  if (visit.is_callback !== true) return save(trx, visit.id, null, null);
  if (visit.corrects_visit_set_by === 'cleared') return null;
  // A link stays while it fits. The office's pick on a finished re-service stays for as long as it counts.
  const kept = (await candidatesFor(trx, visit.id)).find(({ id }) => id && id === visit.corrects_visit_id);
  if (kept && (kept.fits || (visit.corrects_visit_set_by === 'office' && visit.status === 'completed'))) return null;
  const only = await onlyCandidate(trx, visit.id);
  const link = only && await isFree(trx, only.id) ? only.id : null;
  return link || visit.corrects_visit_set_by ? save(trx, visit.id, link, link && 'automatic') : null;
}

/**
 * Brings the link of these visits up to date after a booking, an edit or a completion: sets it when one visit fits, keeps one
 * that still fits, drops one that no longer does, and clears it on a visit that is not a re-service any more. `wholePlan`
 * includes the other visits of the same plan (an edit can change them too). Call it in the caller's transaction, after its
 * own writes. A visit someone else is changing right now is left alone, so their choice is never overwritten. Never throws.
 */
async function syncReserviceLinks(conn, visitIds, { wholePlan = false } = {}) {
  const ids = [visitIds].flat().filter(Boolean);
  if (!ids.length) return;
  try {
    await conn.transaction(async (trx) => {
      const visits = await trx('scheduled_services')
        .where((q) => {
          q.whereIn('id', ids);
          if (wholePlan) q.orWhereIn('recurring_parent_id', trx('scheduled_services').whereIn('id', ids).select(trx.raw('COALESCE(recurring_parent_id, id)')));
        })
        .where((q) => q.where({ is_callback: true }).orWhereNotNull('corrects_visit_set_by'))
        .forUpdate().skipLocked().select('id', 'status', 'is_callback', 'corrects_visit_id', 'corrects_visit_set_by');
      for (const visit of visits) await settle(trx, visit);
    });
  } catch (err) {
    logger.warn(`[corrects-visit] left as it was for ${ids.join(', ')}: ${err.message}`);
  }
}

/** After a booking or a completion, for one visit or a list: a visit that is not a re-service costs no query. Never throws. Returns what it was given. */
async function linkIfReservice(trx, visits) {
  await syncReserviceLinks(trx, [visits].flat().filter((visit) => visit.is_callback === true).map((visit) => visit.id));
  return visits;
}

/** A customer merge was undone: a re-service and its visit that are now two customers' come apart. */
async function dropLinksAcrossCustomers(trx, customerIds) {
  await trx.raw(`UPDATE scheduled_services cv SET corrects_visit_id = NULL, corrects_visit_set_by = NULL
    FROM scheduled_services sv WHERE sv.id = cv.corrects_visit_id AND sv.customer_id <> cv.customer_id AND cv.customer_id = ANY(?::uuid[])`, [customerIds]);
}

const readVisit = (conn, visitId) => conn('scheduled_services').where({ id: visitId }).first('id', 'is_callback', 'scheduled_date', 'service_type', 'corrects_visit_id', 'corrects_visit_set_by');

// The box on one re-service, or null with nothing it could put right. `stamp` changes with anything the box shows, and with the
// re-service's own day and service.
async function boxOf(conn, visit) {
  const found = visit.is_callback === true ? (await candidatesFor(conn, visit.id)).filter(({ id }) => id) : [];
  if (!found.length) return null;
  const none = visit.corrects_visit_set_by === 'cleared';
  const visits = found.map(({ id, date, service, technician }) => ({ id, date, service, technician, picked: id === visit.corrects_visit_id }));
  return { stamp: createHash('sha256').update(JSON.stringify([visit.scheduled_date, visit.service_type, visit.corrects_visit_set_by, visits])).digest('hex'), none, visits };
}

/** The office's box on one visit: undefined = no such visit, { box: null } = not a re-service, or nothing it could put right. */
async function readBox(visitId, conn = db) {
  const visit = UUID_RE.test(visitId) && await readVisit(conn, visitId);
  return visit ? { box: await boxOf(conn, visit) } : undefined;
}

/** The office's pick: `pick` = one of the box's visits, or null for none of them. `stamp` = the box it was picked from. */
async function setLink(visitId, { pick, stamp }, conn = db) {
  if (pick !== null && !UUID_RE.test(pick)) throw refuse(400, 'bad_pick', 'Pick a visit.');
  await conn.transaction(async (trx) => {
    const visit = UUID_RE.test(visitId) && await readVisit(trx, visitId).forUpdate();
    if (!visit) throw refuse(404, 'not_found', 'Visit not found');
    // The picked visit is held first, so the box is worked out from what it is now.
    const free = pick === null || await isFree(trx, pick);
    const box = free && await boxOf(trx, visit);
    if (!box || box.stamp !== stamp || (pick && !box.visits.some(({ id }) => id === pick))) throw refuse(409, 'changed', CHANGED);
    await save(trx, visit.id, pick, pick ? 'office' : 'cleared');
  });
  return readBox(visitId, conn);
}

module.exports = { linkIfReservice, syncReserviceLinks, onlyCandidate, causesOf, dropLinksAcrossCustomers, readBox, setLink };
