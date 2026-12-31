'use strict';

// The technician's rodent sealing card: Bring, Check, Seal, Traps and Finish, on the stop, on a visit's SOP and in the library. This gives it
// the equipment, what the estimate sold, and the plan's own safety rules, trap steps and leaving steps; client RodentSealCard.jsx has the ten places and their pictures. READ ONLY.
const logger = require('./logger');
const { SEAL_CARD_GEAR, GEAR, withGearPhotos } = require('./visit-gear');
const { parsedEstimateData, resolveEstimateJob } = require('./pretreat-estimate-job');
const { proposalIsAuthoritative, storedRodentExclusionRows } = require('./estimate-result-container');
const { hasIncludedReentryGuarantee, includedReentryGuaranteeFields } = require('../../shared/estimate-purchased-warranty.cjs');
const { rodent } = require('../config/protocols.json');

// Sealing alone, and sealing with trapping on the same visit.
const VISITS = ['3', '6'];
const isSealing = (of) => of?.programKey === 'rodent' && VISITS.includes(String(of.visitNumber));

// A card replaces the plan's written steps and safety rules on every screen, so what the card does not word itself comes from the plan.
const TRAPS = /\btraps?\b|\bbaiting\b/i;
const LEAVING = /^(Flag|Recommend)\b/;

// The visit's lines on one subject. The first line is the visit's name.
function planLines(visitNumber, subject) {
  const { primary, secondary } = rodent.visits.find(({ visit }) => String(visit) === String(visitNumber));
  return `${primary}\n${secondary}`.split('\n').slice(1).filter((line) => subject.test(line));
}

// What an estimate sold. Null: no sealing on it. An authored proposal is what the customer agreed to, and the priced line behind it may
// say something else, so then the card says nothing about the scope or the guarantee.
function sealJobFromEstimate(estimate) {
  const data = parsedEstimateData(estimate?.estimate_data);
  const rows = storedRodentExclusionRows(data, { pricingAuthority: estimate?.pricing_authority });
  if (!rows.length) return null;
  if (proposalIsAuthoritative(data)) return {};
  const guaranteed = rows.find(hasIncludedReentryGuarantee);
  return {
    whole: rows.some(({ sealScope }) => sealScope === 'whole_home'),
    guaranteeMonths: guaranteed ? includedReentryGuaranteeFields(guaranteed).reentryGuaranteeMonths : null,
  };
}

/** The card with no job behind it, for the library. `job` is what the estimate sold: with none, the card says neither scope nor guarantee. */
function sealCard(visitNumber, { whole = null, guaranteeMonths = null } = {}, visitId = null) {
  const gear = SEAL_CARD_GEAR.map((key) => ({ key, name: GEAR[key].name }));
  return {
    // What "This step is wrong" can name (sop-step-reports.js): the card's own steps.
    parts: ['Bring', 'Check', 'Seal', 'Traps', 'Finish'],
    visitId,
    whole,
    guaranteeMonths,
    safety: rodent.safety_rules,
    traps: planLines(visitNumber, TRAPS),
    leaving: planLines(visitNumber, LEAVING),
    gear: Object.fromEntries(withGearPhotos(gear).map(({ key, name, photo }) => [key, { name, photo }])),
  };
}

async function jobOf(conn, visitId) {
  const visit = await conn('scheduled_services').where({ id: visitId }).first('id', 'customer_id').catch((err) => {
    logger.warn(`[rodent-seal-card] visit ${visitId} not read: ${err.message}`);
    return null;
  });
  return await resolveEstimateJob(conn, visit, sealJobFromEstimate) || {};
}

/** Puts the card on each sealing procedure of a stop. */
async function attachSealCards(procedures, visitId, conn) {
  const mine = procedures.filter(isSealing);
  if (!mine.length) return;
  const job = await jobOf(conn, visitId);
  mine.forEach((procedure) => { procedure.rodentSeal = sealCard(procedure.visitNumber, job, visitId); });
}

/** An SOP with the card in place of its steps: the visit's own, or the library's. */
async function withSealCard(sop, conn, visitId = null) {
  if (!sop?.available || !isSealing(sop.service)) return sop;
  return { ...sop, rodentSeal: sealCard(sop.service.visitNumber, visitId ? await jobOf(conn, visitId) : {}, visitId) };
}

module.exports = { attachSealCards, withSealCard };
