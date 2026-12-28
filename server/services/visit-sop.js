'use strict';

// The SOP for one booked visit (its service, grass and month), and the record of which revision applied when it was finished.
// The SOP itself comes from protocol-service-library.js, the same one the library shows and prints. This file only picks which.
const db = require('../models/db');
const logger = require('./logger');
const protocols = require('../config/protocols.json');
const { GENERAL_LAWN_KEYS } = require('../config/one-time-lawn-names');
const { ROACH_KEYS } = require('./roach-kind');
const { etDateString } = require('../utils/datetime-et');
// Loaded at call time: this file is reached from every completion (track-transitions.js), and a resolver that fails to load
// must cost the saved revision, never the finished visit.
const library = () => require('./protocol-service-library');
const matcher = () => require('./protocol-matcher');
const planEngine = () => require('./waveguard-plan-engine');
const none = (unavailableReason) => ({ available: false, unavailableReason });

const NO_SOP = 'No SOP for this service.';
const NO_CATALOG = 'This visit is not linked to a service in the catalog.';
const OTHER_ADDRESS = 'The grass on file is for the main home, not this address.';
const NO_STAGE_SOP = 'There is no separate SOP for this stage of the service. Use the job card.';
const OTHER_PROGRAM = 'This visit is booked on another lawn program. Use the job card.';
const UNSURE_GRASS = 'The grass on file is mixed or unknown. Check the grass first, then use the job card.';
const NOT_SAVED = 'No SOP was saved when this visit was finished.';
const ONE_TIME_LAWN = 'A one-time lawn visit is not a visit of the lawn program. Use the job card.';
const FINISHED_LATE = 'This visit was finished on a later day, so the SOP of that day is not known.';
const NO_GRASS = 'No grass type with a lawn program is on file.';

async function catalogService(conn, visit, facts) {
  const where = visit.service_id ? { id: visit.service_id } : facts.serviceKey && { service_key: facts.serviceKey };
  return where ? conn('services').where(where).first('id', 'service_key', 'name', 'category') : null;
}

// The lawn step is the planner's: its month (the window the visit is pinned to, else its round's, else its own) and its variant (the
// nine-round plan takes another bag in some rounds). The amounts stay the program's: its safety rules, on the same SOP, tell the
// technician when to halve or hold one (reclaimed water, North Port), so an amount already cut here would be cut twice. The job card
// has this property's amounts. Another program, or a grass the planner holds weed killers for, gets no SOP.
async function lawnSelection(conn, visit, facts, ownMonth) {
  const home = visit.property_id && await conn('customer_properties').where({ id: visit.property_id }).first('is_primary');
  if (facts.facts?.alternateAddress || home?.is_primary === false) return { reason: OTHER_ADDRESS };
  const profile = await conn('customer_turf_profiles').where({ customer_id: visit.customer_id, active: true }).first();
  const customer = await conn('customers').where({ id: visit.customer_id }).first('lawn_type');
  // requireKnownGrass: a lawn with no grass on file gets no SOP, never a guessed St. Augustine one.
  const stepFor = (month) => planEngine().selectProtocolVisit(profile, visit.scheduled_date, customer?.lawn_type, { month, requireKnownGrass: true });
  const { trackKey, herbicideTurfHold } = stepFor(ownMonth);
  if (!trackKey) return { reason: NO_GRASS };
  if (herbicideTurfHold) return { reason: UNSURE_GRASS };
  const { onV13, windowMonth } = await planEngine().visitOnV13Protocol(conn, visit, { trackKey });
  if (!onV13) return { reason: OTHER_PROGRAM };
  const stepMonth = windowMonth || planEngine().roundRouting(visit, trackKey)?.month || ownMonth;
  const { track, visit: recipe } = stepFor(stepMonth);
  const { visit: step } = await planEngine().visitForPlan(conn, recipe, visit, null, { track, trackKey });
  return { grass: trackKey, month: String(stepMonth), planned: { program: track, step } };
}

// The picked roach decides a cockroach visit's card (roach-kind.js). Else the booked name states the stage ("Flea Treatment 2"), as on the job card. The catalog name gives only the first one.
function otherSelection(service, facts, ownMonth) {
  const month = String(ownMonth);
  const match = (name, serviceKey = service.service_key) => matcher().matchServiceProtocol(protocols, name, { serviceKey, month });
  const first = match(service.name);
  const booked = match(facts.serviceType || service.name, ROACH_KEYS.has(service.service_key) ? facts.cardKey : undefined);
  // A general booked name ("Pest Control Service") can read as another program. The catalog service decides the program.
  const visit = matcher().followupVisitMatch(booked.programKey === first.programKey ? booked : first, facts.isFollowup).matchedVisit?.visit;
  return visit && visit !== first.matchedVisit?.visit ? { month, visit: String(visit) } : { month };
}

