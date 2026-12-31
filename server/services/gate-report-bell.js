'use strict';
// The office is told when a technician reports a gate from a visit (owner 2026-12-31:
// one tap marks a gate resident-only for everyone, "with the office told after").
// One bell per neighborhood; it closes when the office adds, changes or removes an
// entrance there. Never throws, and never carries a code, a label or a note.
const logger = require('./logger');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { fitAction } = require('./admin-alert-names');
const { loadCanonicalFamilies } = require('./community-gates');

const AREA = 'Schedule';
const bellKey = (rootId) => `gate-report:${rootId}`;

async function ringGateReport(conn, rootId) {
  try {
    const hood = await conn('neighborhoods').where({ id: rootId }).first('name');
    return await raiseAdminAlert('access_codes', {
      area: AREA,
      action: fitAction(AREA, hood?.name || 'a neighborhood', [(name) => `check the entrances at ${name}`]),
      why: 'A technician reported a gate there on a visit.',
      severity: 'needs-you',
      link: `/admin/dispatch?tab=gate-codes&neighborhood=${rootId}`,
      subject: { type: 'check', id: `gate-report:${rootId}` },
      doneWhen: 'entrance_checked',
      who: 'person',
    }, { dedupeKey: bellKey(rootId), dedupeOpenOnly: true });
  } catch (err) {
    logger.warn(`[gate-report-bell] bell failed for ${rootId} (${err.code || err.name || 'error'})`);
    return null;
  }
}

async function closeGateReportBell(conn, neighborhoodId) {
  try {
    const { rootByNb } = await loadCanonicalFamilies(conn, [neighborhoodId]);
    const rootId = rootByNb.get(neighborhoodId) || neighborhoodId;
    return Number(await require('./admin-alert-episodes').closeAdminAlertKeys(conn, [bellKey(rootId)], 'entrance_checked', {
      resolution: 'The office checked the entrances',
    })) || 0;
  } catch (err) {
    logger.warn(`[gate-report-bell] bell close failed for ${neighborhoodId} (${err.code || err.name || 'error'})`);
    return 0;
  }
}

module.exports = { ringGateReport, closeGateReportBell };
