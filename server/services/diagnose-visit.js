'use strict';

// What a stop changes about a Diagnose answer: its service, its own property's grass, and whether its home still has room this year for
// a strong Taurus spray. A technician reaches only their own current visits.
const db = require('../models/db');
const { loadVisitGrassProfile } = require('./lawn-product-grass-warnings');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { taurusYearlyCount } = require('./taurus-yearly-count');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');

/** The stop's facts, or null when it is not one this login may read. A fact that cannot be read is left unknown, which reads Ask Adam. */
async function diagnoseVisit(req, visitId) {
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services')).where('scheduled_services.id', visitId).first('scheduled_services.*');
  if (!visit) return null;
  const [grass, taurus] = await Promise.all([loadVisitGrassProfile(visit, db, { strict: true }).catch(() => null), taurusYearlyCount(visit)]);
  const line = detectServiceLine(visit.service_type);
  return { id: visit.id, line: line === 'palm' ? 'tree_shrub' : line, grassType: grass?.grassType || null, otherGrasses: grass?.otherGrasses || [], cultivar: grass?.cultivar || null, taurusHigh: taurus?.eligibleHigh === true };
}

module.exports = { diagnoseVisit };
