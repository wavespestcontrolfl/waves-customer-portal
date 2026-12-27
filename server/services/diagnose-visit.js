'use strict';

// What a stop changes about a Diagnose answer: its service, its own property's grass, and whether its home still has room this year for
// a strong Taurus spray. A technician reaches only their own current visits.
const db = require('../models/db');
const { loadVisitGrassProfile } = require('./lawn-product-grass-warnings');
const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { taurusYearlyCount } = require('./taurus-yearly-count');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');

// The service a stop is there to treat, from its name; null when the name does not say so. An inspection or an assessment treats nothing,
// and detectServiceLine calls every name it does not know pest work, so a pest stop has to name a pest.
const NO_TREATMENT = /\b(assessment|inspection|consultation|appointment|estimate|soil (?:test|sampl)\w*)\b/i;
const NAMES_A_PEST = /\b(pests?|(?:cock)?roach(?:es)?|palmetto|ants?|fleas?|ticks?|bed[\s_-]?bugs?|bees?|wasps?|mud daubers?|spiders?|web sweep)\b/i;
function treatedLine(serviceType) {
  const name = String(serviceType || '').replace(/_/g, ' ');
  if (NO_TREATMENT.test(name)) return null;
  const line = detectServiceLine(name);
  if (line === 'pest' && !NAMES_A_PEST.test(name)) return null;
  if (line === 'lawn' && !isLawnTreatmentServiceType(name)) return null; // plugging, dethatching, top dressing
  return line === 'palm' ? 'tree_shrub' : line;
}

/** The stop's facts, or null when it is not one this login may read. A fact that cannot be read is left unknown, which reads Ask Adam. */
async function diagnoseVisit(req, visitId) {
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services')).where('scheduled_services.id', visitId).first('scheduled_services.*');
  if (!visit) return null;
  const [grass, taurus] = await Promise.all([loadVisitGrassProfile(visit, db, { strict: true }).catch(() => null), taurusYearlyCount(visit)]);
  return { id: visit.id, row: visit, line: treatedLine(visit.service_type), grassType: grass?.grassType || null, otherGrasses: grass?.otherGrasses || [], cultivar: grass?.cultivar || null, taurusHigh: taurus?.eligibleHigh === true };
}

module.exports = { diagnoseVisit };
