/**
 * "First visit: check the house number" on the technician's visit screen, and
 * its Wrong house button (owner 2026-12-24). A misheard house number can be a
 * real house, so no lookup catches it; the person at the door can.
 *
 * Wrong house rings the office bell with the visit's link and writes an
 * audit_log row, which is also the count. It texts nobody, moves nothing and
 * leaves the visit open. Undo closes the bell and writes its own row.
 */
const db = require('../models/db');
const logger = require('./logger');
const audit = require('./audit-log');
const { recordOwnerAlert } = require('./owner-alerts');
const { effectiveServiceAddress } = require('./stamped-address');
const { sameDoor } = require('./address-ask-notice');
const { dateOnly } = require('./visit-groups');

const REPORTED = 'tech_wrong_house';
const UNDONE = 'tech_wrong_house_undone';
const CLOSED = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled']);
const ALERT = 'wrong-house';
const alertKey = (visitId) => `owner-alert:${ALERT}:${visitId}`;

/** Visit ids whose newest wrong-house row is a report, not an undo. */
async function reportedVisits(dbh, visitIds) {
  const rows = await dbh('audit_log').whereIn('action', [REPORTED, UNDONE]).whereIn('resource_id', visitIds.map(String))
    .orderBy('created_at').orderBy('id').select('resource_id', 'action');
  const latest = new Map(rows.map((row) => [row.resource_id, row.action]));
  return new Set([...latest].filter(([, action]) => action === REPORTED).map(([id]) => id));
}

/** Of these visits, the ones at a home this customer has never had a finished visit at. */
async function firstVisitIds(dbh, visitIds) {
  const cols = ['s.id', 's.customer_id', 's.service_address_line1', 's.service_address_line2', 's.service_address_city', 's.service_address_state', 's.service_address_zip',
    'c.address_line1', 'c.address_line2', 'c.city', 'c.state', 'c.zip'];
  const visits = () => dbh('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id').select(cols);
  const asked = await visits().whereIn('s.id', visitIds);
  const finished = await visits().whereIn('s.customer_id', [...new Set(asked.map((row) => row.customer_id))]).where('s.status', 'completed');
  const at = (row) => effectiveServiceAddress(row, row);
  return new Set(asked.filter((row) => !finished.some((f) => f.customer_id === row.customer_id && sameDoor(at(row), at(f)))).map((row) => row.id));
}

/** Day feed: stamps first_visit / wrong_house on open rows. A failure leaves them unstamped, never the day unloaded. */
async function markFirstVisits(rows, { dbh = db } = {}) {
  const open = (rows || []).filter((row) => row.customer_id && !CLOSED.has(row.status));
  if (!open.length) return rows;
  try {
    const ids = open.map((row) => row.id);
    const [first, reported] = await Promise.all([firstVisitIds(dbh, ids), reportedVisits(dbh, ids)]);
    for (const row of open) Object.assign(row, { first_visit: first.has(row.id), wrong_house: reported.has(String(row.id)) });
  } catch (err) {
    logger.warn(`[first-visit-check] day feed lookup failed: ${err.code || err.name}`);
  }
  return rows;
}

const closeBell = (id) => require('./ops-digest').resolveOpsDigest({
  key: `owner-alert:${ALERT}`, dedupeKey: alertKey(id), resolvedBy: 'technician-undo', throwOnError: true,
});

/** The button and its Undo. Tapping twice changes nothing. ok: false = the bell and the record do not agree yet; tap again. */
async function setWrongHouse({ visit, wrong, actorId }) {
  const id = String(visit.id);
  const reported = (await reportedVisits(db, [id])).has(id);
  if (wrong && reported) return { ok: true, wrongHouse: true };
  const record = () => audit.recordAuditEvent({
    action: wrong ? REPORTED : UNDONE, actor_type: 'technician', actor_id: actorId, resource_type: 'scheduled_service', resource_id: id, critical: true,
  });
  if (!wrong) {
    // The bell closes first, report or not: until it does, the report stands and Undo can be tapped again.
    try { await closeBell(id); } catch { return { ok: false }; }
    if (reported) await record();
    return { ok: true, wrongHouse: false };
  }
  const rang = await recordOwnerAlert(ALERT, {
    action: 'a technician is at the wrong house', why: 'First visit: call the technician, then fix the address on the visit.',
    link: `/admin/schedule?appointment=${encodeURIComponent(id)}&date=${dateOnly(visit.scheduled_date)}`, subject: { type: 'visit', id },
    dedupeKey: alertKey(id), itemKeys: [id], metadata: { customerId: visit.customer_id },
  });
  if (!rang?.ok) return { ok: false };
  try { await record(); } catch (err) {
    // No record, no Undo: take the bell back, so the technician calls or taps again.
    logger.warn(`[first-visit-check] report not saved: ${err.code || err.name}`);
    await closeBell(id).catch(() => {});
    return { ok: false };
  }
  return { ok: true, wrongHouse: true };
}

module.exports = { markFirstVisits, setWrongHouse };
