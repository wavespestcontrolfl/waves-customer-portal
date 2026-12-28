'use strict';

// What a stop changes about a Diagnose answer: its service, its own property's grass, and whether its home still has room this year for
// a strong Taurus spray. A technician reaches only their own current visits.
const db = require('../models/db');
const { loadVisitGrassProfile } = require('./lawn-product-grass-warnings');
const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { followupVisitMatch, matchServiceProtocol } = require('./protocol-matcher');
const { isLaterPackageVisit } = require('./protocol-package-stage');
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

// Whether the stop is a flea job's follow-up, by the card the job card gives it: the growth regulator goes down on the first treatment only.
async function isFleaFollowup(visit) {
  const protocols = require('../config/protocols.json');
  const serviceKey = visit.service_key_snapshot || (visit.service_id && (await db('services').where({ id: visit.service_id }).first('service_key'))?.service_key) || null;
  const isFollowup = visit.followup_source_service_id != null || await isLaterPackageVisit(db, visit, { protocols });
  return followupVisitMatch(matchServiceProtocol(protocols, visit.service_type, { serviceKey }), isFollowup).reason === 'flea_followup';
}

/** The stop's facts, or null when it is not one this login may read. A fact that cannot be read is left unknown, which reads Ask Adam;
 *  `unread` names each one that was. */
async function diagnoseVisit(req, visitId) {
  const visit = await technicianCurrentVisitFilter(req, db('scheduled_services')).where('scheduled_services.id', visitId).first('scheduled_services.*');
  if (!visit) return null;
  const lost = () => null;
  const [grass, taurus, fleaFollowup] = await Promise.all([loadVisitGrassProfile(visit, db, { strict: true }).catch(lost), taurusYearlyCount(visit), isFleaFollowup(visit).catch(lost)]);
  const unread = Object.entries({ grass, taurus, flea: fleaFollowup }).filter(([, fact]) => fact === null).map(([name]) => name);
  return { id: visit.id, row: visit, line: treatedLine(visit.service_type), grassType: grass?.grassType || null, otherGrasses: grass?.otherGrasses || [], cultivar: grass?.cultivar || null, taurusHigh: taurus?.eligibleHigh === true, fleaFollowup: fleaFollowup !== false, unread };
}

module.exports = { diagnoseVisit };
