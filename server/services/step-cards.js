'use strict';

/**
 * The services whose visit is a step-by-step card, by the key the card has on a procedure and on an SOP (`programKey` and visit decide,
 * in each card's own file, and no visit is two of them). One row here is all a card needs to be on the stop, on the visit's SOP, in the
 * library, in "This step is wrong", and out of a saved SOP. The screens' own list is client/src/components/protocols/StepCard.jsx.
 *
 * `attach` puts it on a stop's procedures, `withCard` on an SOP. Each file is read on use: some of them read job-card.js.
 */
const STEP_CARDS = {
  pretreat: {
    attach: ({ procedures, visitId, conn }) => require('./pretreat-card').attachPretreatCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./pretreat-card').withPretreatCard(sop, conn, visitId),
  },
  treeShrub: {
    attach: ({ procedures, visitId, bedBarrier, conn }) => require('./tree-shrub-card').attachTreeShrubCards(procedures, visitId, conn, bedBarrier),
    withCard: (sop, conn, visitId) => require('./tree-shrub-card').withTreeShrubCard(sop, conn, visitId),
  },
  flea: {
    attach: ({ procedures, visitId, conn }) => require('./flea-card').attachFleaCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./flea-card').withFleaCard(sop, conn, visitId),
  },
  boraCare: {
    attach: ({ procedures, visitId, conn }) => require('./bora-care-card').attachBoraCareCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./bora-care-card').withBoraCareCard(sop, conn, visitId),
  },
  beeWasp: {
    attach: ({ procedures }) => require('./bee-wasp-card').attachBeeWaspCards(procedures),
    withCard: (sop) => require('./bee-wasp-card').withBeeWaspCard(sop),
  },
  termiteInspection: {
    attach: ({ procedures }) => require('./termite-inspection-card').attachTermiteInspectionCards(procedures),
    withCard: (sop) => require('./termite-inspection-card').withTermiteInspectionCard(sop),
  },
  termiteBond: {
    attach: ({ procedures, visitId, termiteHome, conn }) => require('./termite-bond-card').attachTermiteBondCards(procedures, visitId, conn, termiteHome),
    withCard: (sop, conn, visitId) => require('./termite-bond-card').withTermiteBondCard(sop, conn, visitId),
  },
  assessment: {
    attach: ({ procedures }) => require('./assessment-card').attachAssessmentCards(procedures),
    withCard: (sop) => require('./assessment-card').withAssessmentCard(sop),
  },
  wdo: {
    attach: ({ procedures }) => require('./wdo-card').attachWdoCards(procedures),
    withCard: (sop) => require('./wdo-card').withWdoCard(sop),
  },
  plugging: {
    attach: ({ procedures }) => require('./lawn-job-cards').attachLawnJobCards(procedures, 'plugging'),
    withCard: (sop) => require('./lawn-job-cards').withLawnJobCard(sop, 'plugging'),
  },
  soilTest: {
    attach: ({ procedures }) => require('./lawn-job-cards').attachLawnJobCards(procedures, 'soilTest'),
    withCard: (sop) => require('./lawn-job-cards').withLawnJobCard(sop, 'soilTest'),
  },
  mosquito: {
    attach: ({ procedures }) => require('./mosquito-card').attachMosquitoCards(procedures),
    withCard: (sop, conn, visitId) => require('./mosquito-card').withMosquitoCard(sop, conn, visitId),
  },
  trenching: {
    attach: ({ procedures, visitId, conn }) => require('./trenching-card').attachTrenchingCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./trenching-card').withTrenchingCard(sop, conn, visitId),
  },
  foam: {
    attach: ({ procedures, visitId, conn }) => require('./termite-foam-card').attachFoamCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./termite-foam-card').withFoamCard(sop, conn, visitId),
  },
  bedBug: {
    attach: ({ procedures, visitId, conn }) => require('./bed-bug-card').attachBedBugCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./bed-bug-card').withBedBugCard(sop, conn, visitId),
  },
  roachCard: {
    attach: ({ procedures, visitId, conn }) => require('./roach-card').attachRoachCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./roach-card').withRoachCard(sop, conn, visitId),
  },
  palm: {
    attach: ({ procedures, conn }) => require('./palm-injection-card').attachPalmCards(procedures, conn),
    withCard: (sop, conn) => require('./palm-injection-card').withPalmCard(sop, conn),
  },
  pestCard: {
    attach: ({ procedures, visitId, sizing, conn }) => require('./pest-card').attachPestCards(procedures, { visitId, sizing }, conn),
    withCard: (sop, conn, visitId) => require('./pest-card').withPestCard(sop, conn, visitId),
  },
  lawn: {
    attach: ({ entries, visitId, conn }) => require('./lawn-card').attachLawnCard(entries, visitId, conn),
    withCard: (sop, conn, visitId) => require('./lawn-card').withLawnCard(sop, conn, visitId),
  },
  rodentSeal: {
    attach: ({ procedures, visitId, conn }) => require('./rodent-seal-card').attachSealCards(procedures, visitId, conn),
    withCard: (sop, conn, visitId) => require('./rodent-seal-card').withSealCard(sop, conn, visitId),
  },
  baitStations: {
    attach: ({ procedures, visitId, termiteHome, conn }) => require('./termite-bait-card').attachBaitCards(procedures, visitId, conn, termiteHome),
    withCard: (sop, conn, visitId) => require('./termite-bait-card').withBaitCard(sop, conn, visitId),
  },
};

/** Puts each service's card on its procedure of a stop. `sizing` and `bedBarrier` are the job card's own, so both show one amount and read it once. */
async function attachStepCards(entries, { visitId, sizing, bedBarrier, conn }) {
  const procedures = entries.map((entry) => entry.procedure);
  // Read on first use, and once: a stop can have both termite cards.
  let home;
  const termiteHome = () => (home ??= require('./termite-bait-card').termiteHome(conn, visitId));
  await Promise.all(Object.values(STEP_CARDS).map(({ attach }) => attach?.({ entries, procedures, visitId, sizing, bedBarrier, termiteHome, conn })));
}

/** An SOP with the step card of its service, if it has one. */
async function withStepCard(sop, conn, visitId = null) {
  let out = sop;
  for (const { withCard } of Object.values(STEP_CARDS)) out = await withCard(out, conn, visitId);
  return out;
}

/** The step card an SOP has, or undefined. */
const stepCardOf = (sop) => Object.keys(STEP_CARDS).map((key) => sop[key]).find(Boolean);

/** An SOP's own words: a step card is one job's, so none is saved with them. */
const withoutStepCard = (sop) => Object.fromEntries(Object.entries(sop).filter(([key]) => !Object.hasOwn(STEP_CARDS, key)));

module.exports = { attachStepCards, stepCardOf, withStepCard, withoutStepCard };
