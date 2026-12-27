'use strict';

// What a stop changes about a Diagnose answer: its lawn's grass, and whether its home still has room this year for a strong Taurus
// spray. A technician reaches only their own current visits.
const db = require('../models/db');
const { visitGrassProfile } = require('./job-card-lawn-grass');
const { loadCustomerGrassContext } = require('./lawn-grass-context');
const { taurusYearlyCount } = require('./taurus-yearly-count');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');

/** The stop's facts, or null when it is not one this login may read. A fact that cannot be read is left unknown, which reads Ask Adam. */
async function diagnoseVisit(req, visitId) {
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services')).where('scheduled_services.id', visitId).first('scheduled_services.*');
  if (!visit) return null;
  const [grass, patches, taurus] = await Promise.all([
    loadCustomerGrassContext(visit.customer_id, db, { strict: true }).catch(() => null),
    visitGrassProfile({ serviceId: visit.id, customerId: visit.customer_id }, db).catch(() => null),
    taurusYearlyCount(visit),
  ]);
  return { id: visit.id, grassType: grass?.grassType || grass?.trackKey || null, otherGrasses: patches?.otherGrasses || [], cultivar: patches?.cultivar || null, taurusHigh: taurus?.eligibleHigh === true };
}

module.exports = { diagnoseVisit };
