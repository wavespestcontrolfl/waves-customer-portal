'use strict';

/**
 * A technician's Gates tab (owner 2026-12-27): the neighborhoods of the stops on their own route whose gate codes they may
 * read now, and the bell the office gets when they add or change a code there. Codes keep the day feed's window: the visit
 * is theirs, still to be done, and from yesterday to tomorrow (technicianMayReadVisitAccessCodes).
 *
 * Never log or echo a code: ids and error codes only.
 */
const logger = require('./logger');
const scope = require('./technician-visit-scope');
const { visitNeighborhoodIds } = require('./neighborhood-access');
const { excludeHeld } = require('./visit-hold');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');
const { etDateString, addETDays } = require('../utils/datetime-et');

const VISIT_COLUMNS = [
  'id', 'customer_id', 'technician_id', 'status', 'scheduled_date', 'property_id', 'source_estimate_id',
  'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip',
];

/** Neighborhood id → one visit of this technician that opens it to them now. `visitId` asks about that visit alone. */
async function openNeighborhoods(conn, req, visitId = null) {
  const now = new Date();
  const rows = await conn('scheduled_services')
    .where({ technician_id: req.technicianId })
    .whereBetween('scheduled_date', [etDateString(addETDays(now, -1)), etDateString(addETDays(now, 1))])
    .modify((q) => { excludeHeld(q, 'scheduled_services'); if (visitId) q.where({ id: visitId }); })
    .orderBy(['scheduled_date', 'id'])
    .select(VISIT_COLUMNS);
  const readable = rows.filter((visit) => scope.technicianMayReadVisitAccessCodes(req, visit, { now }));
  // An estimate-backed visit with no address of its own may be at another home: the day feed's rule.
  const homes = await scope.loadTechHomesByCustomerIds(conn, req, readable.map((visit) => visit.customer_id));
  const atPrimary = await scope.loadTechPrimaryAccessIds(conn, req, readable, homes);
  const placed = readable.filter((visit) => scope.visitHasDirectPremiseStamp(visit) || !visit.source_estimate_id || atPrimary.has(visit.id));
  const open = new Map();
  for (const [visitId, neighborhoodId] of await visitNeighborhoodIds(conn, placed)) {
    if (!open.has(neighborhoodId)) open.set(neighborhoodId, visitId);
  }
  return open;
}

const bellKey = (entryId) => `gate-code-by-tech:${entryId}`;

/** After the save committed: every change rings. Never throws, because the code is saved either way. */
async function ringGateChange(conn, { neighborhoodId, entryId, staffId, added }) {
  try {
    const hood = await conn('neighborhoods').where({ id: neighborhoodId }).first('name');
    const staff = await conn('technicians').where({ id: staffId }).first('name');
    await raiseAdminAlert('access_codes', {
      area: 'Schedule',
      action: fitAction('Schedule', hood?.name || 'a neighborhood', [(name) => `check the gate code at ${name}`]),
      why: `${String(staff?.name || 'A technician').slice(0, 60)} ${added ? 'added a gate code' : 'changed a gate code'}.`,
      severity: 'needs-you',
      who: 'person',
      link: `/admin/dispatch?tab=gate-codes&neighborhood=${neighborhoodId}`,
      subject: { type: 'check', id: `gate-code:${entryId}` },
      doneWhen: 'code_checked',
    }, { dedupeKey: bellKey(entryId), dedupeVersion: String(Date.now()), refreshOnDedupe: true, metadata: { autoCleared: false } });
  } catch (err) {
    logger.warn(`[technician-gates] bell failed for ${entryId} (${err.code || err.name || 'error'})`);
  }
}

/** The office confirmed, changed or retired the code: nothing left to check. Never throws. */
async function closeGateChangeBell(conn, entryId) {
  try {
    await require('./admin-alert-episodes').closeAdminAlertKeys(conn, [bellKey(entryId)], 'code_checked', { resolution: 'The office checked the code' });
  } catch (err) {
    logger.warn(`[technician-gates] bell close failed for ${entryId} (${err.code || err.name || 'error'})`);
  }
}

module.exports = { openNeighborhoods, ringGateChange, closeGateChangeBell };
