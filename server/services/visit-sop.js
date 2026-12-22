'use strict';

// The SOP for one booked visit (its service, grass and month), and the record of which revision applied when it was finished.
// The SOP itself comes from protocol-service-library.js, the same one the library shows and prints. This file only picks which.
const db = require('../models/db');
const logger = require('./logger');
const protocols = require('../config/protocols.json');
// Loaded at call time: this file is reached from every completion (track-transitions.js), and a resolver that fails to load
// must cost the saved revision, never the finished visit.
const library = () => require('./protocol-service-library');
const matcher = () => require('./protocol-matcher');
const planEngine = () => require('./waveguard-plan-engine');

const NO_SOP = 'No SOP for this service.';
const NO_CATALOG = 'This visit is not linked to a service in the catalog.';
const OTHER_ADDRESS = 'The grass on file is for the main home, not this address.';
const NO_STAGE_SOP = 'There is no separate SOP for this stage of the service. Use the job card.';
const NO_GRASS = 'No grass type with a lawn program is on file.';

async function catalogService(conn, visit, facts) {
  const where = visit.service_id ? { id: visit.service_id } : facts.serviceKey && { service_key: facts.serviceKey };
  return where ? conn('services').where(where).first('id', 'service_key', 'name', 'category') : null;
}

// The month whose lawn step the plan reads: the window the visit is pinned to, else its round's step, else the visit's own month.
async function lawnMonth(conn, visit, trackKey, ownMonth) {
  if (require('./lawn-completion-defaults').lawnCompletionDefaultsEnabled()) {
    const { windowMonth } = await planEngine().visitOnV13Protocol(conn, visit, { trackKey });
    if (windowMonth) return windowMonth;
  }
  return planEngine().roundRouting(visit, trackKey)?.month || ownMonth;
}

async function lawnSelection(conn, visit, facts, ownMonth) {
  if (facts.facts?.alternateAddress) return { reason: OTHER_ADDRESS };
  const profile = await conn('customer_turf_profiles').where({ customer_id: visit.customer_id, active: true }).first();
  const customer = await conn('customers').where({ id: visit.customer_id }).first('lawn_type');
  // requireKnownGrass: a lawn with no grass on file gets no SOP, never a guessed St. Augustine one.
  const { trackKey } = planEngine().selectProtocolVisit(profile, visit.scheduled_date, customer?.lawn_type, { month: ownMonth, requireKnownGrass: true });
  if (!trackKey) return { reason: NO_GRASS };
  return { grass: trackKey, month: String(await lawnMonth(conn, visit, trackKey, ownMonth)) };
}

// The booked name states the stage ("Flea Treatment 2"), as on the job card. The catalog name gives only the first one.
function otherSelection(service, facts, ownMonth) {
  const month = String(ownMonth);
  const match = (name) => matcher().matchServiceProtocol(protocols, name, { serviceKey: service.service_key, month });
  const first = match(service.name);
  const booked = matcher().followupVisitMatch(match(facts.serviceType || service.name), facts.isFollowup);
  const visit = booked.programKey === first.programKey ? booked.matchedVisit?.visit : null;
  return visit && visit !== first.matchedVisit?.visit ? { month, visit: String(visit) } : { month };
}

/** { available: true, revision, ... } as the library returns it, or { available: false, unavailableReason }. Null: no such visit. */
async function loadVisitSop(visitId, conn = db) {
  const visit = await planEngine().loadVisitForPlan(conn, visitId);
  const facts = visit && await require('./job-card').loadJobCardFacts(visitId, conn, {}, { displayContext: false });
  if (!facts) return null;
  const none = (unavailableReason) => ({ available: false, unavailableReason });
  const service = await catalogService(conn, visit, facts);
  if (!service) return none(NO_CATALOG);
  const ownMonth = Number(String(facts.scheduledDate).slice(5, 7));
  const { isLawn } = library().resolveServiceProtocol(service, protocols, {});
  const selection = isLawn ? await lawnSelection(conn, visit, facts, ownMonth) : otherSelection(service, facts, ownMonth);
  if (selection.reason) return none(selection.reason);
  const detail = await library().loadFieldServiceDetail(conn, protocols, service.id, selection);
  if (detail.notFound || !detail.available) return none(selection.visit ? NO_STAGE_SOP : detail.unavailableReason || NO_SOP);
  return detail;
}

// The wording once per revision. generatedDate is the day it was opened, not part of the SOP.
async function keepRevision(conn, { generatedDate: _opened, ...content }) {
  await conn('sop_revisions').insert({ revision: content.revision, service_name: content.service.name, content: JSON.stringify(content) })
    .onConflict('revision').ignore();
  return content.revision;
}

/** Save which SOP applied, as the visit is finished. The first save stands. Never throws: a visit always finishes. */
async function saveVisitSop(visitId, conn = db) {
  try {
    const detail = await loadVisitSop(visitId, conn);
    if (!detail) return;
    const saved = detail.available ? { revision: await keepRevision(conn, detail) } : { reason: detail.unavailableReason };
    await conn('visit_sops').insert({ scheduled_service_id: visitId, ...saved }).onConflict('scheduled_service_id').ignore();
  } catch (err) {
    logger.warn(`[visit-sop] SOP revision not saved for visit ${visitId}: ${err.message}`);
  }
}

module.exports = { loadVisitSop, saveVisitSop, keepRevision };
