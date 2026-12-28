/**
 * What a tree & shrub stop puts down, worked out for the visit card so a technician reads an amount, not a rate
 * (owner 2026-12-22: "a tech doesn't have to think. He just does"). Beds: the property's bed square feet times the
 * house rate. Palms: a round amount for each small, medium or large palm ("this doesn't have to be exact"). An amount is
 * also given in level 1 lb scoops, rounded down, so nobody weighs at the truck. The due rules are the close-out's own.
 */
const db = require('../models/db');
const logger = require('./logger');
const palmSizes = require('../../shared/palm-feed-sizes.json');
const { reviewedAreas, resolveVisitPropertyId, savedPalmSizes } = require('./property-service-areas');
const { sizingFromPropertyRow } = require('./property-sizing-sync');
const { inferTreeShrubOrdinanceZone } = require('./tree-shrub-closeout');
const { filterTreeShrubDefaults } = require('./tree-shrub-completion-defaults');
const { dueKeyFor, lastPalmCount } = require('./tree-shrub-fast-context');

// lb per 1,000 sq ft of bed: Snapshot's middle label rate (the rate the bed pre-emergent add-on is sold at) and the
// 13-0-13 Waves rate, which is the county nitrogen limit.
const BED_LB_PER_1000 = { snapshot: 3.45, f13013: 7.5 };
// How a technician measures it: the Snapshot label's 1 lb is 3 cups, so a cup per 100 sq ft is just under the rate (owner 2026-12-28).
const BED_CUPS = { snapshot: '1 cup per 100 sq ft' };
const floorTo = (value, step) => Math.floor(value / step + 1e-9) * step;
// A tiny bed keeps its hundredths: a tenth of a pound would round it to nothing.
const amountOf = (lb) => ({ lb: Number(floorTo(lb, lb < 0.1 ? 0.01 : 0.1).toFixed(2)), scoops: floorTo(lb, 0.5) });

function doseFor(key, bedSqft, palms) {
  const rate = BED_LB_PER_1000[key];
  if (rate) return { basis: 'beds', ...(BED_CUPS[key] && { cups: BED_CUPS[key] }), ...(bedSqft ? amountOf((bedSqft / 1000) * rate) : {}) };
  const total = palms && palmSizes.reduce((sum, size) => sum + size.lb * palms[size.key], 0);
  return { basis: 'palms', ...(total ? amountOf(total) : {}) };
}

async function dosePlan(facts, cards, dbh) {
  const keyed = cards.filter((card) => !card.addOnKey)
    .map((card) => ({ productId: String(card.id), name: card.name, treeShrubKey: dueKeyFor(card) })).filter((card) => card.treeShrubKey);
  const visit = await dbh('scheduled_services').where({ id: facts.serviceId }).first();
  const propertyId = visit && await resolveVisitPropertyId(visit, dbh);
  const property = propertyId && await dbh('customer_properties').where({ id: propertyId, customer_id: visit.customer_id, active: true }).first();
  if (!property) return null;
  const sizing = sizingFromPropertyRow(property) || {};
  // The size staff measured stands as saved, even one too small (or 0) for the estimate's own limits, never an older estimate.
  const measuredBeds = reviewedAreas(property).beds;
  const bedSqft = measuredBeds ? measuredBeds.sqft : sizing.bedSqFt || null;
  const palms = savedPalmSizes(property);
  const scheduled = { ...visit, property_id: propertyId };
  const { holds } = await filterTreeShrubDefaults({ db: dbh, scheduled, entries: keyed, zone: inferTreeShrubOrdinanceZone(property) })
    .catch(() => ({ holds: keyed.map(({ name }) => ({ name, reason: 'Application history is unavailable; check before applying.' })) }));
  return {
    beds: { sqft: bedSqft, confirmed: Boolean(measuredBeds) },
    palms,
    palmsOnFile: palms ? null : (await lastPalmCount(scheduled, dbh).catch(() => null)) ?? sizing.palmCount ?? null,
    palmSizes,
    doses: keyed.map(({ productId, name, treeShrubKey }) => {
      const dose = doseFor(treeShrubKey, bedSqft, palms);
      const noBeds = dose.basis === 'beds' && bedSqft === 0 ? 'This property has no beds.' : null;
      return { productId, ifNeeded: treeShrubKey === 'f13013', ...dose, skip: holds.find((hold) => hold.name === name)?.reason || noBeds };
    }),
  };
}

/** Spread onto the visit card. Nothing on another service, or when it cannot be worked out: the card keeps its rates. */
async function dosePlanForCard(facts, cards, dbh = db) {
  if (facts.serviceLine !== 'tree_shrub') return {};
  try {
    const plan = await dosePlan(facts, cards, dbh);
    return plan ? { treeShrubPlan: plan } : {};
  } catch (err) {
    logger.warn(`[tree-shrub-dose-plan] unavailable for ${facts.serviceId}: ${err?.code || err?.name || 'Error'}`);
    return {};
  }
}

module.exports = { dosePlanForCard, BED_CUPS };