async function currentSop(visitId, conn, labelCheck = false) {
  const visit = await planEngine().loadVisitForPlan(conn, visitId);
  const facts = visit && await require('./job-card').loadJobCardFacts(visitId, conn, {}, { displayContext: false });
  if (!facts) return null;
  const service = await catalogService(conn, visit, facts);
  if (!service) return none(NO_CATALOG);
  const ownMonth = Number(String(facts.scheduledDate).slice(5, 7));
  const { isLawn } = library().resolveServiceProtocol(service, protocols, {});
  if (GENERAL_LAWN_KEYS.includes(service.service_key)) return none(ONE_TIME_LAWN);
  const selection = isLawn ? await lawnSelection(conn, visit, facts, ownMonth) : otherSelection(service, facts, ownMonth);
  if (selection.reason) return none(selection.reason);
  const detail = await library().loadFieldServiceDetail(conn, protocols, service.id, { ...selection, labelCheck });
  if (detail.notFound || !detail.available) return none(selection.visit ? NO_STAGE_SOP : detail.unavailableReason || NO_SOP);
  return detail;
}

// What was saved when the visit was finished: the wording of that day, or why there was none. Null for a visit still to do.
async function savedSop(visitId, conn) {
  const saved = await conn('scheduled_services as v').leftJoin('visit_sops as s', 's.scheduled_service_id', 'v.id')
    .leftJoin('sop_revisions as r', 'r.revision', 's.revision')
    .where('v.id', visitId).first('v.status', 'v.track_state', 's.reason', 'r.content');
  if (saved?.content) return { ...saved.content, generatedDate: etDateString() };
  if (saved?.reason) return none(saved.reason);
  return saved?.track_state === 'complete' || saved?.status === 'completed' ? none(NOT_SAVED) : null;
}

/** An SOP with the step card of its service, if it has one (pretreat-card.js, tree-shrub-card.js, flea-card.js, bee-wasp-card.js). */
async function withServiceCard(sop, conn, visitId = null) {
  const pretreat = await require('./pretreat-card').withPretreatCard(sop, conn, visitId);
  const treeShrub = await require('./tree-shrub-card').withTreeShrubCard(pretreat, conn, visitId);
  const flea = await require('./flea-card').withFleaCard(treeShrub, conn, visitId);
  return require('./bee-wasp-card').withBeeWaspCard(flea);
}

/**
 * { available: true, revision, ... } as the library returns it, or { available: false, unavailableReason }. Null: no such visit.
 * A pre-treat, tree & shrub, flea or bee and wasp visit still to do comes with its card, which is never saved: a finished visit keeps the words of its day.
 * `labelCheck` adds the quoted label directions, which wait on EPA: only for the screen and the PDF.
 */
const loadVisitSop = async (visitId, conn = db, { labelCheck = false } = {}) => await savedSop(visitId, conn)
  || withPriceList(await withServiceCard(await currentSop(visitId, conn, labelCheck), conn, visitId), conn);

// Today's customer prices for the service (owner 2026-12-28), beside the SOP: prices change without a new revision, so none is saved with it.
async function withPriceList(sop, conn = db) {
  if (!sop?.available) return sop;
  const priceList = await require('./visit-price').priceListFor(sop.service.serviceKey, conn).catch((err) => {
    logger.warn(`[visit-sop] price list not read for ${sop.service.serviceKey}: ${err.message}`);
    return [];
  });
  return priceList.length ? { ...sop, priceList } : sop;
}

// The wording once per revision. generatedDate is the day it was opened, the price list that day's, and a step card one job's:
// none is part of the SOP.
async function keepRevision(conn, { generatedDate: _opened, priceList: _prices, pretreat: _pretreat, treeShrub: _treeShrub, flea: _flea, beeWasp: _beeWasp, ...content }) {
  await conn('sop_revisions').insert({ revision: content.revision, service_name: content.service.name, content: JSON.stringify(content) })
    .onConflict('revision').ignore();
  return content.revision;
}

/**
 * Save which SOP applied, as the visit is finished. The first save stands. Never throws: a visit always finishes.
 * A visit finished, or arrived at, on an earlier day (ET) was done under the wording of that day, which today's SOP does not show.
 */
async function saveVisitSop(visitId, conn = db) {
  try {
    const visit = await conn('scheduled_services').where({ id: visitId }).first();
    const late = (visit.completed_at && etDateString(visit.completed_at) < etDateString())
      || require('./complete-scheduled-service').lateFormArrivalDay(visit);
    const detail = late ? none(FINISHED_LATE) : await currentSop(visitId, conn);
    if (!detail) return;
    const saved = detail.available ? { revision: await keepRevision(conn, detail) } : { reason: detail.unavailableReason };
    await conn('visit_sops').insert({ scheduled_service_id: visitId, ...saved }).onConflict('scheduled_service_id').ignore();
  } catch (err) {
    logger.warn(`[visit-sop] SOP revision not saved for visit ${visitId}: ${err.message}`);
  }
}

module.exports = { loadVisitSop, withPriceList, withServiceCard, saveVisitSop, keepRevision };
